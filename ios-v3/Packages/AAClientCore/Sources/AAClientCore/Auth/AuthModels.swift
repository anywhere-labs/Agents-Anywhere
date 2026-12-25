import Foundation
import MeshCall

public struct OidcPublicConfig: Codable, Sendable, Hashable {
    public var issuer: String?
    public var authorizationEndpoint: String?
    public var tokenEndpoint: String?
    public var userinfoEndpoint: String?
    public var clientID: String?
    public var scopes: String?

    enum CodingKeys: String, CodingKey {
        case issuer
        case authorizationEndpoint = "authorization_endpoint"
        case tokenEndpoint = "token_endpoint"
        case userinfoEndpoint = "userinfo_endpoint"
        case clientID = "client_id"
        case scopes
    }

    public init(
        issuer: String? = nil,
        authorizationEndpoint: String? = nil,
        tokenEndpoint: String? = nil,
        userinfoEndpoint: String? = nil,
        clientID: String? = nil,
        scopes: String? = nil
    ) {
        self.issuer = issuer
        self.authorizationEndpoint = authorizationEndpoint
        self.tokenEndpoint = tokenEndpoint
        self.userinfoEndpoint = userinfoEndpoint
        self.clientID = clientID
        self.scopes = scopes
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.issuer = try c.decodeIfPresent(String.self, forKey: .issuer)
        self.authorizationEndpoint = try c.decodeIfPresent(String.self, forKey: .authorizationEndpoint)
        self.tokenEndpoint = try c.decodeIfPresent(String.self, forKey: .tokenEndpoint)
        self.userinfoEndpoint = try c.decodeIfPresent(String.self, forKey: .userinfoEndpoint)
        self.clientID = try c.decodeIfPresent(String.self, forKey: .clientID)
        if let str = try? c.decodeIfPresent(String.self, forKey: .scopes) {
            self.scopes = str
        } else if let arr = try? c.decodeIfPresent([String].self, forKey: .scopes) {
            self.scopes = arr.joined(separator: " ")
        } else {
            self.scopes = nil
        }
    }
}

public struct AuthConfigResponse: Codable, Sendable, Hashable {
    public var authMode: String
    public var needsBootstrap: Bool
    public var registrationOpen: Bool
    public var oauthEnabled: Bool
    public var oauthProviderLabel: String?
    public var oidc: OidcPublicConfig?
    public var termsURL: String?
    public var privacyURL: String?
    public var webOrigin: String?
    public var serverTime: String

    enum CodingKeys: String, CodingKey {
        case authMode = "auth_mode"
        case needsBootstrap = "needs_bootstrap"
        case registrationOpen = "registration_open"
        case oauthEnabled = "oauth_enabled"
        case oauthProviderLabel = "oauth_provider_label"
        case oidc
        case termsURL = "terms_url"
        case privacyURL = "privacy_url"
        case webOrigin = "web_origin"
        case serverTime = "server_time"
    }
}

public struct UserView: Codable, Sendable, Hashable {
    public var id: String
    public var email: String
    public var displayName: String?
    public var role: String?
    public var isAdmin: Bool?
    public var avatarURL: String?
    public var plan: String?
    public var entitlements: [String: JSONValue]?

    enum CodingKeys: String, CodingKey {
        case id
        case email
        case displayName = "display_name"
        case role
        case isAdmin = "is_admin"
        case avatar
        case avatarURL = "avatar_url"
        case plan
        case entitlements
    }

    public init(
        id: String,
        email: String,
        displayName: String? = nil,
        role: String? = nil,
        isAdmin: Bool? = nil,
        avatarURL: String? = nil,
        plan: String? = nil,
        entitlements: [String: JSONValue]? = nil
    ) {
        self.id = id
        self.email = email
        self.displayName = displayName
        self.role = role
        self.isAdmin = isAdmin ?? (role == "admin" ? true : nil)
        self.avatarURL = avatarURL
        self.plan = plan
        self.entitlements = entitlements
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.email = (try? c.decodeIfPresent(String.self, forKey: .email)) ?? ""
        self.displayName = try c.decodeIfPresent(String.self, forKey: .displayName)
        let decodedRole = try c.decodeIfPresent(String.self, forKey: .role)
        self.role = decodedRole
        let decodedIsAdmin = try c.decodeIfPresent(Bool.self, forKey: .isAdmin)
        self.isAdmin = decodedIsAdmin ?? (decodedRole == "admin")
        self.avatarURL = (try? c.decodeIfPresent(String.self, forKey: .avatar))
            ?? (try? c.decodeIfPresent(String.self, forKey: .avatarURL))
        self.plan = try c.decodeIfPresent(String.self, forKey: .plan)
        self.entitlements = try? c.decodeIfPresent([String: JSONValue].self, forKey: .entitlements)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(email, forKey: .email)
        try c.encodeIfPresent(displayName, forKey: .displayName)
        try c.encodeIfPresent(role, forKey: .role)
        try c.encodeIfPresent(isAdmin, forKey: .isAdmin)
        try c.encodeIfPresent(avatarURL, forKey: .avatar)
        try c.encodeIfPresent(plan, forKey: .plan)
        try c.encodeIfPresent(entitlements, forKey: .entitlements)
    }

    public var label: String {
        if let name = displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return email.isEmpty ? id : email
    }
}

public struct AuthTokenResponse: Codable, Sendable, Hashable {
    public var user: UserView
    public var accessToken: String
    public var refreshToken: String?
    public var expiresIn: Int?
    public var accessLevel: String?

    enum CodingKeys: String, CodingKey {
        case user
        case accessToken = "access_token"
        case refreshToken = "refresh_token"
        case expiresIn = "expires_in"
        case accessLevel = "access_level"
    }

    public init(
        user: UserView,
        accessToken: String,
        refreshToken: String? = nil,
        expiresIn: Int? = nil,
        accessLevel: String? = nil
    ) {
        self.user = user
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.expiresIn = expiresIn
        self.accessLevel = accessLevel
    }
}

public struct OAuthStartResponse: Codable, Sendable, Hashable {
    public var authorizeURL: String
    public var state: String

    enum CodingKeys: String, CodingKey {
        case authorizeURL = "authorize_url"
        case state
    }
}

public struct RouterTokenEntry: Codable, Sendable, Hashable {
    public var routerID: String?
    public var routerURL: String
    public var token: String
    public var expiresAt: String

    enum CodingKeys: String, CodingKey {
        case routerID = "router_id"
        case routerURL = "router_url"
        case token
        case expiresAt = "expires_at"
    }

    public init(routerID: String? = nil, routerURL: String, token: String, expiresAt: String) {
        self.routerID = routerID
        self.routerURL = routerURL
        self.token = token
        self.expiresAt = expiresAt
    }
}

public struct ClientRouterTokenResponse: Codable, Sendable, Hashable {
    public var tokens: [RouterTokenEntry]

    public init(tokens: [RouterTokenEntry]) {
        self.tokens = tokens
    }
}

public enum IosPushRoute: String, Codable, Sendable, Hashable {
    case apns
    case jpush
    case disabled
}

public enum AndroidPushRoute: String, Codable, Sendable, Hashable {
    case jpush
    case disabled
}

public struct PushConfigResponse: Codable, Sendable, Hashable {
    public var iosRoute: IosPushRoute
    public var androidRoute: AndroidPushRoute
    public var webPushEnabled: Bool
    public var vapidPublicKey: String?
    public var apnsLiveActivityEnabled: Bool
    public var apnsLiveActivityPushToStartEnabled: Bool

    enum CodingKeys: String, CodingKey {
        case iosRoute = "ios_route"
        case androidRoute = "android_route"
        case webPushEnabled = "web_push_enabled"
        case vapidPublicKey = "vapid_public_key"
        case apnsLiveActivityEnabled = "apns_live_activity_enabled"
        case apnsLiveActivityPushToStartEnabled = "apns_live_activity_push_to_start_enabled"
    }

    public init(
        iosRoute: IosPushRoute,
        androidRoute: AndroidPushRoute = .disabled,
        webPushEnabled: Bool = false,
        vapidPublicKey: String? = nil,
        apnsLiveActivityEnabled: Bool? = nil,
        apnsLiveActivityPushToStartEnabled: Bool = false
    ) {
        self.iosRoute = iosRoute
        self.androidRoute = androidRoute
        self.webPushEnabled = webPushEnabled
        self.vapidPublicKey = vapidPublicKey
        self.apnsLiveActivityEnabled = apnsLiveActivityEnabled ?? (iosRoute == .apns)
        self.apnsLiveActivityPushToStartEnabled = apnsLiveActivityPushToStartEnabled
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let iosRoute = try c.decode(IosPushRoute.self, forKey: .iosRoute)
        let androidRoute = try c.decodeIfPresent(AndroidPushRoute.self, forKey: .androidRoute) ?? .disabled
        let webPushEnabled = try c.decodeIfPresent(Bool.self, forKey: .webPushEnabled) ?? false
        let vapidPublicKey = try c.decodeIfPresent(String.self, forKey: .vapidPublicKey)
        let apnsLA = try c.decodeIfPresent(Bool.self, forKey: .apnsLiveActivityEnabled) ?? (iosRoute == .apns)
        let apnsPTS = try c.decodeIfPresent(Bool.self, forKey: .apnsLiveActivityPushToStartEnabled) ?? false
        self.iosRoute = iosRoute
        self.androidRoute = androidRoute
        self.webPushEnabled = webPushEnabled
        self.vapidPublicKey = vapidPublicKey
        self.apnsLiveActivityEnabled = apnsLA
        self.apnsLiveActivityPushToStartEnabled = apnsPTS
    }
}

public struct MobilePushTokenPreferences: Encodable, Sendable, Hashable {
    public var notificationsEnabled: Bool?
    public var notifyOnApproval: Bool?
    public var notifyOnQuestion: Bool?
    public var notifyOnComplete: Bool?
    public var notifyOnError: Bool?
    public var notifySound: Bool?
    public var apnsEnvironment: String?

    public init(
        notificationsEnabled: Bool? = nil,
        notifyOnApproval: Bool? = nil,
        notifyOnQuestion: Bool? = nil,
        notifyOnComplete: Bool? = nil,
        notifyOnError: Bool? = nil,
        notifySound: Bool? = nil,
        apnsEnvironment: String? = nil
    ) {
        self.notificationsEnabled = notificationsEnabled
        self.notifyOnApproval = notifyOnApproval
        self.notifyOnQuestion = notifyOnQuestion
        self.notifyOnComplete = notifyOnComplete
        self.notifyOnError = notifyOnError
        self.notifySound = notifySound
        self.apnsEnvironment = apnsEnvironment
    }

    public var isEmpty: Bool {
        notificationsEnabled == nil
            && notifyOnApproval == nil
            && notifyOnQuestion == nil
            && notifyOnComplete == nil
            && notifyOnError == nil
            && notifySound == nil
            && apnsEnvironment == nil
    }
}

public struct PutMobilePushTokenResponse: Codable, Sendable, Hashable {
    public var ok: Bool
    public var clientID: String
    public var platform: String

    enum CodingKeys: String, CodingKey {
        case ok
        case clientID = "client_id"
        case platform
    }
}

public struct DeleteMobilePushTokenResponse: Codable, Sendable, Hashable {
    public var ok: Bool
    public var removed: Bool
}

/// Account-wide synced push notification preferences (`GET` / `PUT /push/preferences`).
/// Uses optional decoding with safe defaults so older or partial server payloads never fail decoding.
public struct PushPreferencesResponse: Codable, Sendable, Hashable {
    public var notifySharedActivity: Bool
    public var notifyOnApproval: Bool
    public var notifyOnQuestion: Bool
    public var notifyOnComplete: Bool
    public var notifyOnError: Bool
    public var notifySound: Bool

    enum CodingKeys: String, CodingKey {
        case notifySharedActivity = "notify_shared_activity"
        case notifyOnApproval = "notify_on_approval"
        case notifyOnQuestion = "notify_on_question"
        case notifyOnComplete = "notify_on_complete"
        case notifyOnError = "notify_on_error"
        case notifySound = "notify_sound"
    }

    public init(
        notifySharedActivity: Bool = false,
        notifyOnApproval: Bool = true,
        notifyOnQuestion: Bool = true,
        notifyOnComplete: Bool = true,
        notifyOnError: Bool = true,
        notifySound: Bool = true
    ) {
        self.notifySharedActivity = notifySharedActivity
        self.notifyOnApproval = notifyOnApproval
        self.notifyOnQuestion = notifyOnQuestion
        self.notifyOnComplete = notifyOnComplete
        self.notifyOnError = notifyOnError
        self.notifySound = notifySound
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.notifySharedActivity = try c.decodeIfPresent(Bool.self, forKey: .notifySharedActivity) ?? false
        self.notifyOnApproval = try c.decodeIfPresent(Bool.self, forKey: .notifyOnApproval) ?? true
        self.notifyOnQuestion = try c.decodeIfPresent(Bool.self, forKey: .notifyOnQuestion) ?? true
        self.notifyOnComplete = try c.decodeIfPresent(Bool.self, forKey: .notifyOnComplete) ?? true
        self.notifyOnError = try c.decodeIfPresent(Bool.self, forKey: .notifyOnError) ?? true
        self.notifySound = try c.decodeIfPresent(Bool.self, forKey: .notifySound) ?? true
    }
}

/// Partial update payload for `PUT /push/preferences` aligned with `server-v3/aa_control/core/models.py`.
public struct PutPushPreferencesRequest: Encodable, Sendable, Hashable {
    public var notifySharedActivity: Bool?
    public var notifyOnApproval: Bool?
    public var notifyOnQuestion: Bool?
    public var notifyOnComplete: Bool?
    public var notifyOnError: Bool?
    public var notifySound: Bool?

    enum CodingKeys: String, CodingKey {
        case notifySharedActivity = "notify_shared_activity"
        case notifyOnApproval = "notify_on_approval"
        case notifyOnQuestion = "notify_on_question"
        case notifyOnComplete = "notify_on_complete"
        case notifyOnError = "notify_on_error"
        case notifySound = "notify_sound"
    }

    public init(
        notifySharedActivity: Bool? = nil,
        notifyOnApproval: Bool? = nil,
        notifyOnQuestion: Bool? = nil,
        notifyOnComplete: Bool? = nil,
        notifyOnError: Bool? = nil,
        notifySound: Bool? = nil
    ) {
        self.notifySharedActivity = notifySharedActivity
        self.notifyOnApproval = notifyOnApproval
        self.notifyOnQuestion = notifyOnQuestion
        self.notifyOnComplete = notifyOnComplete
        self.notifyOnError = notifyOnError
        self.notifySound = notifySound
    }

    public var hasExtendedFields: Bool {
        notifyOnApproval != nil
            || notifyOnQuestion != nil
            || notifyOnComplete != nil
            || notifyOnError != nil
            || notifySound != nil
    }

    /// Legacy fallback payload for older `server-v3` (`extra="forbid"`) that only accepts `notify_shared_activity`.
    public func legacySharedOnly() -> PutPushPreferencesRequest? {
        guard let shared = notifySharedActivity else { return nil }
        return PutPushPreferencesRequest(notifySharedActivity: shared)
    }
}

public struct ProxiedHTTPResponse: Sendable, Hashable {
    public let status: Int
    public let headers: [String: String]
    public let body: Data

    public init(status: Int, headers: [String: String], body: Data) {
        self.status = status
        self.headers = headers
        self.body = body
    }
}

// MARK: - Mobile QR Code Login & RFC 8628 Device Flow

public struct MobileLoginPayload: Codable, Sendable, Hashable {
    public var type: String
    public var version: Int
    public var serverURL: String
    public var webOrigin: String?
    public var userID: String
    public var userLabel: String
    public var loginToken: String
    public var expiresAt: String?

    enum CodingKeys: String, CodingKey {
        case type
        case version
        case serverURL = "serverUrl"
        case webURL = "webUrl"
        case webOrigin = "webOrigin"
        case userID = "userId"
        case userLabel
        case loginToken
        case expiresAt
    }

    public init(
        type: String = "agents-anywhere.mobile-login",
        version: Int = 3,
        serverURL: String,
        webOrigin: String? = nil,
        userID: String,
        userLabel: String,
        loginToken: String,
        expiresAt: String? = nil
    ) {
        self.type = type
        self.version = version
        self.serverURL = serverURL
        self.webOrigin = webOrigin
        self.userID = userID
        self.userLabel = userLabel
        self.loginToken = loginToken
        self.expiresAt = expiresAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.type = try c.decode(String.self, forKey: .type)
        self.version = try c.decode(Int.self, forKey: .version)
        let explicitServer = try? c.decodeIfPresent(String.self, forKey: .serverURL)
        let explicitWeb = (try? c.decodeIfPresent(String.self, forKey: .webOrigin))
            ?? (try? c.decodeIfPresent(String.self, forKey: .webURL))
        let resolvedServer = explicitServer ?? explicitWeb ?? ""
        self.serverURL = resolvedServer.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanedWeb = explicitWeb?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.webOrigin = (cleanedWeb?.isEmpty == false) ? cleanedWeb : nil
        self.userID = try c.decode(String.self, forKey: .userID)
        let rawLabel = try? c.decodeIfPresent(String.self, forKey: .userLabel)
        let cleanedLabel = rawLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.userLabel = cleanedLabel.isEmpty ? self.userID : cleanedLabel
        self.loginToken = try c.decode(String.self, forKey: .loginToken)
        self.expiresAt = try c.decodeIfPresent(String.self, forKey: .expiresAt)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(type, forKey: .type)
        try c.encode(version, forKey: .version)
        try c.encode(serverURL, forKey: .serverURL)
        try c.encodeIfPresent(webOrigin, forKey: .webOrigin)
        try c.encode(userID, forKey: .userID)
        try c.encode(userLabel, forKey: .userLabel)
        try c.encode(loginToken, forKey: .loginToken)
        try c.encodeIfPresent(expiresAt, forKey: .expiresAt)
    }

    public var isSupportedMobileLoginCode: Bool {
        type == "agents-anywhere.mobile-login"
            && (version == 3 || version == 1)
            && !serverURL.isEmpty
            && !userID.isEmpty
            && !loginToken.isEmpty
    }
}

public struct MobileLoginRequestResponse: Codable, Sendable, Hashable {
    public var status: String
    public var requestSecret: String
    public var expiresAt: String
    public var serverTime: String

    enum CodingKeys: String, CodingKey {
        case status
        case requestSecret = "request_secret"
        case expiresAt = "expires_at"
        case serverTime = "server_time"
    }
}

public struct MobileLoginStatusResponse: Codable, Sendable, Hashable {
    public var status: String
    public var userID: String
    public var deviceName: String?
    public var clientPlatform: String?
    public var expiresAt: String
    public var requestedAt: String?
    public var approvedAt: String?
    public var serverTime: String

    enum CodingKeys: String, CodingKey {
        case status
        case userID = "user_id"
        case deviceName = "device_name"
        case clientPlatform = "client_platform"
        case expiresAt = "expires_at"
        case requestedAt = "requested_at"
        case approvedAt = "approved_at"
        case serverTime = "server_time"
    }
}

public struct DeviceAuthStartResponse: Codable, Sendable, Hashable {
    public var deviceCode: String
    public var userCode: String
    public var verificationURI: String
    public var verificationURIComplete: String
    public var accessLevel: String
    public var expiresAt: String
    public var expiresIn: Int
    public var interval: Int

    enum CodingKeys: String, CodingKey {
        case deviceCode = "device_code"
        case userCode = "user_code"
        case verificationURI = "verification_uri"
        case verificationURIComplete = "verification_uri_complete"
        case accessLevel = "access_level"
        case expiresAt = "expires_at"
        case expiresIn = "expires_in"
        case interval
    }
}

public enum DeviceFlowPollOutcome: Sendable, Hashable {
    case pending(interval: Int)
    case approved(AuthTokenResponse)
    case denied
    case expired
}

// MARK: - Cloud Drive Quota & MCP Authorized Apps

public struct DriveQuotaResponse: Codable, Sendable, Hashable {
    public var enabled: Bool
    public var usedBytes: Int64
    public var quotaBytes: Int64
    public var maxFileBytes: Int64
    public var defaultTTLSeconds: Int
    public var fileCount: Int?

    enum CodingKeys: String, CodingKey {
        case enabled
        case usedBytes = "used_bytes"
        case quotaBytes = "quota_bytes"
        case maxFileBytes = "max_file_bytes"
        case defaultTTLSeconds = "default_ttl_seconds"
        case fileCount = "file_count"
    }
}

public struct McpGrantItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var clientID: String
    public var clientName: String
    public var scopes: [String]
    public var createdAt: String
    public var lastUsedAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case clientID = "client_id"
        case clientName = "client_name"
        case scopes
        case createdAt = "created_at"
        case lastUsedAt = "last_used_at"
    }
}

public struct McpGrantListResponse: Codable, Sendable, Hashable {
    public var grants: [McpGrantItem]
}
