// Dual-channel mobile push coordination (direct APNs + JPush) aligned with `server-v3/aa_control/api/push.py`.
// Queries `GET /push/config` so the app registers whichever token kind (`apns` hex vs `jpush` registration_id)
// the connected server actually delivers on, with fallback to a build-channel default for older servers.

import Foundation

public struct PushNotificationDestination: Sendable, Hashable {
    public let deviceID: String
    public let sessionID: String?
    public let eventType: String
    public let encryptedDevice: Bool
    public let agentID: String?
    public let deviceColor: String?
    public let eventID: String?
    public let interactionID: String?
    public let interactionRole: String?
    public let blocking: Bool?
    public let isSilent: Bool
    public let actorRole: String?

    public init(
        deviceID: String,
        sessionID: String?,
        eventType: String,
        encryptedDevice: Bool,
        agentID: String? = nil,
        deviceColor: String? = nil,
        eventID: String? = nil,
        interactionID: String? = nil,
        interactionRole: String? = nil,
        blocking: Bool? = nil,
        isSilent: Bool = false,
        actorRole: String? = nil
    ) {
        self.deviceID = deviceID
        self.sessionID = encryptedDevice ? nil : sessionID
        self.eventType = eventType
        self.encryptedDevice = encryptedDevice
        self.agentID = encryptedDevice ? nil : agentID
        self.deviceColor = deviceColor
        self.eventID = eventID
        self.interactionID = encryptedDevice ? nil : interactionID
        self.interactionRole = encryptedDevice ? nil : interactionRole
        self.blocking = encryptedDevice ? nil : blocking
        self.isSilent = isSilent
        self.actorRole = actorRole
    }

    /// Parses APNs (`aa.*`) and JPush (`aa_*` top-level or `extras.aa_*`) notification `userInfo` dictionaries
    /// produced by `server-v3/aa_control/infra/push/payload.py`.
    public static func parse(userInfo: [AnyHashable: Any]) -> PushNotificationDestination? {
        let aaDict = userInfo["aa"] as? [AnyHashable: Any]
        let extrasDict = userInfo["extras"] as? [AnyHashable: Any]
        let apsDict = userInfo["aps"] as? [AnyHashable: Any]

        func readString(_ keys: [String]) -> String? {
            for dict in [aaDict, extrasDict, userInfo].compactMap({ $0 }) {
                for key in keys {
                    if let val = (dict[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       !val.isEmpty
                    {
                        return val
                    }
                }
            }
            return nil
        }

        func readOptionalBool(_ keys: [String]) -> Bool? {
            for dict in [aaDict, extrasDict, userInfo].compactMap({ $0 }) {
                for key in keys {
                    if let b = dict[key] as? Bool { return b }
                    if let s = (dict[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                        if s == "true" || s == "1" { return true }
                        if s == "false" || s == "0" { return false }
                    }
                    if let n = dict[key] as? NSNumber { return n.boolValue }
                }
            }
            return nil
        }

        guard let deviceID = readString(["device_id", "aa_device_id"]) else {
            return nil
        }
        let encrypted = readOptionalBool(["encrypted", "encrypted_device", "aa_encrypted", "aa_encrypted_device"]) ?? false
        let sessionID = encrypted ? nil : readString(["session_id", "aa_session_id"])
        let eventType = readString(["event_type", "aa_event_type", "event"]) ?? "activity"
        let agentID = encrypted ? nil : readString(["agent_id", "aa_agent_id"])
        let deviceColor = readString(["device_color", "aa_device_color"])
        let eventID = readString(["event_id", "aa_event_id"])
        let interactionID = encrypted ? nil : readString(["interaction_id", "aa_interaction_id"])
        let interactionRole = encrypted ? nil : readString(["interaction_role", "aa_interaction_role"])
        let blocking = encrypted ? nil : readOptionalBool(["blocking", "aa_blocking"])
        let actorRole = readString(["actor_role", "aa_actor_role"])

        let explicitSilent = readOptionalBool(["silent", "aa_silent"])
        let apsSound = (apsDict?["sound"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let silentFromAPNsSound = (apsSound == LiveActivityAlertSoundName.silent)
        let isSilent = explicitSilent ?? silentFromAPNsSound

        return PushNotificationDestination(
            deviceID: deviceID,
            sessionID: sessionID,
            eventType: eventType,
            encryptedDevice: encrypted,
            agentID: agentID,
            deviceColor: deviceColor,
            eventID: eventID,
            interactionID: interactionID,
            interactionRole: interactionRole,
            blocking: blocking,
            isSilent: isSilent,
            actorRole: actorRole
        )
    }
}

/// Buffers a tapped notification destination during cold launch (before `AppShellAssembly` is attached and
/// workspace auth has resolved), then delivers it once the workspace is ready.
public struct PendingPushDestinationQueue: Sendable, Equatable {
    public private(set) var pending: PushNotificationDestination?

    public init() {}

    /// Returns `destination` immediately when `isWorkspaceReady` is `true`, otherwise retains the
    /// latest tapped destination until `consumeIfReady(isWorkspaceReady: true)` is called.
    @discardableResult
    public mutating func enqueue(
        _ destination: PushNotificationDestination,
        isWorkspaceReady: Bool
    ) -> PushNotificationDestination? {
        if isWorkspaceReady {
            pending = nil
            return destination
        }
        pending = destination
        return nil
    }

    /// Consumes and returns the buffered destination once the workspace is ready.
    public mutating func consumeIfReady(isWorkspaceReady: Bool) -> PushNotificationDestination? {
        guard isWorkspaceReady, let destination = pending else { return nil }
        pending = nil
        return destination
    }

    public mutating func clear() {
        pending = nil
    }
}

public enum PushPermissionDecisionStatus: Sendable, Equatable {
    case notDetermined
    case denied
    case authorized
    case provisional
    case ephemeral
}

public enum PushPermissionAction: Sendable, Equatable {
    /// Do nothing (signed out, user disabled notifications, server has no push route, or OS permission denied).
    case none
    /// First-time prompt: ask iOS for alert/badge/sound authorization, then register for APNs.
    case requestAuthorizationAndRegister
    /// Permission already granted: silently ensure `registerForRemoteNotifications()` is active without prompting.
    case registerForRemoteNotificationsSilently
    /// Local-only prompt (e.g., signed-out LAN-only mode): request local `UNUserNotificationCenter` permission without APNs registration.
    case requestLocalAuthorizationOnly
}

public enum PushPermissionPolicy {
    /// Determines whether the app should prompt for system notification permission or silently
    /// refresh APNs registration based on auth state, user toggle, server capability, and OS status.
    public static func action(
        isSignedIn: Bool,
        pushEnabledByUser: Bool,
        activeRoute: IosPushRoute,
        authorizationStatus: PushPermissionDecisionStatus
    ) -> PushPermissionAction {
        guard isSignedIn, pushEnabledByUser, activeRoute != .disabled else {
            return .none
        }
        switch authorizationStatus {
        case .notDetermined:
            return .requestAuthorizationAndRegister
        case .authorized, .provisional, .ephemeral:
            return .registerForRemoteNotificationsSilently
        case .denied:
            return .none
        }
    }

    /// Determines whether a LAN-only (or signed-out local) workspace should prompt for local notification permission.
    public static func localAction(
        isWorkspaceActive: Bool,
        pushEnabledByUser: Bool,
        authorizationStatus: PushPermissionDecisionStatus
    ) -> PushPermissionAction {
        guard isWorkspaceActive, pushEnabledByUser else {
            return .none
        }
        switch authorizationStatus {
        case .notDetermined:
            return .requestLocalAuthorizationOnly
        case .authorized, .provisional, .ephemeral, .denied:
            return .none
        }
    }
}

public protocol PushTokenRegistrar: Sendable {
    func fetchPushConfig() async throws -> PushConfigResponse
    func putPushToken(clientID: String, token: String, label: String?) async throws
    func putPushToken(
        clientID: String,
        token: String,
        label: String?,
        preferences: MobilePushTokenPreferences?
    ) async throws
    func deletePushToken(clientID: String) async throws
}

public extension PushTokenRegistrar {
    func putPushToken(
        clientID: String,
        token: String,
        label: String?,
        preferences: MobilePushTokenPreferences?
    ) async throws {
        try await putPushToken(clientID: clientID, token: token, label: label)
    }
}

/// Live `PushTokenRegistrar` backed by `AuthSession`.
public struct AuthSessionPushRegistrar: PushTokenRegistrar {
    private let auth: AuthSession

    public init(auth: AuthSession) {
        self.auth = auth
    }

    public func fetchPushConfig() async throws -> PushConfigResponse {
        let http = try await auth.httpClient()
        do {
            return try await http.pushConfig()
        } catch ControlHTTPError.notFound {
            // Older server-v3 deployments without `/push/config` still publish accurate push status on `/readyz`.
            if let fromReadyz = try? await http.readyzPushConfig() {
                return fromReadyz
            }
            throw ControlHTTPError.notFound("/push/config")
        }
    }

    public func putPushToken(clientID: String, token: String, label: String?) async throws {
        try await putPushToken(clientID: clientID, token: token, label: label, preferences: nil)
    }

    public func putPushToken(
        clientID: String,
        token: String,
        label: String?,
        preferences: MobilePushTokenPreferences?
    ) async throws {
        let http = try await auth.httpClient()
        let accessToken = try await auth.validAccessToken()
        _ = try await http.putMobilePushToken(
            accessToken: accessToken,
            clientID: clientID,
            platform: "ios",
            pushToken: token,
            label: label,
            preferences: preferences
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
    public var liveActivityPushEnabled: Bool
    public var liveActivityPushToStartEnabled: Bool
    public var registeredToken: String?
    public var lastError: String?

    public init(
        activeRoute: IosPushRoute = .disabled,
        liveActivityPushEnabled: Bool = false,
        liveActivityPushToStartEnabled: Bool = false,
        registeredToken: String? = nil,
        lastError: String? = nil
    ) {
        self.activeRoute = activeRoute
        self.liveActivityPushEnabled = liveActivityPushEnabled
        self.liveActivityPushToStartEnabled = liveActivityPushToStartEnabled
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
    private var lastUploadedPreferences: MobilePushTokenPreferences?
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

    /// Queries `GET /push/config` (falling back to `fallbackRoute` on HTTP 404) and uploads the matching token
    /// together with optional per-client notification preferences.
    @discardableResult
    public func syncRegistration(
        clientID: String,
        enabledByUser: Bool = true,
        preferences: MobilePushTokenPreferences? = nil
    ) async -> PushSyncState {
        let route: IosPushRoute
        let liveActivityEnabled: Bool
        let liveActivityPushToStartEnabled: Bool
        do {
            let cfg = try await registrar.fetchPushConfig()
            route = cfg.iosRoute
            liveActivityEnabled = cfg.apnsLiveActivityEnabled
            liveActivityPushToStartEnabled = cfg.apnsLiveActivityPushToStartEnabled
        } catch let error as ControlHTTPError {
            if case .notFound = error {
                route = fallbackRoute
                liveActivityEnabled = (fallbackRoute == .apns)
                liveActivityPushToStartEnabled = false
            } else {
                state.lastError = error.localizedDescription
                if !enabledByUser {
                    await unregister(clientID: clientID)
                }
                return state
            }
        } catch {
            state.lastError = error.localizedDescription
            if !enabledByUser {
                await unregister(clientID: clientID)
            }
            return state
        }

        state.activeRoute = route
        state.liveActivityPushEnabled = liveActivityEnabled
        state.liveActivityPushToStartEnabled = liveActivityPushToStartEnabled

        guard enabledByUser else {
            await unregister(clientID: clientID)
            return state
        }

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
            lastUploadedPreferences = nil
            state.lastError = nil
            return state
        }

        if state.registeredToken == tokenToUpload && lastUploadedPreferences == preferences {
            state.lastError = nil
            return state
        }

        do {
            try await registrar.putPushToken(
                clientID: clientID,
                token: tokenToUpload,
                label: deviceLabel,
                preferences: preferences
            )
            state.registeredToken = tokenToUpload
            lastUploadedPreferences = preferences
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
            lastUploadedPreferences = nil
            state.lastError = nil
        } catch {
            state.lastError = error.localizedDescription
        }
    }
}
