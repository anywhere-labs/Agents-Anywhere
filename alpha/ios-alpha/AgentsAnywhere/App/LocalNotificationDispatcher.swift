import AAAppleNotificationSupport
import AAClientCore
import Foundation
import UserNotifications

/// Posts local `UNNotificationRequest`s decorated by the exact same `NotificationContentDecorator`
/// (`INSendMessageIntent` + `INImage` with `UNNotificationAttachment` fallback) used by `UNNotificationServiceExtension`.
@MainActor
enum LocalNotificationDispatcher {
    static func postSessionAlert(
        title: String,
        body: String,
        deviceID: String,
        sessionID: String?,
        eventType: String,
        encryptedDevice: Bool,
        agentID: String?,
        deviceColor: String?,
        eventID: String? = nil,
        interactionID: String? = nil,
        interactionRole: String? = nil,
        blocking: Bool? = nil,
        soundEnabled: Bool = true,
        forceForegroundBanner: Bool = false,
        style: NotificationDecorationStyle = .automatic
    ) async throws {
        let lowerEvent = eventType.lowercased()
        let isSilent = !soundEnabled
        let mutable = UNMutableNotificationContent()
        mutable.title = encryptedDevice ? E2EENotificationRedaction.pushTitle : title
        mutable.body = encryptedDevice ? E2EENotificationRedaction.genericAlert(for: lowerEvent) : body
        if !isSilent {
            mutable.sound = .default
        }
        switch lowerEvent {
        case "approval", "error":
            mutable.interruptionLevel = .timeSensitive
        case "question":
            mutable.interruptionLevel = .passive
        default:
            mutable.interruptionLevel = .active
        }
        let threadID = (!encryptedDevice && sessionID != nil)
            ? "session:\(sessionID!)"
            : "device:\(deviceID)"
        mutable.threadIdentifier = threadID

        var aaDict: [String: Any] = [
            "v": 1,
            "event_type": lowerEvent,
            "device_id": deviceID,
            "encrypted": encryptedDevice,
        ]
        if isSilent {
            aaDict["silent"] = true
        }
        if let eventID, !eventID.isEmpty {
            aaDict["event_id"] = eventID
        }
        if !encryptedDevice, let sessionID {
            aaDict["session_id"] = sessionID
        }
        if !encryptedDevice, let agentID {
            aaDict["agent_id"] = agentID
        }
        if !encryptedDevice, let interactionID, !interactionID.isEmpty {
            aaDict["interaction_id"] = interactionID
        }
        if !encryptedDevice, let interactionRole, !interactionRole.isEmpty {
            aaDict["interaction_role"] = interactionRole
        }
        if !encryptedDevice, let blocking {
            aaDict["blocking"] = blocking
        }
        if let deviceColor {
            aaDict["device_color"] = deviceColor
        }
        var userInfo: [String: Any] = [
            "aa": aaDict,
            "aa_local_dispatched": true,
        ]
        if forceForegroundBanner {
            userInfo["aa_preview_banner"] = true
        }
        mutable.userInfo = userInfo

        let spec = NotificationIconSpec(
            agent: encryptedDevice ? nil : agentID,
            deviceID: deviceID,
            deviceColor: deviceColor
        )
        let decorated = NotificationContentDecorator.decorate(mutable, spec: spec, style: style)
        let requestID = eventID.map { "aa-local-\(NotificationEventID.sha256Hex($0).prefix(16))" }
            ?? "aa-local-\(lowerEvent)-\(UUID().uuidString)"
        let request = UNNotificationRequest(identifier: requestID, content: decorated, trigger: nil)
        try await UNUserNotificationCenter.current().add(request)
    }

    /// Sends a live test notification using the user's first online device (or default `Claude Code · emerald`)
    /// so users can verify system notification permission and the sidebar-matching Agent + device color icon.
    static func postTestNotification(
        workspace: WorkspaceStore,
        settings: SettingsStore
    ) async throws {
        let center = UNUserNotificationCenter.current()
        let notifSettings = await center.notificationSettings()
        if notifSettings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .badge, .sound])
        }

        let targetDevice = workspace.devices.first(where: { $0.presence == "online" }) ?? workspace.devices.first
        let deviceID = targetDevice?.id ?? "dev_mac_studio"
        let deviceName = targetDevice?.name ?? "Mac Studio"
        let encrypted = settings.shouldRedactLocalNotification(for: deviceID)
        let resolvedColor = DevicePalette.resolve(deviceID: deviceID, customColorID: targetDevice?.color).id
        let sampleSession = workspace.mergedSessions.first(where: { $0.deviceID == deviceID }) ?? workspace.mergedSessions.first
        let agentID = encrypted ? nil : (sampleSession?.agent ?? "claude")
        let agentDisplay = SessionAgentIcon.displayName(for: agentID ?? "claude")

        try await postSessionAlert(
            title: "回复已完成",
            body: "\(agentDisplay) · \(deviceName)",
            deviceID: deviceID,
            sessionID: encrypted ? nil : sampleSession?.sessionID,
            eventType: "activity",
            encryptedDevice: encrypted,
            agentID: agentID,
            deviceColor: resolvedColor,
            soundEnabled: settings.notifySound,
            forceForegroundBanner: true
        )
    }
}
