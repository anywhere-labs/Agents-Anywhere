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

    @Test("LiveActivitySyncBinding works polymorphically on FakeNotificationService without driver downcasts")
    func liveActivitySyncBindingWorksOnFakeService() async throws {
        let service: any NotificationService = FakeNotificationService(liveActivityResult: .updated)
        let binder = try #require(service as? any LiveActivitySyncBinding)
        let invoked = LockedCount()
        binder.bindLiveActivitySyncHandler { state in
            invoked.increment(by: state.activeSessionCount)
        }

        // Enabled + updated invokes bound handler.
        #expect(await service.syncLiveActivity(LiveActivitySyncState(enabled: true, activeSessionCount: 3)) == .updated)
        #expect(invoked.value == 3)

        // Disabled skips handler.
        #expect(await service.syncLiveActivity(LiveActivitySyncState(enabled: false, activeSessionCount: 2)) == .updated)
        #expect(invoked.value == 3)

        // Unsupported skips handler.
        (service as? FakeNotificationService)?.liveActivityResult = .unsupported
        #expect(await service.syncLiveActivity(LiveActivitySyncState(enabled: true, activeSessionCount: 4)) == .unsupported)
        #expect(invoked.value == 3)
    }

    @Test("Delivery failure rolls back dedup claim on FakeNotificationService and NotificationDeliveryPipeline so retry succeeds")
    func deliveryFailureRollbackAndRetrySemantics() async throws {
        let clock = FakeClockService(initialNowMs: 100_000)
        let event = LocalNotificationEvent(
            eventID: "evt-ios-retry-1",
            deviceID: "dev-1",
            sessionID: "sess-1",
            eventType: "activity",
            title: "回复已完成",
            body: "Build passed"
        )

        // 1. FakeNotificationService: Failed -> retry Delivered -> third Suppressed(duplicateEvent).
        let fake = FakeNotificationService(
            initialPermission: .authorized,
            deliveryFailureMessage: "simulated UNUserNotificationCenter failure",
            clock: clock
        )
        #expect(await fake.deliverLocal(event) == .failed(message: "simulated UNUserNotificationCenter failure"))
        #expect(fake.deliveredEvents.isEmpty)

        fake.deliveryFailureMessage = nil
        #expect(await fake.deliverLocal(event) == .delivered(eventID: "evt-ios-retry-1"))
        #expect(fake.deliveredEvents.count == 1)
        #expect(await fake.deliverLocal(event) == .suppressed(reason: .duplicateEvent))

        // 2. Shared NotificationDeliveryPipeline (exact production path executed by IOSNotificationService):
        let dedup = SharedNotificationEventDedup(clock: clock)
        let attempt = LockedCount()
        struct SimulatedPostError: LocalizedError {
            var errorDescription: String? { "postSessionAlert failed" }
        }
        let first = await NotificationDeliveryPipeline.deliverLocal(
            event,
            permissionState: { .authorized },
            dedup: dedup
        ) { _ in
            attempt.increment()
            throw SimulatedPostError()
        }
        #expect(first == .failed(message: "postSessionAlert failed"))
        #expect(!dedup.hasSeen(eventID: "evt-ios-retry-1"))

        let second = await NotificationDeliveryPipeline.deliverLocal(
            event,
            permissionState: { .authorized },
            dedup: dedup
        ) { _ in
            attempt.increment()
        }
        #expect(second == .delivered(eventID: "evt-ios-retry-1"))
        #expect(attempt.value == 2)

        let third = await NotificationDeliveryPipeline.deliverLocal(
            event,
            permissionState: { .authorized },
            dedup: dedup
        ) { _ in
            attempt.increment()
        }
        #expect(third == .suppressed(reason: .duplicateEvent))
        #expect(attempt.value == 2)

        // 3. Token-guarded release never deletes an entry overwritten by a newer claim.
        let tok1 = try #require(dedup.claimWithToken(eventID: "evt-guard", now: Date(timeIntervalSince1970: 100)))
        #expect(dedup.claimWithToken(eventID: "evt-guard", now: Date(timeIntervalSince1970: 101)) == nil)
        let tok2 = try #require(dedup.claimWithToken(eventID: "evt-guard", now: Date(timeIntervalSince1970: 2_000)))
        dedup.release(tok1)
        #expect(dedup.hasSeen(eventID: "evt-guard", now: Date(timeIntervalSince1970: 2_010)))
        dedup.release(tok2)
        #expect(!dedup.hasSeen(eventID: "evt-guard", now: Date(timeIntervalSince1970: 2_010)))
    }

    @Test("PushTokenWatcherHub eliminates disposal-vs-callback TOCTOU race under concurrent publish and dispose")
    func pushTokenWatcherHubDisposalVsCallbackConcurrency() async {
        let rounds = 200
        for round in 0..<rounds {
            let hub = PushTokenWatcherHub()
            let scope = Scope.root("ios-hub-race-\(round)")
            let state = RaceState()

            _ = hub.watch(scope: scope) { _ in
                state.recordCallback()
            }

            let pubTask = Task.detached {
                for i in 0..<25 {
                    hub.publish(PushTokenUpdate(provider: .apns, token: "tok-\(round)-\(i)", environment: "sandbox"))
                }
            }

            if round % 2 == 1 {
                await Task.yield()
            }
            await scope.dispose()
            state.markDisposeReturned()
            await pubTask.value

            #expect(state.postDisposeCallbacks == 0, "Round \(round): callback ran after scope.dispose() returned")
            #expect(hub.activeWatcherCount == 0)
        }

        // Re-entrant disposeAsync from inside callback must never deadlock.
        let reentrantHub = PushTokenWatcherHub()
        let reentrantScope = Scope.root("ios-hub-reentrant")
        let calls = LockedCount()
        _ = reentrantHub.watch(scope: reentrantScope) { _ in
            calls.increment()
            reentrantScope.disposeAsync()
        }
        reentrantHub.publish(PushTokenUpdate(provider: .apns, token: "tok-reentrant-1", environment: "sandbox"))
        await reentrantScope.dispose()
        reentrantHub.publish(PushTokenUpdate(provider: .apns, token: "tok-reentrant-2", environment: "sandbox"))
        #expect(calls.value == 1)
        #expect(reentrantHub.activeWatcherCount == 0)
    }
}

private final class LockedCount: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Int = 0
    var value: Int { lock.withLock { _value } }
    func increment(by delta: Int = 1) { lock.withLock { _value += delta } }
}

private final class RaceState: @unchecked Sendable {
    private let lock = NSLock()
    private var disposedReturned = false
    private var _postDisposeCallbacks = 0
    var postDisposeCallbacks: Int { lock.withLock { _postDisposeCallbacks } }
    func markDisposeReturned() { lock.withLock { disposedReturned = true } }
    func recordCallback() {
        lock.withLock {
            if disposedReturned { _postDisposeCallbacks += 1 }
        }
    }
}

private final class TokenCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [PushTokenUpdate] = []
    func append(_ item: PushTokenUpdate) { lock.withLock { items.append(item) } }
    func snapshot() -> [PushTokenUpdate] { lock.withLock { items } }
}
