import Foundation

public struct OidcPublicConfig: Codable, Sendable, Hashable {
    public var issuer: String?
    public var authorizationEndpoint: String?
    public var clientID: String?
    public var scopes: [String]?

    enum CodingKeys: String, CodingKey {
        case issuer
        case authorizationEndpoint = "authorization_endpoint"
        case clientID = "client_id"
        case scopes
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
        case serverTime = "server_time"
    }
}

public struct UserView: Codable, Sendable, Hashable {
    public var id: String
    public var email: String
    public var displayName: String?
    public var isAdmin: Bool?
    public var avatarURL: String?

    enum CodingKeys: String, CodingKey {
        case id
        case email
        case displayName = "display_name"
        case isAdmin = "is_admin"
        case avatarURL = "avatar_url"
    }

    public init(id: String, email: String, displayName: String? = nil, isAdmin: Bool? = nil, avatarURL: String? = nil) {
        self.id = id
        self.email = email
        self.displayName = displayName
        self.isAdmin = isAdmin
        self.avatarURL = avatarURL
    }

    public var label: String {
        if let name = displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        return email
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

    enum CodingKeys: String, CodingKey {
        case iosRoute = "ios_route"
        case androidRoute = "android_route"
        case webPushEnabled = "web_push_enabled"
        case vapidPublicKey = "vapid_public_key"
    }

    public init(
        iosRoute: IosPushRoute,
        androidRoute: AndroidPushRoute = .disabled,
        webPushEnabled: Bool = false,
        vapidPublicKey: String? = nil
    ) {
        self.iosRoute = iosRoute
        self.androidRoute = androidRoute
        self.webPushEnabled = webPushEnabled
        self.vapidPublicKey = vapidPublicKey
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
