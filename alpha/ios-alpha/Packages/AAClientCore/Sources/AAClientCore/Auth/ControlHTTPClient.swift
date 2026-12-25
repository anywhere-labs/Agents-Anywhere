// Typed `URLSession` HTTP client for `server-v3` REST endpoints (auth/OIDC/device flow/QR login,
// Drive quota, MCP grants, push & Live Activity tokens, device sharing) plus the authenticated
// `aa.native/3` WebView relative-path proxy (`proxyRequest`).
//
// Invariants:
// - Origin isolation: `endpointURL` strictly validates relative paths (rejects scheme/host,
//   protocol-relative `//`, and `..` traversal) so WebView `proxyRequest` can never exfiltrate
//   Bearer tokens off-origin.
// - Header scrubbing: `proxyRequest` strips caller-supplied `Authorization`/`Host`/`Cookie` before
//   injecting the native access token.
//
// Gotchas:
// - Keep newly added response fields optional (`decodeIfPresent`) for mixed-version servers;
//   `readyzPushConfig` provides a fallback when older servers omit `/push/config`.

import Foundation

public enum ControlHTTPError: Error, LocalizedError, Sendable, Hashable {
    case invalidServerURL(String)
    case invalidRelativePath(String)
    case unauthorized(String)
    case forbidden(String, code: String? = nil)
    case notFound(String, code: String? = nil)
    case serverError(status: Int, code: String?, message: String)
    case network(String)

    public var errorCode: String? {
        switch self {
        case .forbidden(_, let code): return code
        case .notFound(_, let code): return code
        case .serverError(_, let code, _): return code
        default: return nil
        }
    }

    public var errorDescription: String? {
        switch self {
        case .invalidServerURL(let url): return "无效的服务器地址：\(url)"
        case .invalidRelativePath(let path): return "不允许的相对路径：\(path)"
        case .unauthorized(let msg): return msg.isEmpty ? "登录已过期，请重新登录" : msg
        case .forbidden(let msg, _): return msg.isEmpty ? "没有权限执行此操作" : msg
        case .notFound(let msg, _): return msg.isEmpty ? "请求的资源不存在" : msg
        case .serverError(let status, _, let msg): return msg.isEmpty ? "服务器错误（HTTP \(status)）" : msg
        case .network(let msg): return msg
        }
    }

    public var isAuthFailure: Bool {
        if case .unauthorized = self { return true }
        return false
    }

    /// True when an older server returns HTTP 404 or 405 for a newly introduced endpoint.
    public var isEndpointUnsupported: Bool {
        switch self {
        case .notFound:
            return true
        case .serverError(let status, _, _):
            return status == 404 || status == 405
        default:
            return false
        }
    }
}

/// Typed HTTP transport for `server-v3` (`/auth/*`, `/push/*`) plus a strict relative-path proxy
/// used by the `aa.native/3` bridge so WebView Drive/Previews calls never see raw Bearer tokens.
public struct ControlHTTPClient: Sendable {
    public let baseURL: URL
    private let httpService: any HttpService

    public init(baseURL: URL, httpService: any HttpService) throws {
        guard let scheme = baseURL.scheme?.lowercased(), scheme == "http" || scheme == "https", baseURL.host != nil else {
            throw ControlHTTPError.invalidServerURL(baseURL.absoluteString)
        }
        let cleaned = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let normalized = URL(string: cleaned) else {
            throw ControlHTTPError.invalidServerURL(baseURL.absoluteString)
        }
        self.baseURL = normalized
        self.httpService = httpService
    }

    public init(baseURL: URL, session: URLSession = .shared) throws {
        try self.init(baseURL: baseURL, httpService: URLSessionHttpService(session: session))
    }

    public init(serverURLString: String, httpService: any HttpService) throws {
        let trimmed = serverURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed) else {
            throw ControlHTTPError.invalidServerURL(trimmed)
        }
        try self.init(baseURL: url, httpService: httpService)
    }

    public init(serverURLString: String, session: URLSession = .shared) throws {
        try self.init(serverURLString: serverURLString, httpService: URLSessionHttpService(session: session))
    }

    public static func fromScope(_ scope: Scope, baseURL: URL) throws -> ControlHTTPClient {
        try ControlHTTPClient(baseURL: baseURL, httpService: scope.require(PeripheralKeys.http))
    }

    public static func fromScope(_ scope: Scope, serverURLString: String) throws -> ControlHTTPClient {
        try ControlHTTPClient(serverURLString: serverURLString, httpService: scope.require(PeripheralKeys.http))
    }

    /// Validates that `relativePath` is strictly relative to `baseURL` (starts with `/`, no scheme,
    /// no protocol-relative `//`, no `..` traversal) so credentials can never be redirected off-origin.
    public static func validateRelativePath(_ rawPath: String) throws -> String {
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasControlBytes = rawPath.utf8.contains { $0 < 0x20 || $0 == 0x7F }
        guard !hasControlBytes,
              trimmed.hasPrefix("/"),
              !trimmed.hasPrefix("//"),
              !trimmed.contains("://")
        else {
            throw ControlHTTPError.invalidRelativePath(rawPath)
        }
        let pathOnly = trimmed.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        let segments = pathOnly.split(separator: "/")
        if segments.contains("..") {
            throw ControlHTTPError.invalidRelativePath(rawPath)
        }
        return trimmed
    }

    private func endpointURL(_ relativePath: String) throws -> URL {
        let safePath = try Self.validateRelativePath(relativePath)
        guard let url = URL(string: baseURL.absoluteString + safePath) else {
            throw ControlHTTPError.invalidRelativePath(relativePath)
        }
        guard url.scheme == baseURL.scheme, url.host == baseURL.host, url.port == baseURL.port else {
            throw ControlHTTPError.invalidRelativePath(relativePath)
        }
        return url
    }

    // MARK: - Auth

    public func authConfig(scope: Scope? = nil) async throws -> AuthConfigResponse {
        try await requestJSON(method: "GET", path: "/auth/config", scope: scope, as: AuthConfigResponse.self)
    }

    public func login(email: String, password: String, clientID: String, platform: String = "ios") async throws -> AuthTokenResponse {
        struct Body: Encodable {
            let email: String
            let password: String
            let client_id: String
            let client_platform: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/login",
            body: Body(email: email, password: password, client_id: clientID, client_platform: platform),
            as: AuthTokenResponse.self
        )
    }

    public func register(
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = nil,
        clientID: String,
        platform: String = "ios"
    ) async throws -> AuthTokenResponse {
        struct Body: Encodable {
            let email: String
            let password: String
            let display_name: String
            let setup_token: String?
            let client_id: String
            let client_platform: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/register",
            body: Body(
                email: email,
                password: password,
                display_name: displayName,
                setup_token: setupToken,
                client_id: clientID,
                client_platform: platform
            ),
            as: AuthTokenResponse.self
        )
    }

    // MARK: - Mobile QR Code Login & RFC 8628 Device Flow

    public func requestMobileLogin(
        userID: String,
        loginToken: String,
        deviceName: String,
        clientID: String,
        platform: String = "ios"
    ) async throws -> MobileLoginRequestResponse {
        struct Body: Encodable {
            let user_id: String
            let login_token: String
            let device_name: String
            let client_id: String
            let client_platform: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/mobile-login/request",
            body: Body(
                user_id: userID,
                login_token: loginToken,
                device_name: deviceName,
                client_id: clientID,
                client_platform: platform
            ),
            as: MobileLoginRequestResponse.self
        )
    }

    public func mobileLoginStatus(
        loginToken: String,
        requestSecret: String
    ) async throws -> MobileLoginStatusResponse {
        struct Body: Encodable {
            let login_token: String
            let request_secret: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/mobile-login/status",
            body: Body(login_token: loginToken, request_secret: requestSecret),
            as: MobileLoginStatusResponse.self
        )
    }

    public func exchangeMobileLogin(
        userID: String,
        loginToken: String,
        requestSecret: String
    ) async throws -> AuthTokenResponse {
        struct Body: Encodable {
            let user_id: String
            let login_token: String
            let request_secret: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/mobile-login/exchange",
            body: Body(user_id: userID, login_token: loginToken, request_secret: requestSecret),
            as: AuthTokenResponse.self
        )
    }

    public func startDeviceFlow(
        accessLevel: String = "full",
        clientName: String,
        platform: String = "ios"
    ) async throws -> DeviceAuthStartResponse {
        struct Body: Encodable {
            let access_level: String
            let client_name: String
            let platform: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/device/start",
            body: Body(access_level: accessLevel, client_name: clientName, platform: platform),
            as: DeviceAuthStartResponse.self
        )
    }

    public func pollDeviceFlow(deviceCode: String, scope: Scope? = nil) async throws -> DeviceFlowPollOutcome {
        struct Body: Encodable { let device_code: String }
        struct PendingBody: Decodable {
            let status: String?
            let interval: Int?
        }
        let bodyData = try JSONEncoder().encode(Body(device_code: deviceCode))
        let resp = try await executeRaw(
            method: "POST",
            path: "/auth/device/poll",
            headers: ["Content-Type": "application/json", "Accept": "application/json"],
            body: bodyData,
            accessToken: nil,
            scope: scope
        )
        switch resp.status {
        case 200:
            let tokens = try JSONDecoder().decode(AuthTokenResponse.self, from: resp.body)
            return .approved(tokens)
        case 202, 400:
            let parsed = try? JSONDecoder().decode(PendingBody.self, from: resp.body)
            return .pending(interval: max(1, parsed?.interval ?? 2))
        case 403:
            return .denied
        case 410:
            return .expired
        default:
            throw parseHTTPError(status: resp.status, data: resp.body)
        }
    }

    // MARK: - Cloud Drive Quota & MCP Grants

    public func driveQuota(accessToken: String) async throws -> DriveQuotaResponse {
        try await requestJSON(method: "GET", path: "/drive/quota", accessToken: accessToken, as: DriveQuotaResponse.self)
    }

    public func listMcpGrants(accessToken: String) async throws -> [McpGrantItem] {
        let resp = try await requestJSON(method: "GET", path: "/mcp/grants", accessToken: accessToken, as: McpGrantListResponse.self)
        return resp.grants
    }

    public func revokeMcpGrant(accessToken: String, grantID: String) async throws {
        struct Ack: Decodable { let ok: Bool? }
        let escaped = grantID.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? grantID
        _ = try await requestJSON(method: "DELETE", path: "/mcp/grants/\(escaped)", accessToken: accessToken, as: Ack.self)
    }

    public func oauthStart(redirectURI: String) async throws -> OAuthStartResponse {
        var components = URLComponents()
        components.path = "/auth/oauth/start"
        components.queryItems = [URLQueryItem(name: "redirect_uri", value: redirectURI)]
        return try await requestJSON(method: "GET", path: components.string ?? "/auth/oauth/start", as: OAuthStartResponse.self)
    }

    public func oauthCallback(
        code: String,
        redirectURI: String,
        state: String,
        clientID: String,
        platform: String = "ios"
    ) async throws -> AuthTokenResponse {
        struct Body: Encodable {
            let code: String
            let redirect_uri: String
            let state: String
            let client_id: String
            let client_platform: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/oauth/callback",
            body: Body(code: code, redirect_uri: redirectURI, state: state, client_id: clientID, client_platform: platform),
            as: AuthTokenResponse.self
        )
    }

    public func refresh(refreshToken: String) async throws -> AuthTokenResponse {
        struct Body: Encodable { let refresh_token: String }
        return try await requestJSON(
            method: "POST",
            path: "/auth/refresh",
            body: Body(refresh_token: refreshToken),
            as: AuthTokenResponse.self
        )
    }

    public func logout(refreshToken: String) async throws {
        struct Body: Encodable { let refresh_token: String }
        struct Ack: Decodable { let ok: Bool }
        _ = try await requestJSON(method: "POST", path: "/auth/logout", body: Body(refresh_token: refreshToken), as: Ack.self)
    }

    public func me(accessToken: String, force: Bool = false) async throws -> UserView {
        let path = force ? "/auth/me?force=true" : "/auth/me"
        return try await requestJSON(method: "GET", path: path, accessToken: accessToken, as: UserView.self)
    }

    public func issueRouterToken(accessToken: String, clientID: String, platform: String = "ios") async throws -> ClientRouterTokenResponse {
        struct Body: Encodable {
            let client_id: String
            let platform: String
        }
        return try await requestJSON(
            method: "POST",
            path: "/auth/router-token",
            accessToken: accessToken,
            body: Body(client_id: clientID, platform: platform),
            as: ClientRouterTokenResponse.self
        )
    }

    // MARK: - Push

    public func pushConfig() async throws -> PushConfigResponse {
        try await requestJSON(method: "GET", path: "/push/config", as: PushConfigResponse.self)
    }

    /// Fetches account-wide push preferences (`GET /push/preferences`).
    /// Returns `nil` when the connected control plane does not implement this endpoint yet (HTTP 404/405).
    public func fetchPushPreferences(accessToken: String) async throws -> PushPreferencesResponse? {
        do {
            return try await requestJSON(
                method: "GET",
                path: "/push/preferences",
                accessToken: accessToken,
                as: PushPreferencesResponse.self
            )
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            return nil
        }
    }

    /// Updates account-wide push preferences (`PUT /push/preferences`).
    /// Returns `nil` when the connected control plane does not implement this endpoint yet (HTTP 404/405),
    /// and transparently strips extended category fields if an older server rejects them with HTTP 422/400.
    public func updatePushPreferences(
        accessToken: String,
        request: PutPushPreferencesRequest
    ) async throws -> PushPreferencesResponse? {
        do {
            return try await requestJSON(
                method: "PUT",
                path: "/push/preferences",
                accessToken: accessToken,
                body: request,
                as: PushPreferencesResponse.self
            )
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            return nil
        } catch ControlHTTPError.serverError(let status, _, _)
            where (status == 422 || status == 400) && request.hasExtendedFields
        {
            guard let legacy = request.legacySharedOnly() else {
                return nil
            }
            do {
                return try await requestJSON(
                    method: "PUT",
                    path: "/push/preferences",
                    accessToken: accessToken,
                    body: legacy,
                    as: PushPreferencesResponse.self
                )
            } catch let err as ControlHTTPError where err.isEndpointUnsupported {
                return nil
            }
        }
    }

    public func updatePushPreferences(
        accessToken: String,
        notifySharedActivity: Bool
    ) async throws -> PushPreferencesResponse? {
        try await updatePushPreferences(
            accessToken: accessToken,
            request: PutPushPreferencesRequest(notifySharedActivity: notifySharedActivity)
        )
    }

    /// Fallback for servers that have not deployed `GET /push/config` yet: reads the public
    /// `push` capability summary from `GET /readyz` so iOS accurately reflects disabled APNs/JPush.
    public func readyzPushConfig() async throws -> PushConfigResponse {
        struct ReadyzPush: Decodable {
            let ios_route: String?
            let apns: String?
            let jpush: String?
            let web_push: String?
        }
        struct ReadyzResponse: Decodable {
            let push: ReadyzPush?
        }
        let resp = try await requestJSON(method: "GET", path: "/readyz", as: ReadyzResponse.self)
        let iosRoute = IosPushRoute(rawValue: resp.push?.ios_route ?? "disabled") ?? .disabled
        let androidRoute: AndroidPushRoute = (resp.push?.jpush == "configured") ? .jpush : .disabled
        let apnsConfigured = (resp.push?.apns == "configured")
        let webPushConfigured = (resp.push?.web_push == "configured")
        return PushConfigResponse(
            iosRoute: iosRoute,
            androidRoute: androidRoute,
            webPushEnabled: webPushConfigured,
            vapidPublicKey: nil,
            apnsLiveActivityEnabled: apnsConfigured,
            apnsLiveActivityPushToStartEnabled: false
        )
    }

    public func putMobilePushToken(
        accessToken: String,
        clientID: String,
        platform: String = "ios",
        pushToken: String,
        label: String? = nil,
        preferences: MobilePushTokenPreferences? = nil
    ) async throws -> PutMobilePushTokenResponse {
        struct LegacyBody: Encodable {
            let client_id: String
            let platform: String
            let push_token: String
            let label: String?
        }
        struct ExtendedBody: Encodable {
            let client_id: String
            let platform: String
            let push_token: String
            let label: String?
            let notifications_enabled: Bool?
            let notify_on_approval: Bool?
            let notify_on_question: Bool?
            let notify_on_complete: Bool?
            let notify_on_error: Bool?
            let notify_sound: Bool?
            let apns_environment: String?
        }
        if let prefs = preferences, !prefs.isEmpty {
            let extBody = ExtendedBody(
                client_id: clientID,
                platform: platform,
                push_token: pushToken,
                label: label,
                notifications_enabled: prefs.notificationsEnabled,
                notify_on_approval: prefs.notifyOnApproval,
                notify_on_question: prefs.notifyOnQuestion,
                notify_on_complete: prefs.notifyOnComplete,
                notify_on_error: prefs.notifyOnError,
                notify_sound: prefs.notifySound,
                apns_environment: prefs.apnsEnvironment
            )
            do {
                return try await requestJSON(
                    method: "PUT",
                    path: "/push/token",
                    accessToken: accessToken,
                    body: extBody,
                    as: PutMobilePushTokenResponse.self
                )
            } catch ControlHTTPError.serverError(let status, _, _) where status == 422 || status == 400 {
                // Older server-v3 (`extra="forbid"`) rejects per-client preference fields; retry once cleanly.
                return try await requestJSON(
                    method: "PUT",
                    path: "/push/token",
                    accessToken: accessToken,
                    body: LegacyBody(client_id: clientID, platform: platform, push_token: pushToken, label: label),
                    as: PutMobilePushTokenResponse.self
                )
            }
        }
        return try await requestJSON(
            method: "PUT",
            path: "/push/token",
            accessToken: accessToken,
            body: LegacyBody(client_id: clientID, platform: platform, push_token: pushToken, label: label),
            as: PutMobilePushTokenResponse.self
        )
    }

    public func deleteMobilePushToken(accessToken: String, clientID: String) async throws -> DeleteMobilePushTokenResponse {
        var components = URLComponents()
        components.path = "/push/token"
        components.queryItems = [URLQueryItem(name: "client_id", value: clientID)]
        return try await requestJSON(
            method: "DELETE",
            path: components.string ?? "/push/token",
            accessToken: accessToken,
            as: DeleteMobilePushTokenResponse.self
        )
    }

    public func putLiveActivityToken(
        accessToken: String,
        payload: PutLiveActivityTokenRequest
    ) async throws -> PutLiveActivityTokenResponse {
        do {
            return try await requestJSON(
                method: "PUT",
                path: "/push/live-activity",
                accessToken: accessToken,
                body: payload,
                as: PutLiveActivityTokenResponse.self
            )
        } catch ControlHTTPError.serverError(let status, _, _)
            where (status == 422 || status == 400) && payload.hasExtendedFields
        {
            // Older `server-v3` (<= beta.11) uses `extra="forbid"` on `PutLiveActivityTokenRequest`.
            // Strip newly added optional expansion/multi-session fields and retry once transparently.
            return try await requestJSON(
                method: "PUT",
                path: "/push/live-activity",
                accessToken: accessToken,
                body: payload.strippingExtendedFields(),
                as: PutLiveActivityTokenResponse.self
            )
        }
    }

    public func deleteLiveActivityToken(
        accessToken: String,
        activityID: String,
        dismissed: Bool = false,
        deviceID: String? = nil,
        sessionID: String? = nil
    ) async throws -> DeleteLiveActivityTokenResponse {
        var components = URLComponents()
        components.path = "/push/live-activity"
        var items = [URLQueryItem(name: "activity_id", value: activityID)]
        if dismissed {
            items.append(URLQueryItem(name: "dismissed", value: "1"))
        }
        if let deviceID, !deviceID.isEmpty {
            items.append(URLQueryItem(name: "device_id", value: deviceID))
        }
        if let sessionID, !sessionID.isEmpty {
            items.append(URLQueryItem(name: "session_id", value: sessionID))
        }
        components.queryItems = items
        return try await requestJSON(
            method: "DELETE",
            path: components.string ?? "/push/live-activity",
            accessToken: accessToken,
            as: DeleteLiveActivityTokenResponse.self
        )
    }

    /// Registers or updates an iOS 17.2+ Live Activity Push-to-Start token (`PUT /push/live-activity-start-token`).
    /// Gracefully returns `nil` on older `server-v3` deployments (HTTP 404/405).
    public func putLiveActivityStartToken(
        accessToken: String,
        payload: PutLiveActivityStartTokenRequest
    ) async throws -> PutLiveActivityTokenResponse? {
        do {
            return try await requestJSON(
                method: "PUT",
                path: "/push/live-activity-start-token",
                accessToken: accessToken,
                body: payload,
                as: PutLiveActivityTokenResponse.self
            )
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            return nil
        }
    }

    /// Revokes an iOS 17.2+ Live Activity Push-to-Start token (`DELETE /push/live-activity-start-token`).
    /// Gracefully returns `nil` on older `server-v3` deployments (HTTP 404/405).
    public func deleteLiveActivityStartToken(
        accessToken: String,
        clientID: String
    ) async throws -> DeleteLiveActivityTokenResponse? {
        var components = URLComponents()
        components.path = "/push/live-activity-start-token"
        components.queryItems = [URLQueryItem(name: "client_id", value: clientID)]
        do {
            return try await requestJSON(
                method: "DELETE",
                path: components.string ?? "/push/live-activity-start-token",
                accessToken: accessToken,
                as: DeleteLiveActivityTokenResponse.self
            )
        } catch let err as ControlHTTPError where err.isEndpointUnsupported {
            return nil
        }
    }

    // MARK: - Generic Relative-Path Proxy (for aa.native/3 bridge)

    /// Executes an authenticated relative-path request against `baseURL` without exposing the token to WebView.
    public func proxyRequest(
        method: String,
        relativePath: String,
        headers: [String: String] = [:],
        body: Data? = nil,
        accessToken: String?,
        scope: Scope? = nil
    ) async throws -> ProxiedHTTPResponse {
        let allowedMethods: Set<String> = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]
        let upper = method.uppercased()
        guard allowedMethods.contains(upper) else {
            throw ControlHTTPError.invalidRelativePath("Unsupported HTTP method: \(method)")
        }
        var sanitizedHeaders: [String: String] = [:]
        for (key, value) in headers {
            let lower = key.lowercased()
            // Never let WebView override auth/host/cookie headers.
            if lower == "authorization" || lower == "host" || lower == "cookie" { continue }
            if key.utf8.contains(where: { $0 < 0x20 || $0 == 0x7F }) || value.utf8.contains(where: { $0 < 0x20 || $0 == 0x7F }) {
                continue
            }
            sanitizedHeaders[key] = value
        }
        let resp = try await executeRaw(
            method: upper,
            path: relativePath,
            headers: sanitizedHeaders,
            body: body,
            accessToken: accessToken,
            scope: scope
        )
        return ProxiedHTTPResponse(status: resp.status, headers: resp.headers, body: resp.body)
    }

    // MARK: - Device Sharing (`/devices/{id}/shares*`, `/shares/invites/*`)

    private static func encodePathSegment(_ raw: String) -> String {
        raw.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? raw
    }

    public func listDeviceShares(
        accessToken: String,
        deviceID: String
    ) async throws -> DeviceSharesListResponse {
        try await requestJSON(
            method: "GET",
            path: "/devices/\(Self.encodePathSegment(deviceID))/shares",
            accessToken: accessToken,
            as: DeviceSharesListResponse.self
        )
    }

    public func createDeviceShareInvite(
        accessToken: String,
        deviceID: String,
        request: CreateShareInviteRequest
    ) async throws -> CreateShareInviteResponse {
        try await requestJSON(
            method: "POST",
            path: "/devices/\(Self.encodePathSegment(deviceID))/shares/invites",
            accessToken: accessToken,
            body: request,
            as: CreateShareInviteResponse.self
        )
    }

    public func revokeDeviceShareInvite(
        accessToken: String,
        deviceID: String,
        inviteID: String
    ) async throws -> Bool {
        struct OkResponse: Decodable { let ok: Bool }
        let res = try await requestJSON(
            method: "DELETE",
            path: "/devices/\(Self.encodePathSegment(deviceID))/shares/invites/\(Self.encodePathSegment(inviteID))",
            accessToken: accessToken,
            as: OkResponse.self
        )
        return res.ok
    }

    public func revokeDeviceShare(
        accessToken: String,
        deviceID: String,
        shareID: String
    ) async throws -> RevokeShareResponse {
        try await requestJSON(
            method: "DELETE",
            path: "/devices/\(Self.encodePathSegment(deviceID))/shares/\(Self.encodePathSegment(shareID))",
            accessToken: accessToken,
            as: RevokeShareResponse.self
        )
    }

    public func leaveSharedDevice(
        accessToken: String,
        deviceID: String
    ) async throws -> RevokeShareResponse {
        try await requestJSON(
            method: "DELETE",
            path: "/devices/\(Self.encodePathSegment(deviceID))/shares/me",
            accessToken: accessToken,
            as: RevokeShareResponse.self
        )
    }

    public func previewShareInvite(
        accessToken: String,
        inviteToken: String
    ) async throws -> ShareInvitePreviewResponse {
        try await requestJSON(
            method: "GET",
            path: "/shares/invites/\(Self.encodePathSegment(inviteToken))",
            accessToken: accessToken,
            as: ShareInvitePreviewResponse.self
        )
    }

    public func acceptShareInvite(
        accessToken: String,
        inviteToken: String
    ) async throws -> AcceptShareInviteResponse {
        try await requestJSON(
            method: "POST",
            path: "/shares/invites/\(Self.encodePathSegment(inviteToken))/accept",
            accessToken: accessToken,
            as: AcceptShareInviteResponse.self
        )
    }

    // MARK: - Helpers

    private func requestJSON<Response: Decodable>(
        method: String,
        path: String,
        accessToken: String? = nil,
        scope: Scope? = nil,
        as type: Response.Type
    ) async throws -> Response {
        let resp = try await executeRaw(
            method: method,
            path: path,
            headers: ["Accept": "application/json"],
            body: nil,
            accessToken: accessToken,
            scope: scope
        )
        return try decodeResponse(resp, as: type)
    }

    private func requestJSON<Body: Encodable, Response: Decodable>(
        method: String,
        path: String,
        accessToken: String? = nil,
        body: Body,
        scope: Scope? = nil,
        as type: Response.Type
    ) async throws -> Response {
        let encodedBody = try JSONEncoder().encode(body)
        let resp = try await executeRaw(
            method: method,
            path: path,
            headers: ["Content-Type": "application/json", "Accept": "application/json"],
            body: encodedBody,
            accessToken: accessToken,
            scope: scope
        )
        return try decodeResponse(resp, as: type)
    }

    private func executeRaw(
        method: String,
        path: String,
        headers: [String: String],
        body: Data?,
        accessToken: String?,
        scope: Scope?
    ) async throws -> HttpResponse {
        let url = try endpointURL(path)
        var mergedHeaders = headers
        if let accessToken {
            mergedHeaders["Authorization"] = "Bearer \(accessToken)"
        }
        let req = HttpRequest(
            method: method,
            url: url.absoluteString,
            headers: mergedHeaders,
            body: body
        )
        do {
            return try await httpService.request(req, scope: scope)
        } catch is CancellationError {
            throw CancellationError()
        } catch let urlErr as URLError where urlErr.code == .cancelled {
            throw CancellationError()
        } catch let err as ControlHTTPError {
            throw err
        } catch {
            throw ControlHTTPError.network(error.localizedDescription)
        }
    }

    private func decodeResponse<Response: Decodable>(_ resp: HttpResponse, as type: Response.Type) throws -> Response {
        guard resp.isSuccessful else {
            throw parseHTTPError(status: resp.status, data: resp.body)
        }
        do {
            return try JSONDecoder().decode(Response.self, from: resp.body)
        } catch {
            throw ControlHTTPError.serverError(status: resp.status, code: "decode_error", message: error.localizedDescription)
        }
    }

    private func parseHTTPError(status: Int, data: Data) -> ControlHTTPError {
        struct ErrorEnvelope: Decodable {
            let detail: String?
            let message: String?
            let error: String?
            let code: String?
        }
        let parsed = try? JSONDecoder().decode(ErrorEnvelope.self, from: data)
        let message = parsed?.detail ?? parsed?.message ?? parsed?.error ?? ""
        switch status {
        case 401: return .unauthorized(message)
        case 403: return .forbidden(message, code: parsed?.code)
        case 404: return .notFound(message, code: parsed?.code)
        default: return .serverError(status: status, code: parsed?.code, message: message)
        }
    }
}
