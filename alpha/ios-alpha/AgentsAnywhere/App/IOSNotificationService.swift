// iOS production Layer 2 `NotificationService` driver encapsulating:
// - `UNUserNotificationCenter` permission queries, authorization requests, dismissal, and badge count;
// - `LocalNotificationDispatcher` local alert delivery with cross-channel `SharedNotificationEventDedup`;
// - `LiveActivityCoordinator` system support checks, sync forwarding, and dismissal;
// - APNs & `JPushAdapter` token delivery through lock-ordered `PushTokenWatcherHub`.

import AAClientCore
import Foundation
import UserNotifications

final class IOSNotificationService: NotificationService, PushTokenPublishing, @unchecked Sendable {
    private let eventDedup: SharedNotificationEventDedup
    private let tokenHub = PushTokenWatcherHub()
    private let lock = NSLock()
    private var liveActivityCoordinator: LiveActivityCoordinator?
    private var liveActivitySyncHandler: (@MainActor @Sendable (LiveActivitySyncState) -> Void)?

    init(eventDedup: SharedNotificationEventDedup) {
        self.eventDedup = eventDedup
    }

    func attachLiveActivity(
        _ coordinator: LiveActivityCoordinator,
        syncHandler: (@MainActor @Sendable (LiveActivitySyncState) -> Void)? = nil
    ) {
        lock.withLock {
            liveActivityCoordinator = coordinator
            liveActivitySyncHandler = syncHandler
        }
    }

    func publishPushToken(_ update: PushTokenUpdate) {
        tokenHub.publish(update)
    }

    func publishAPNsDeviceToken(_ tokenData: Data, environment: String) {
        let hex = PushCoordinator.hexToken(from: tokenData)
        publishPushToken(PushTokenUpdate(provider: .apns, token: hex, environment: environment))
    }

    func publishJPushRegistrationID(_ registrationID: String) {
        publishPushToken(PushTokenUpdate(provider: .jpush, token: registrationID, environment: nil))
    }

    func close() {
        tokenHub.close()
    }

    func permissionState() async -> NotificationPermissionState {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return Self.mapAuthorizationStatus(settings.authorizationStatus)
    }

    func requestPermission() async -> NotificationPermissionState {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
        return await permissionState()
    }

    func deliverLocal(_ event: LocalNotificationEvent) async -> NotificationDeliveryResult {
        let perm = await permissionState()
        switch perm {
        case .unsupported:
            return .unsupported
        case .denied, .notDetermined, .unknown:
            return .denied
        case .authorized, .provisional:
            break
        }

        if !event.skipDedup {
            let legacyKey = event.dedupFallbackKey ?? NotificationEventDedup.makeLegacyKey(
                deviceID: event.deviceID,
                sessionID: event.encryptedDevice ? nil : event.sessionID,
                eventType: event.eventType,
                title: event.title,
                body: event.body
            )
            guard eventDedup.claim(eventID: event.eventID, legacyKey: legacyKey) else {
                return .suppressed(reason: .duplicateEvent)
            }
            let lowerType = event.eventType.lowercased()
            if lowerType == "activity" || lowerType == "error" {
                _ = eventDedup.claimTurnCompletionBridge(
                    deviceID: event.deviceID,
                    sessionID: event.encryptedDevice ? nil : event.sessionID,
                    eventType: lowerType
                )
            }
        }

        do {
            try await LocalNotificationDispatcher.postSessionAlert(
                title: event.title,
                body: event.body,
                deviceID: event.deviceID,
                sessionID: event.encryptedDevice ? nil : event.sessionID,
                eventType: event.eventType,
                encryptedDevice: event.encryptedDevice,
                agentID: event.encryptedDevice ? nil : event.agentID,
                deviceColor: event.deviceColor,
                eventID: event.eventID,
                interactionID: event.encryptedDevice ? nil : event.interactionID,
                interactionRole: event.encryptedDevice ? nil : event.interactionRole,
                blocking: event.encryptedDevice ? nil : event.blocking,
                soundEnabled: event.playSound,
                forceForegroundBanner: event.forceForegroundBanner
            )
            let resolvedID = event.eventID?.trimmingCharacters(in: .whitespacesAndNewlines)
            let id = (resolvedID?.isEmpty == false)
                ? resolvedID!
                : "\(event.deviceID):\(event.sessionID ?? ""):\(event.eventType)"
            return .delivered(eventID: id)
        } catch {
            return .failed(message: error.localizedDescription)
        }
    }

    func dismiss(eventIDs: [String]) async {
        let identifiers: [String] = eventIDs.compactMap { raw in
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            if trimmed.hasPrefix("aa-local-") { return trimmed }
            return "aa-local-\(NotificationEventID.sha256Hex(trimmed).prefix(16))"
        }
        guard !identifiers.isEmpty else { return }
        let center = UNUserNotificationCenter.current()
        center.removeDeliveredNotifications(withIdentifiers: identifiers)
        center.removePendingNotificationRequests(withIdentifiers: identifiers)
    }

    func dismissAll(clearBadge: Bool) async {
        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
        if clearBadge {
            try? await center.setBadgeCount(0)
        }
    }

    func setBadgeCount(_ count: Int) async {
        try? await UNUserNotificationCenter.current().setBadgeCount(max(0, count))
    }

    func syncLiveActivity(_ state: LiveActivitySyncState) async -> LiveActivitySyncResult {
        let (coordinator, handler) = lock.withLock { (liveActivityCoordinator, liveActivitySyncHandler) }
        guard let coordinator else {
            return .unsupported
        }
        let supported = await MainActor.run { coordinator.isSupportedBySystem }
        guard supported else {
            return .unsupported
        }
        if !state.enabled {
            await MainActor.run { coordinator.endAll() }
            return .updated
        }
        if let handler {
            await MainActor.run { handler(state) }
        }
        return .updated
    }

    func dismissLiveActivity(
        keepForegroundNotification: Bool,
        hasActiveTerminal: Bool
    ) async -> LiveActivitySyncResult {
        _ = (keepForegroundNotification, hasActiveTerminal)
        let coordinator = lock.withLock { liveActivityCoordinator }
        guard let coordinator else {
            return .unsupported
        }
        await MainActor.run { coordinator.endAll() }
        return .updated
    }

    @discardableResult
    func watchPushToken(
        scope: Scope,
        onChange: @escaping @Sendable (PushTokenUpdate) -> Void
    ) -> Disposable {
        tokenHub.watch(scope: scope, onChange: onChange)
    }

    static func mapAuthorizationStatus(_ status: UNAuthorizationStatus) -> NotificationPermissionState {
        switch status {
        case .authorized, .ephemeral:
            return .authorized
        case .provisional:
            return .provisional
        case .denied:
            return .denied
        case .notDetermined:
            return .notDetermined
        @unknown default:
            return .unknown
        }
    }
}
