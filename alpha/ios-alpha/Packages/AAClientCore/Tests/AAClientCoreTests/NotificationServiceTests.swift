import Foundation
import Testing
@testable import AAClientCore

@Suite("Layer 2 NotificationService & AppRuntimeLifecycleReporting")
struct NotificationServiceTests {

    @Test("Permission states and delivery results stay explicit and preserve eventID deduplication")
    func explicitCapabilityAndDedupSemantics() async {
        #expect(NotificationPermissionState.authorized.canDeliverAlerts)
        #expect(NotificationPermissionState.provisional.canDeliverAlerts)
        #expect(!NotificationPermissionState.denied.canDeliverAlerts)
        #expect(!NotificationPermissionState.notDetermined.canDeliverAlerts)
        #expect(!NotificationPermissionState.unsupported.canDeliverAlerts)
        #expect(!NotificationPermissionState.unknown.canDeliverAlerts)

        let service = FakeNotificationService(
            initialPermission: .unsupported,
            requestPermissionResult: .denied,
            liveActivityResult: .unsupported,
            clock: FakeClockService()
        )
        let event = LocalNotificationEvent(
            eventID: "evt-1",
            deviceID: "dev-1",
            sessionID: "sess-1",
            eventType: "approval",
            title: "等待审批",
            body: "Allow command?"
        )

        #expect(await service.permissionState() == .unsupported)
        #expect(await service.deliverLocal(event) == .unsupported)
        #expect(await service.syncLiveActivity(LiveActivitySyncState(enabled: true)) == .unsupported)
        #expect(service.deliveredEvents.isEmpty)

        #expect(await service.requestPermission() == .denied)
        #expect(service.requestPermissionCalls == 1)
        #expect(await service.deliverLocal(event) == .denied)

        service.currentPermission = .authorized
        service.deliveryFailureMessage = "notification center error"
        #expect(await service.deliverLocal(event) == .failed(message: "notification center error"))
        service.deliveryFailureMessage = nil

        // First delivery succeeds; duplicate eventID returns `.suppressed(.duplicateEvent)`.
        #expect(await service.deliverLocal(event) == .delivered(eventID: "evt-1"))
        #expect(await service.deliverLocal(event) == .suppressed(reason: .duplicateEvent))
        #expect(service.deliveredEvents.count == 1)

        // Manual test alert with `skipDedup = true` bypasses dedup cleanly.
        let testEvent = LocalNotificationEvent(
            eventID: "evt-1",
            deviceID: "dev-1",
            sessionID: "sess-1",
            eventType: "approval",
            title: "等待审批",
            body: "Allow command?",
            skipDedup: true
        )
        #expect(await service.deliverLocal(testEvent) == .delivered(eventID: "evt-1"))
        #expect(service.deliveredEvents.count == 2)

        await service.dismiss(eventIDs: ["evt-1"])
        #expect(service.dismissedEventIDs == ["evt-1"])
        await service.setBadgeCount(3)
        await service.dismissAll(clearBadge: true)
        #expect(service.dismissAllCalls == 1)
        #expect(service.badgeCounts == [3, 0])

        service.liveActivityResult = .updated
        #expect(await service.syncLiveActivity(LiveActivitySyncState(enabled: true, activeSessionCount: 1)) == .updated)
        #expect(await service.dismissLiveActivity() == .updated)
        #expect(service.dismissLiveActivityCalls == 1)
    }

    @Test("watchPushToken replays, deduplicates, redacts token in description, and detaches on scope dispose")
    func watchPushTokenLifecycleAndRedaction() async throws {
        let rawToken = "apns_secret_hex_token_987654321"
        let update = PushTokenUpdate(provider: .apns, token: rawToken, environment: "production")
        #expect(!update.description.contains(rawToken))

        let service = FakeNotificationService()
        let root = Scope.root("ios-notif-token-test")
        let child = try root.fork("child-token-watcher")
        let seen = TokenCollector()

        service.emitPushToken(update)
        let detach = service.watchPushToken(scope: child) { seen.append($0) }
        #expect(service.activePushTokenWatcherCount == 1)
        #expect(seen.snapshot() == [update])

        // Duplicate identical token is ignored.
        service.emitPushToken(update)
        #expect(seen.snapshot().count == 1)

        // Rotated token is delivered.
        let rotated = PushTokenUpdate(provider: .apns, token: "apns_rotated_hex_abc", environment: "production")
        service.emitPushToken(rotated)
        #expect(seen.snapshot() == [update, rotated])

        // Disposing child detaches immediately and blocks late updates.
        await child.dispose()
        #expect(service.activePushTokenWatcherCount == 0)
        service.emitPushToken(PushTokenUpdate(provider: .apns, token: "apns_late_after_dispose", environment: "production"))
        #expect(seen.snapshot().count == 2)

        // Subscribing on an already-disposed scope never registers.
        _ = service.watchPushToken(scope: child) { seen.append($0) }
        #expect(service.activePushTokenWatcherCount == 0)
        #expect(seen.snapshot().count == 2)

        // Manual detach cleans up too.
        let detach2 = service.watchPushToken(scope: root) { seen.append($0) }
        #expect(service.activePushTokenWatcherCount == 1)
        detach2()
        #expect(service.activePushTokenWatcherCount == 0)
        detach()
        await root.dispose()
    }

    @Test("mountPeripheralServices registers PeripheralKeys.notification and FakeAppRuntimeService conforms to AppRuntimeLifecycleReporting")
    func mountPeripheralNotificationAndLifecycleReportingProtocol() async throws {
        let scope = Scope.root("ios-peripheral-notif-test")
        let fakeNotif = FakeNotificationService()
        let runtime: any AppRuntimeService = FakeAppRuntimeService(initialLifecycle: .unknown)
        let mounted = try mountPeripheralServices(
            scope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: FakeClockService(),
            appRuntime: runtime,
            notification: fakeNotif
        )
        #expect(mounted.notification as AnyObject === fakeNotif)
        #expect((try scope.require(PeripheralKeys.notification)) as AnyObject === fakeNotif)

        // Protocol-based lifecycle reporting without downcasting to concrete driver.
        let reporter = try #require(runtime as? any AppRuntimeLifecycleReporting)
        reporter.reportLifecycleState(.foreground)
        #expect(runtime.snapshot.lifecycle == .foreground)
        reporter.reportLifecycleState(.background)
        #expect(runtime.snapshot.lifecycle == .background)

        await scope.dispose()
    }
}

private final class TokenCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [PushTokenUpdate] = []
    func append(_ item: PushTokenUpdate) { lock.withLock { items.append(item) } }
    func snapshot() -> [PushTokenUpdate] { lock.withLock { items } }
}
