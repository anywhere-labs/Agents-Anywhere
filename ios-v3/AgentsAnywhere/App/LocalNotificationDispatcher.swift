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
        soundEnabled: Bool = true,
        forceForegroundBanner: Bool = false,
        style: NotificationDecorationStyle = .automatic
    ) async throws {
        let mutable = UNMutableNotificationContent()
        mutable.title = encryptedDevice ? "Agents Anywhere" : title
        mutable.body = encryptedDevice ? "加密设备有新动态，请打开应用查看。" : body
        if soundEnabled {
            mutable.sound = .default
        }
        let threadID = (!encryptedDevice && sessionID != nil)
            ? "session:\(sessionID!)"
            : "device:\(deviceID)"
        mutable.threadIdentifier = threadID

        var aaDict: [String: Any] = [
            "v": 1,
            "event_type": eventType,
            "device_id": deviceID,
            "encrypted": encryptedDevice,
        ]
        if !encryptedDevice, let sessionID {
            aaDict["session_id"] = sessionID
        }
        if !encryptedDevice, let agentID {
            aaDict["agent_id"] = agentID
        }
        if let deviceColor {
            aaDict["device_color"] = deviceColor
        }
        var userInfo: [String: Any] = ["aa": aaDict]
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
        let requestID = "aa-local-\(eventType)-\(UUID().uuidString)"
        let request = UNNotificationRequest(identifier: requestID, content: decorated, trigger: nil)
        try await UNUserNotificationCenter.current().add(request)
    }

    /// Sends a live test notification using the user's first online device (or default `Claude Code · emerald`)
    /// so users can verify system notification permission and the sidebar-matching Agent + device color icon.
    static func postTestNotification(from model: AppModel) async throws {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        if settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .badge, .sound])
        }

        let targetDevice = model.devices.first(where: { $0.presence == "online" }) ?? model.devices.first
        let deviceID = targetDevice?.id ?? "dev_mac_studio"
        let deviceName = targetDevice?.name ?? "Mac Studio"
        let encrypted = targetDevice?.modeHint == "encrypted"
        let resolvedColor = DevicePalette.resolve(deviceID: deviceID, customColorID: targetDevice?.color).id
        let sampleSession = model.mergedSessions.first(where: { $0.deviceID == deviceID }) ?? model.mergedSessions.first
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
            soundEnabled: model.notifySound,
            forceForegroundBanner: true
        )
    }
}
