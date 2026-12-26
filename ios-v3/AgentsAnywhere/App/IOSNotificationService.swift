// iOS production Layer 2 `NotificationService` driver encapsulating:
// - `UNUserNotificationCenter` permission queries, authorization requests, dismissal, and badge count;
// - `LocalNotificationDispatcher` local alert delivery with cross-channel `SharedNotificationEventDedup`;
// - `LiveActivityCoordinator` system support checks, sync forwarding, and dismissal;
// - APNs & `JPushAdapter` token delivery through lock-ordered `PushTokenWatcherHub`.

import AAClientCore
import Foundation
import UserNotifications

final class IOSNotificationService: NotificationService, PushTokenPublishing, LiveActivitySyncBinding, @unchecked Sendable {
    typealias AlertPoster = @Sendable (LocalNotificationEvent) async throws -> Void
    typealias PermissionProvider = @Sendable () async -> NotificationPermissionState

    private let eventDedup: SharedNotificationEventDedup
    private let permissionProvider: PermissionProvider?
    private let alertPoster: AlertPoster?
    private let tokenHub = PushTokenWatcherHub()
    private let lock = NSLock()
    private var liveActivityCoordinator: LiveActivityCoordinator?
    private var liveActivitySyncHandler: (@MainActor @Sendable (LiveActivitySyncState) -> Void)?

    init(
        eventDedup: SharedNotificationEventDedup,
        liveActivityCoordinator: LiveActivityCoordinator? = nil,
        permissionProvider: PermissionProvider? = nil,
        alertPoster: AlertPoster? = nil
    ) {
        self.eventDedup = eventDedup
        self.liveActivityCoordinator = liveActivityCoordinator
        self.permissionProvider = permissionProvider
        self.alertPoster = alertPoster
    }

    func attachLiveActivityCoordinator(_ coordinator: LiveActivityCoordinator?) {
        lock.withLock {
            liveActivityCoordinator = coordinator
        }
    }

    func bindLiveActivitySyncHandler(
        _ handler: (@MainActor @Sendable (LiveActivitySyncState) -> Void)?
    ) {
        lock.withLock {
            liveActivitySyncHandler = handler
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
        lock.withLock {
            liveActivitySyncHandler = nil
            liveActivityCoordinator = nil
        }
        tokenHub.close()
    }

    func permissionState() async -> NotificationPermissionState {
        if let permissionProvider {
            return await permissionProvider()
        }
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        return Self.mapAuthorizationStatus(settings.authorizationStatus)
    }

    func requestPermission() async -> NotificationPermissionState {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
        return await permissionState()
    }

    func deliverLocal(_ event: LocalNotificationEvent) async -> NotificationDeliveryResult {
        await NotificationDeliveryPipeline.deliverLocal(
            event,
            permissionState: { await self.permissionState() },
            dedup: eventDedup
        ) { target in
            if let alertPoster = self.alertPoster {
                try await alertPoster(target)
            } else {
                try await LocalNotificationDispatcher.postSessionAlert(
                    title: target.title,
                    body: target.body,
                    deviceID: target.deviceID,
                    sessionID: target.encryptedDevice ? nil : target.sessionID,
                    eventType: target.eventType,
                    encryptedDevice: target.encryptedDevice,
                    agentID: target.encryptedDevice ? nil : target.agentID,
                    deviceColor: target.deviceColor,
                    eventID: target.eventID,
                    interactionID: target.encryptedDevice ? nil : target.interactionID,
                    interactionRole: target.encryptedDevice ? nil : target.interactionRole,
                    blocking: target.encryptedDevice ? nil : target.blocking,
                    soundEnabled: target.playSound,
                    forceForegroundBanner: target.forceForegroundBanner
                )
            }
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
        let (handler, coordinator) = lock.withLock { (liveActivitySyncHandler, liveActivityCoordinator) }
        guard let coordinator else {
            return .unsupported
        }
        if !state.enabled {
            await MainActor.run { coordinator.endAll() }
            return .updated
        }
        let supported = await MainActor.run { coordinator.isSupportedBySystem }
        guard supported, let handler else {
            return .unsupported
        }
        await MainActor.run { handler(state) }
        return .updated
    }

    /// Ends all active iOS ActivityKit Live Activities.
    ///
    /// Note: `keepForegroundNotification` and `hasActiveTerminal` are Android Foreground Service
    /// parameters that do not apply to iOS ActivityKit; iOS ignores them and directly calls
    /// `coordinator.endAll()`.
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
