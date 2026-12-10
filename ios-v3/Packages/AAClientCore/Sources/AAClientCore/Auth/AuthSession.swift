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

/// Manages the authenticated user session with Keychain persistence and single-flight access-token refresh.
/// Connectivity errors never sign the user out; only a definitive 401 from `/auth/refresh` clears credentials.
public actor AuthSession {
    private static let persistedKey = "active_account_session_v1"

    private let store: any SecretStore
    private let identity: ClientIdentityStore
    private let urlSession: URLSession

    public private(set) var serverURL: URL?
    public private(set) var user: UserView?
    private var accessToken: String?
    private var accessTokenExpiresAt: Date?
    private var refreshToken: String?
    private var refreshInFlight: Task<String, Error>?

    public init(store: any SecretStore, identity: ClientIdentityStore, urlSession: URLSession = .shared) {
        self.store = store
        self.identity = identity
        self.urlSession = urlSession
        if let saved = try? store.value(PersistedAccountSession.self, for: Self.persistedKey),
           let url = URL(string: saved.serverURL)
        {
            self.serverURL = url
            self.user = saved.user
            self.refreshToken = saved.refreshToken
        }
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
        return try ControlHTTPClient(baseURL: serverURL, session: urlSession)
    }

    public func signInLocal(serverURL: String, email: String, password: String) async throws -> UserView {
        let http = try ControlHTTPClient(serverURLString: serverURL, session: urlSession)
        let cid = try identity.clientID()
        let response = try await http.login(email: email, password: password, clientID: cid)
        try applyTokenResponse(response, serverURL: http.baseURL)
        return response.user
    }

    public func completeOAuth(serverURL: String, code: String, redirectURI: String, state: String) async throws -> UserView {
        let http = try ControlHTTPClient(serverURLString: serverURL, session: urlSession)
        let cid = try identity.clientID()
        let response = try await http.oauthCallback(code: code, redirectURI: redirectURI, state: state, clientID: cid)
        try applyTokenResponse(response, serverURL: http.baseURL)
        return response.user
    }

    /// Returns a fresh access token, coalescing concurrent refresh attempts into one network round-trip.
    public func validAccessToken(forceRefresh: Bool = false) async throws -> String {
        if !forceRefresh,
           let token = accessToken,
           let exp = accessTokenExpiresAt,
           exp.timeIntervalSinceNow > 45
        {
            return token
        }
        if let task = refreshInFlight {
            return try await task.value
        }
        guard let rt = refreshToken, let baseURL = serverURL else {
            throw ControlHTTPError.unauthorized("尚未登录")
        }
        let http = try ControlHTTPClient(baseURL: baseURL, session: urlSession)
        let task = Task<String, Error> {
            let response = try await http.refresh(refreshToken: rt)
            return try self.finishRefresh(response, serverURL: baseURL)
        }
        refreshInFlight = task
        defer { refreshInFlight = nil }
        do {
            return try await task.value
        } catch let error as ControlHTTPError where error.isAuthFailure {
            clearLocalState()
            throw error
        }
    }

    /// Authenticated relative-path proxy with one automatic 401 refresh retry.
    public func authenticatedProxyRequest(
        method: String,
        relativePath: String,
        headers: [String: String] = [:],
        body: Data? = nil
    ) async throws -> ProxiedHTTPResponse {
        let http = try httpClient()
        let token = try await validAccessToken()
        let first = try await http.proxyRequest(
            method: method,
            relativePath: relativePath,
            headers: headers,
            body: body,
            accessToken: token
        )
        if first.status == 401 {
            let refreshed = try await validAccessToken(forceRefresh: true)
            return try await http.proxyRequest(
                method: method,
                relativePath: relativePath,
                headers: headers,
                body: body,
                accessToken: refreshed
            )
        }
        return first
    }

    public func signOut() async {
        let rt = refreshToken
        let baseURL = serverURL
        clearLocalState()
        if let rt, let baseURL, let http = try? ControlHTTPClient(baseURL: baseURL, session: urlSession) {
            try? await http.logout(refreshToken: rt)
        }
    }

    private func finishRefresh(_ response: AuthTokenResponse, serverURL: URL) throws -> String {
        try applyTokenResponse(response, serverURL: serverURL)
        return response.accessToken
    }

    private func applyTokenResponse(_ response: AuthTokenResponse, serverURL: URL) throws {
        self.serverURL = serverURL
        self.user = response.user
        self.accessToken = response.accessToken
        let ttl = TimeInterval(max(60, response.expiresIn ?? 900))
        self.accessTokenExpiresAt = Date().addingTimeInterval(ttl)
        if let newRefresh = response.refreshToken, !newRefresh.isEmpty {
            self.refreshToken = newRefresh
        }
        if let persistedRefresh = self.refreshToken {
            let persisted = PersistedAccountSession(
                serverURL: serverURL.absoluteString,
                user: response.user,
                refreshToken: persistedRefresh
            )
            try store.setValue(persisted, for: Self.persistedKey)
        }
    }

    private func clearLocalState() {
        serverURL = nil
        user = nil
        accessToken = nil
        accessTokenExpiresAt = nil
        refreshToken = nil
        try? store.remove(Self.persistedKey)
    }
}
