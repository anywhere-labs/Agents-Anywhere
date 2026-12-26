// `AuthSession` actor owning the authenticated account session, Keychain persistence
// (`SecretStore`), single-flight access-token refresh, and authenticated WebView proxy retry.
//
// Invariants:
// - Never sign out on transient network/connectivity errors—ONLY a definitive HTTP 401 from
//   `/auth/refresh` clears persisted credentials.
// - `validAccessToken` coalesces concurrent refresh calls into one in-flight round-trip so callers
//   never race single-use refresh token rotation on `server-v3`; `authenticatedProxyRequest`
//   retries once on 401 after forced refresh.
//
// Gotchas:
// - `applyTokenResponse` must update both in-memory state and Keychain before returning so no
//   subsequent call ever reuses a rotated-out refresh token.

import Foundation

public struct PersistedAccountSession: Codable, Sendable, Hashable {
    public var serverURL: String
    public var user: UserView
    public var refreshToken: String

    public init(serverURL: String, user: UserView, refreshToken: String) {
        self.serverURL = serverURL
        self.user = user
        self.refreshToken = refreshToken
    }
}

private final class AuthUnauthorizedHandlerBox: @unchecked Sendable {
    private let lock = NSLock()
    private var nextToken: UInt64 = 1
    private var currentToken: UInt64 = 0
    private var handler: (@Sendable () -> Void)?

    func set(_ next: (@Sendable () -> Void)?) -> UInt64 {
        lock.withLock {
            let assigned = nextToken
            nextToken += 1
            currentToken = assigned
            handler = next
            return assigned
        }
    }

    func clear(ifMatching token: UInt64) {
        lock.withLock {
            if currentToken == token {
                handler = nil
            }
        }
    }

    func invoke() {
        let fn = lock.withLock { handler }
        fn?()
    }
}

/// Manages the authenticated user session with Keychain persistence and single-flight access-token refresh.
/// Connectivity errors never sign the user out; only a definitive 401 from `/auth/refresh` clears credentials.
public actor AuthSession {
    private static let persistedKey = "active_account_session_v1"

    private let store: any SecretStore
    private let identity: ClientIdentityStore
    private let httpService: any HttpService
    private let clock: any ClockService
    private let ownerScope: Scope
    private let secretStoreService: (any SecretStoreService)?
    private let unauthorizedHandlerBox = AuthUnauthorizedHandlerBox()

    public private(set) var serverURL: URL?
    public private(set) var user: UserView?
    private var accessToken: String?
    private var accessTokenExpiresAtMs: Int64?
    private var refreshToken: String?
    private var refreshInFlight: Task<String, Error>?

    /// Registers a callback invoked whenever `/auth/refresh` returns a definitive HTTP 401 and
    /// local credentials are cleared. Returns a `Disposable` that removes the registration.
    @discardableResult
    public nonisolated func setOnUnauthorizedHandler(
        _ handler: (@Sendable () -> Void)?
    ) -> Disposable {
        let token = unauthorizedHandlerBox.set(handler)
        guard handler != nil else { return {} }
        return { [unauthorizedHandlerBox] in
            unauthorizedHandlerBox.clear(ifMatching: token)
        }
    }

    public init(
        ownerScope: Scope,
        store: any SecretStore,
        identity: ClientIdentityStore,
        httpService: any HttpService,
        clock: any ClockService,
        secretStoreService: (any SecretStoreService)? = nil
    ) {
        self.store = store
        self.identity = identity
        self.httpService = httpService
        self.clock = clock
        self.ownerScope = ownerScope
        self.secretStoreService = secretStoreService
        if let saved = try? store.value(PersistedAccountSession.self, for: Self.persistedKey),
           let url = URL(string: saved.serverURL)
        {
            self.serverURL = url
            self.user = saved.user
            self.refreshToken = saved.refreshToken
        }
    }

    /// Resolves peripheral services (`PeripheralKeys.http`, `PeripheralKeys.clock`, optional
    /// `PeripheralKeys.secretStore`) lexically from `scope` and creates an `AuthSession`.
    public static func fromScope(
        _ scope: Scope,
        identity: ClientIdentityStore,
        fallbackStore: any SecretStore
    ) throws -> AuthSession {
        let http = try scope.require(PeripheralKeys.http)
        let clock = try scope.require(PeripheralKeys.clock)
        let secretService = scope.get(PeripheralKeys.secretStore)
        return AuthSession(
            ownerScope: scope,
            store: fallbackStore,
            identity: identity,
            httpService: http,
            clock: clock,
            secretStoreService: secretService
        )
    }

    public var isSignedIn: Bool {
        serverURL != nil && refreshToken != nil && user != nil
    }

    public func clientID() throws -> String {
        try identity.clientID()
    }

    public func httpClient() throws -> ControlHTTPClient {
        guard let serverURL else {
            throw ControlHTTPError.unauthorized("尚未登录服务器")
        }
        return try ControlHTTPClient(baseURL: serverURL, httpService: httpService)
    }

    public func signInLocal(serverURL: String, email: String, password: String) async throws -> UserView {
        let http = try ControlHTTPClient(serverURLString: serverURL, httpService: httpService)
        let cid = try identity.clientID()
        let response = try await http.login(email: email, password: password, clientID: cid)
        try await applyTokenResponse(response, serverURL: http.baseURL)
        return response.user
    }

    public func completeOAuth(serverURL: String, code: String, redirectURI: String, state: String) async throws -> UserView {
        let http = try ControlHTTPClient(serverURLString: serverURL, httpService: httpService)
        let cid = try identity.clientID()
        let response = try await http.oauthCallback(code: code, redirectURI: redirectURI, state: state, clientID: cid)
        try await applyTokenResponse(response, serverURL: http.baseURL)
        return response.user
    }

    public func registerLocal(
        serverURL: String,
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = nil
    ) async throws -> UserView {
        let http = try ControlHTTPClient(serverURLString: serverURL, httpService: httpService)
        let cid = try identity.clientID()
        let response = try await http.register(
            email: email,
            password: password,
            displayName: displayName,
            setupToken: setupToken,
            clientID: cid
        )
        try await applyTokenResponse(response, serverURL: http.baseURL)
        return response.user
    }

    public func completeTokenLogin(serverURL: String, response: AuthTokenResponse) throws -> UserView {
        let http = try ControlHTTPClient(serverURLString: serverURL, httpService: httpService)
        try applyTokenResponseSync(response, serverURL: http.baseURL)
        return response.user
    }

    // MARK: - Mobile QR Code Login

    public func requestMobileQRLogin(
        payload: MobileLoginPayload,
        deviceName: String,
        platform: String = "ios"
    ) async throws -> String {
        let http = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: httpService)
        let cid = try identity.clientID()
        let resp = try await http.requestMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            deviceName: deviceName,
            clientID: cid,
            platform: platform
        )
        return resp.requestSecret
    }

    public func pollMobileQRLoginStatus(
        payload: MobileLoginPayload,
        requestSecret: String
    ) async throws -> MobileLoginStatusResponse {
        let http = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: httpService)
        return try await http.mobileLoginStatus(
            loginToken: payload.loginToken,
            requestSecret: requestSecret
        )
    }

    public func exchangeMobileQRLogin(
        payload: MobileLoginPayload,
        requestSecret: String
    ) async throws -> (serverURL: String, tokens: AuthTokenResponse) {
        let http = try ControlHTTPClient(serverURLString: payload.serverURL, httpService: httpService)
        let tokens = try await http.exchangeMobileLogin(
            userID: payload.userID,
            loginToken: payload.loginToken,
            requestSecret: requestSecret
        )
        return (serverURL: http.baseURL.absoluteString, tokens: tokens)
    }

    public func refreshCurrentUser(force: Bool = true) async throws -> UserView {
        let http = try httpClient()
        let token = try await validAccessToken()
        let fresh: UserView
        do {
            fresh = try await http.me(accessToken: token, force: force)
        } catch let err as ControlHTTPError where err.isAuthFailure {
            let retryToken = try await validAccessToken(forceRefresh: true)
            fresh = try await http.me(accessToken: retryToken, force: force)
        }
        self.user = fresh
        if let baseURL = serverURL, let persistedRefresh = refreshToken {
            let persisted = PersistedAccountSession(
                serverURL: baseURL.absoluteString,
                user: fresh,
                refreshToken: persistedRefresh
            )
            try? await persistSessionRecord(persisted)
        }
        return fresh
    }

    public func fetchCurrentServerAuthConfig() async throws -> AuthConfigResponse {
        let http = try httpClient()
        return try await http.authConfig()
    }

    public func fetchDriveQuota() async throws -> DriveQuotaResponse {
        let http = try httpClient()
        let token = try await validAccessToken()
        do {
            return try await http.driveQuota(accessToken: token)
        } catch let err as ControlHTTPError where err.isAuthFailure {
            let retryToken = try await validAccessToken(forceRefresh: true)
            return try await http.driveQuota(accessToken: retryToken)
        }
    }

    public func listMcpGrants() async throws -> [McpGrantItem] {
        try await withFreshAccessToken { http, token in
            try await http.listMcpGrants(accessToken: token)
        }
    }

    // MARK: - Push Notification Preferences

    /// Fetches synced notification preferences (`GET /push/preferences`), returning `nil` on older servers (404/405).
    public func fetchPushPreferences() async throws -> PushPreferencesResponse? {
        try await withFreshAccessToken { http, token in
            try await http.fetchPushPreferences(accessToken: token)
        }
    }

    /// Updates synced notification preferences (`PUT /push/preferences`), returning `nil` on older servers (404/405).
    public func updatePushPreferences(notifySharedActivity: Bool) async throws -> PushPreferencesResponse? {
        try await updatePushPreferences(PutPushPreferencesRequest(notifySharedActivity: notifySharedActivity))
    }

    /// Updates any subset of synced notification preferences (`PUT /push/preferences`), returning `nil` on older servers.
    public func updatePushPreferences(_ request: PutPushPreferencesRequest) async throws -> PushPreferencesResponse? {
        try await withFreshAccessToken { http, token in
            try await http.updatePushPreferences(accessToken: token, request: request)
        }
    }

    /// Registers or rotates an iOS 17.2+ Push-to-Start Live Activity token, returning `nil` on older servers.
    public func putLiveActivityStartToken(_ payload: PutLiveActivityStartTokenRequest) async throws -> PutLiveActivityTokenResponse? {
        try await withFreshAccessToken { http, token in
            try await http.putLiveActivityStartToken(accessToken: token, payload: payload)
        }
    }

    /// Revokes an iOS 17.2+ Push-to-Start Live Activity token, returning `nil` on older servers.
    public func deleteLiveActivityStartToken(clientID: String) async throws -> DeleteLiveActivityTokenResponse? {
        try await withFreshAccessToken { http, token in
            try await http.deleteLiveActivityStartToken(accessToken: token, clientID: clientID)
        }
    }

    /// Removes a Live Activity update token (optionally flagging user manual dismissal for 10-min PTS cooldown).
    public func deleteLiveActivityToken(
        activityID: String,
        dismissed: Bool = false,
        deviceID: String? = nil,
        sessionID: String? = nil
    ) async throws -> DeleteLiveActivityTokenResponse {
        try await withFreshAccessToken { http, token in
            try await http.deleteLiveActivityToken(
                accessToken: token,
                activityID: activityID,
                dismissed: dismissed,
                deviceID: deviceID,
                sessionID: sessionID
            )
        }
    }

    // MARK: - Device Sharing

    public func listDeviceShares(deviceID: String) async throws -> DeviceSharesListResponse {
        try await withFreshAccessToken { http, token in
            try await http.listDeviceShares(accessToken: token, deviceID: deviceID)
        }
    }

    public func createDeviceShareInvite(
        deviceID: String,
        request: CreateShareInviteRequest
    ) async throws -> CreateShareInviteResponse {
        try await withFreshAccessToken { http, token in
            try await http.createDeviceShareInvite(accessToken: token, deviceID: deviceID, request: request)
        }
    }

    public func revokeDeviceShareInvite(deviceID: String, inviteID: String) async throws -> Bool {
        try await withFreshAccessToken { http, token in
            try await http.revokeDeviceShareInvite(accessToken: token, deviceID: deviceID, inviteID: inviteID)
        }
    }

    public func revokeDeviceShare(deviceID: String, shareID: String) async throws -> RevokeShareResponse {
        try await withFreshAccessToken { http, token in
            try await http.revokeDeviceShare(accessToken: token, deviceID: deviceID, shareID: shareID)
        }
    }

    public func leaveSharedDevice(deviceID: String) async throws -> RevokeShareResponse {
        try await withFreshAccessToken { http, token in
            try await http.leaveSharedDevice(accessToken: token, deviceID: deviceID)
        }
    }

    public func previewShareInvite(inviteToken: String) async throws -> ShareInvitePreviewResponse {
        try await withFreshAccessToken { http, token in
            try await http.previewShareInvite(accessToken: token, inviteToken: inviteToken)
        }
    }

    public func acceptShareInvite(inviteToken: String) async throws -> AcceptShareInviteResponse {
        try await withFreshAccessToken { http, token in
            try await http.acceptShareInvite(accessToken: token, inviteToken: inviteToken)
        }
    }

    private func withFreshAccessToken<T: Sendable>(
        _ body: @Sendable (ControlHTTPClient, String) async throws -> T
    ) async throws -> T {
        let http = try httpClient()
        let token = try await validAccessToken()
        do {
            return try await body(http, token)
        } catch let err as ControlHTTPError where err.isAuthFailure {
            let retryToken = try await validAccessToken(forceRefresh: true)
            return try await body(http, retryToken)
        }
    }

    public func revokeMcpGrant(id: String) async throws {
        let http = try httpClient()
        let token = try await validAccessToken()
        do {
            try await http.revokeMcpGrant(accessToken: token, grantID: id)
        } catch let err as ControlHTTPError where err.isAuthFailure {
            let retryToken = try await validAccessToken(forceRefresh: true)
            try await http.revokeMcpGrant(accessToken: retryToken, grantID: id)
        }
    }

    /// Returns a fresh access token, coalescing concurrent refresh attempts into one network round-trip.
    public func validAccessToken(forceRefresh: Bool = false) async throws -> String {
        if !forceRefresh,
           let token = accessToken,
           let expMs = accessTokenExpiresAtMs,
           expMs - clock.nowMs() > 45_000
        {
            return token
        }
        if let task = refreshInFlight {
            return try await task.value
        }
        guard let rt = refreshToken, let baseURL = serverURL else {
            throw ControlHTTPError.unauthorized("尚未登录")
        }
        let http = try ControlHTTPClient(baseURL: baseURL, httpService: httpService)
        let scope = self.ownerScope
        guard let task = try? ownerScope.launchThrowing({
            let response = try await http.refresh(refreshToken: rt, scope: scope)
            return try await self.finishRefresh(response, serverURL: baseURL)
        }) else {
            throw CancellationError()
        }
        refreshInFlight = task
        defer { refreshInFlight = nil }
        do {
            return try await task.value
        } catch let error as ControlHTTPError where error.isAuthFailure {
            await clearLocalState()
            unauthorizedHandlerBox.invoke()
            throw error
        }
    }

    /// Authenticated relative-path proxy with one automatic 401 refresh retry.
    public func authenticatedProxyRequest(
        method: String,
        relativePath: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        scope: Scope? = nil
    ) async throws -> ProxiedHTTPResponse {
        let http = try httpClient()
        let token = try await validAccessToken()
        let first = try await http.proxyRequest(
            method: method,
            relativePath: relativePath,
            headers: headers,
            body: body,
            accessToken: token,
            scope: scope
        )
        if first.status == 401 {
            let refreshed = try await validAccessToken(forceRefresh: true)
            return try await http.proxyRequest(
                method: method,
                relativePath: relativePath,
                headers: headers,
                body: body,
                accessToken: refreshed,
                scope: scope
            )
        }
        return first
    }

    public func signOut() async {
        let rt = refreshToken
        let baseURL = serverURL
        await clearLocalState()
        if let rt, let baseURL, let http = try? ControlHTTPClient(baseURL: baseURL, httpService: httpService) {
            try? await http.logout(refreshToken: rt)
        }
    }

    private func finishRefresh(_ response: AuthTokenResponse, serverURL: URL) async throws -> String {
        try await applyTokenResponse(response, serverURL: serverURL)
        return response.accessToken
    }

    private func applyTokenResponse(_ response: AuthTokenResponse, serverURL: URL) async throws {
        let persisted = updateMemoryFromTokenResponse(response, serverURL: serverURL)
        if let persisted {
            try await persistSessionRecord(persisted)
        }
    }

    private func applyTokenResponseSync(_ response: AuthTokenResponse, serverURL: URL) throws {
        let persisted = updateMemoryFromTokenResponse(response, serverURL: serverURL)
        if let persisted {
            try store.setValue(persisted, for: Self.persistedKey)
            if let asyncStore = secretStoreService,
               !(asyncStore is LegacySecretStoreAdapter),
               let encoded = try? String(decoding: JSONEncoder().encode(persisted), as: UTF8.self)
            {
                ownerScope.scheduleCleanup { try? await asyncStore.set(Self.persistedKey, value: encoded) }
            }
        }
    }

    private func updateMemoryFromTokenResponse(
        _ response: AuthTokenResponse,
        serverURL: URL
    ) -> PersistedAccountSession? {
        self.serverURL = serverURL
        self.user = response.user
        self.accessToken = response.accessToken
        let ttlMs = Int64(max(60, response.expiresIn ?? 900)) * 1_000
        self.accessTokenExpiresAtMs = clock.nowMs() + ttlMs
        if let newRefresh = response.refreshToken, !newRefresh.isEmpty {
            self.refreshToken = newRefresh
        }
        guard let persistedRefresh = self.refreshToken else { return nil }
        return PersistedAccountSession(
            serverURL: serverURL.absoluteString,
            user: response.user,
            refreshToken: persistedRefresh
        )
    }

    private func persistSessionRecord(_ persisted: PersistedAccountSession) async throws {
        if let asyncStore = secretStoreService {
            let encoded = String(decoding: try JSONEncoder().encode(persisted), as: UTF8.self)
            try await asyncStore.set(Self.persistedKey, value: encoded)
            if !(asyncStore is LegacySecretStoreAdapter) {
                try? store.setValue(persisted, for: Self.persistedKey)
            }
        } else {
            try store.setValue(persisted, for: Self.persistedKey)
        }
    }

    private func clearLocalState() async {
        serverURL = nil
        user = nil
        accessToken = nil
        accessTokenExpiresAtMs = nil
        refreshToken = nil
        if let asyncStore = secretStoreService {
            try? await asyncStore.remove(Self.persistedKey)
            if !(asyncStore is LegacySecretStoreAdapter) {
                try? store.remove(Self.persistedKey)
            }
        } else {
            try? store.remove(Self.persistedKey)
        }
    }
}
