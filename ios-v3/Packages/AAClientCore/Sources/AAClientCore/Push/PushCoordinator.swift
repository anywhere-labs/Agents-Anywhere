// Dual-channel mobile push coordination (direct APNs + JPush) aligned with `server-v3/aa_control/api/push.py`.
// Queries `GET /push/config` so the app registers whichever token kind (`apns` hex vs `jpush` registration_id)
// the connected server actually delivers on, with fallback to a build-channel default for older servers.

import Foundation

public struct PushNotificationDestination: Sendable, Hashable {
    public let deviceID: String
    public let sessionID: String?
    public let eventType: String
    public let encryptedDevice: Bool

    public init(deviceID: String, sessionID: String?, eventType: String, encryptedDevice: Bool) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.eventType = eventType
        self.encryptedDevice = encryptedDevice
    }

    /// Parses APNs / JPush notification `userInfo` dictionaries produced by `server-v3/aa_control/infra/push/payload.py`.
    public static func parse(userInfo: [AnyHashable: Any]) -> PushNotificationDestination? {
        // Payload fields may live at top level (JPush extras / APNs custom keys) or nested under `"aa"`.
        let root: [AnyHashable: Any]
        if let nested = userInfo["aa"] as? [AnyHashable: Any] {
            root = nested
        } else {
            root = userInfo
        }
        guard let deviceID = (root["device_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !deviceID.isEmpty
        else {
            return nil
        }
        let encrypted: Bool = {
            if let b = root["encrypted_device"] as? Bool { return b }
            if let s = root["encrypted_device"] as? String { return s == "true" || s == "1" }
            if let n = root["encrypted_device"] as? NSNumber { return n.boolValue }
            return false
        }()
        let rawSession = (root["session_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let sessionID = encrypted ? nil : (rawSession?.isEmpty == false ? rawSession : nil)
        let eventType = (root["event_type"] as? String) ?? "activity"
        return PushNotificationDestination(
            deviceID: deviceID,
            sessionID: sessionID,
            eventType: eventType,
            encryptedDevice: encrypted
        )
    }
}

public protocol PushTokenRegistrar: Sendable {
    func fetchPushConfig() async throws -> PushConfigResponse
    func putPushToken(clientID: String, token: String, label: String?) async throws
    func deletePushToken(clientID: String) async throws
}

/// Live `PushTokenRegistrar` backed by `AuthSession`.
public struct AuthSessionPushRegistrar: PushTokenRegistrar {
    private let auth: AuthSession

    public init(auth: AuthSession) {
        self.auth = auth
    }

    public func fetchPushConfig() async throws -> PushConfigResponse {
        let http = try await auth.httpClient()
        return try await http.pushConfig()
    }

    public func putPushToken(clientID: String, token: String, label: String?) async throws {
        let http = try await auth.httpClient()
        let accessToken = try await auth.validAccessToken()
        _ = try await http.putMobilePushToken(
            accessToken: accessToken,
            clientID: clientID,
            platform: "ios",
            pushToken: token,
            label: label
        )
    }

    public func deletePushToken(clientID: String) async throws {
        let http = try await auth.httpClient()
        let accessToken = try await auth.validAccessToken()
        _ = try await http.deleteMobilePushToken(accessToken: accessToken, clientID: clientID)
    }
}

public struct PushSyncState: Sendable, Hashable {
    public var activeRoute: IosPushRoute
    public var registeredToken: String?
    public var lastError: String?

    public init(activeRoute: IosPushRoute = .disabled, registeredToken: String? = nil, lastError: String? = nil) {
        self.activeRoute = activeRoute
        self.registeredToken = registeredToken
        self.lastError = lastError
    }
}

/// Coordinates APNs device token and JPush registration_id and uploads only the token matching `server-v3`'s `ios_route`.
public actor PushCoordinator {
    private let registrar: any PushTokenRegistrar
    private let fallbackRoute: IosPushRoute
    private let deviceLabel: String

    private var apnsHexToken: String?
    private var jpushRegistrationID: String?
    public private(set) var state = PushSyncState()

    public init(
        registrar: any PushTokenRegistrar,
        fallbackRoute: IosPushRoute = .apns,
        deviceLabel: String = "iOS"
    ) {
        self.registrar = registrar
        self.fallbackRoute = fallbackRoute
        self.deviceLabel = deviceLabel
    }

    public static func hexToken(from deviceTokenData: Data) -> String {
        deviceTokenData.map { String(format: "%02x", $0) }.joined()
    }

    public func setAPNsDeviceToken(_ data: Data) {
        apnsHexToken = Self.hexToken(from: data)
    }

    public func setAPNsHexToken(_ hex: String) {
        let trimmed = hex.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        apnsHexToken = trimmed.isEmpty ? nil : trimmed
    }

    public func setJPushRegistrationID(_ registrationID: String) {
        let trimmed = registrationID.trimmingCharacters(in: .whitespacesAndNewlines)
        jpushRegistrationID = trimmed.isEmpty ? nil : trimmed
    }

    /// Queries `GET /push/config` (falling back to `fallbackRoute` on HTTP 404) and uploads the matching token.
    @discardableResult
    public func syncRegistration(clientID: String, enabledByUser: Bool = true) async -> PushSyncState {
        guard enabledByUser else {
            await unregister(clientID: clientID)
            return state
        }

        let route: IosPushRoute
        do {
            let cfg = try await registrar.fetchPushConfig()
            route = cfg.iosRoute
        } catch let error as ControlHTTPError {
            if case .notFound = error {
                route = fallbackRoute
            } else {
                state.lastError = error.localizedDescription
                return state
            }
        } catch {
            state.lastError = error.localizedDescription
            return state
        }

        state.activeRoute = route
        let tokenToUpload: String?
        switch route {
        case .apns:
            tokenToUpload = apnsHexToken
        case .jpush:
            tokenToUpload = jpushRegistrationID
        case .disabled:
            tokenToUpload = nil
        }

        guard let tokenToUpload, !tokenToUpload.isEmpty else {
            state.registeredToken = nil
            state.lastError = nil
            return state
        }

        if state.registeredToken == tokenToUpload {
            state.lastError = nil
            return state
        }

        do {
            try await registrar.putPushToken(clientID: clientID, token: tokenToUpload, label: deviceLabel)
            state.registeredToken = tokenToUpload
            state.lastError = nil
        } catch {
            state.lastError = error.localizedDescription
        }
        return state
    }

    public func unregister(clientID: String) async {
        do {
            try await registrar.deletePushToken(clientID: clientID)
            state.registeredToken = nil
            state.lastError = nil
        } catch {
            state.lastError = error.localizedDescription
        }
    }
}
