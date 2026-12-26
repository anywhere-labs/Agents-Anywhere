package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.push.LiveUpdateMultiState
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class NotificationServiceTest {

    @Test
    fun permissionStateAndDeliveryResultsAreExplicitAndNeverMaskUnsupportedOrDenied() = runBlocking {
        assertTrue(NotificationPermissionState.AUTHORIZED.canDeliverAlerts)
        assertTrue(NotificationPermissionState.PROVISIONAL.canDeliverAlerts)
        assertFalse(NotificationPermissionState.DENIED.canDeliverAlerts)
        assertFalse(NotificationPermissionState.NOT_DETERMINED.canDeliverAlerts)
        assertFalse(NotificationPermissionState.UNSUPPORTED.canDeliverAlerts)
        assertFalse(NotificationPermissionState.UNKNOWN.canDeliverAlerts)

        val clock = FakeClockService()
        val service = FakeNotificationService(
            initialPermission = NotificationPermissionState.UNSUPPORTED,
            requestPermissionResult = NotificationPermissionState.DENIED,
            liveActivityResult = LiveActivitySyncResult.Unsupported,
            clock = clock,
        )

        val sampleEvent = LocalNotificationEvent(
            eventId = "evt-1",
            deviceId = "dev-1",
            sessionId = "sess-1",
            eventType = "approval",
            title = "等待审批",
            body = "Allow command?",
        )

        assertEquals(NotificationPermissionState.UNSUPPORTED, service.permissionState())
        assertEquals(NotificationDeliveryResult.Unsupported, service.deliverLocal(sampleEvent))
        assertEquals(LiveActivitySyncResult.Unsupported, service.syncLiveActivity(LiveActivitySyncState(enabled = true)))
        assertEquals(0, service.deliveredEvents.size)

        assertEquals(NotificationPermissionState.DENIED, service.requestPermission())
        assertEquals(1, service.requestPermissionCalls)
        assertEquals(NotificationDeliveryResult.Denied, service.deliverLocal(sampleEvent))

        service.currentPermission = NotificationPermissionState.AUTHORIZED
        service.deliveryFailureMessage = "notification channel blocked"
        assertEquals(
            NotificationDeliveryResult.Failed("notification channel blocked"),
            service.deliverLocal(sampleEvent),
        )
        service.deliveryFailureMessage = null

        // First delivery succeeds; duplicate eventId is explicitly suppressed.
        val first = service.deliverLocal(sampleEvent)
        assertEquals(NotificationDeliveryResult.Delivered("evt-1"), first)
        val dup = service.deliverLocal(sampleEvent)
        assertEquals(
            NotificationDeliveryResult.Suppressed(NotificationSuppressionReason.DUPLICATE_EVENT),
            dup,
        )
        assertEquals(1, service.deliveredEvents.size)

        // Manual test notification with skipDedup = true bypasses dedup cleanly.
        val forced = service.deliverLocal(sampleEvent.copy(skipDedup = true))
        assertIs<NotificationDeliveryResult.Delivered>(forced)
        assertEquals(2, service.deliveredEvents.size)

        // Dismiss, dismissAll, badge, and LiveActivity sync/dismiss.
        service.dismiss(listOf("evt-1"))
        assertEquals(listOf("evt-1"), service.dismissedEventIds)
        service.setBadgeCount(4)
        service.dismissAll(clearBadge = true)
        assertEquals(1, service.dismissAllCalls)
        assertEquals(listOf(4, 0), service.badgeCounts)

        service.liveActivityResult = LiveActivitySyncResult.Updated
        val entry = LiveUpdateSessionEntry(
            deviceId = "dev-1",
            deviceName = "Mac",
            sessionId = "sess-1",
            title = "Build",
            phase = LiveUpdatePhase.RUNNING,
            updatedAtEpoch = 100.0,
        )
        val syncState = LiveActivitySyncState.fromMultiState(
            LiveUpdateMultiState(
                visibleSessions = listOf(entry),
                trackedSessions = listOf(entry),
                totalActiveCount = 1,
                overflowCount = 0,
            ),
        )
        assertEquals(LiveActivitySyncResult.Updated, service.syncLiveActivity(syncState))
        assertEquals(LiveActivitySyncResult.Updated, service.dismissLiveActivity())
        assertEquals(1, service.dismissLiveActivityCalls)
    }

    @Test
    fun watchPushTokenReplaysDeduplicatesRedactsToStringAndDetachesOnScopeDispose() = runBlocking {
        val rawSecretToken = "jpush_super_secret_token_987654321"
        val update = PushTokenUpdate(
            provider = PushTokenProviderKind.JPUSH,
            token = rawSecretToken,
            environment = "production",
        )
        assertFalse(update.toString().contains(rawSecretToken), "PushTokenUpdate.toString() must redact raw token")

        val service = FakeNotificationService()
        val root = Scope.root("notif-token-test")
        val child = root.fork("child-token-watcher")
        val seen = mutableListOf<PushTokenUpdate>()

        // Pre-existing token is replayed on subscribe.
        service.emitPushToken(update)
        val detach = service.watchPushToken(child) { seen.add(it) }
        assertEquals(1, service.activePushTokenWatcherCount)
        assertEquals(listOf(update), seen)

        // Identical duplicate token is deduplicated.
        service.emitPushToken(update)
        assertEquals(1, seen.size)

        // Rotated token is delivered.
        val rotated = update.copy(token = "jpush_rotated_token_abc")
        service.emitPushToken(rotated)
        assertEquals(listOf(update, rotated), seen)

        // Disposing child scope automatically detaches watcher and blocks late callbacks.
        child.dispose()
        assertEquals(0, service.activePushTokenWatcherCount)
        service.emitPushToken(update.copy(token = "jpush_after_dispose"))
        assertEquals(2, seen.size)

        // Late subscribe on disposed scope returns no-op and never registers.
        service.watchPushToken(child) { seen.add(it) }
        assertEquals(0, service.activePushTokenWatcherCount)
        assertEquals(2, seen.size)

        // Manual detach also cleans up cleanly.
        val detach2 = service.watchPushToken(root) { seen.add(it) }
        assertEquals(1, service.activePushTokenWatcherCount)
        detach2()
        assertEquals(0, service.activePushTokenWatcherCount)
        detach()
        root.dispose()
    }

    @Test
    fun mountPeripheralServicesRegistersNotificationServiceOnScope() {
        val scope = Scope.root("peripheral-notif-test")
        try {
            val fake = FakeNotificationService()
            val mounted = mountPeripheralServices(
                scope = scope,
                http = MockHttpService(),
                secretStore = InMemorySecretStoreService(),
                clock = FakeClockService(),
                notification = fake,
            )
            assertSame(fake, mounted.notification)
            assertSame(fake, scope.require(PeripheralKeys.notification))
        } finally {
            scope.disposeAsync()
        }
    }

    @Test
    fun deliveryFailureReleasesDedupClaimForRetryWithoutClobberingCommittedClaims() = runBlocking {
        val clock = FakeClockService(initialNowMs = 10_000L)
        val service = FakeNotificationService(
            initialPermission = NotificationPermissionState.AUTHORIZED,
            deliveryFailureMessage = "transient system failure",
            clock = clock,
        )
        val event = LocalNotificationEvent(
            eventId = "evt-retry-1",
            deviceId = "dev-1",
            sessionId = "sess-1",
            eventType = "activity",
            title = "回复已完成",
            body = "Build succeeded",
        )

        // 1. First attempt fails -> releases claim instead of poisoning dedup cache.
        assertEquals(
            NotificationDeliveryResult.Failed("transient system failure"),
            service.deliverLocal(event),
        )
        assertEquals(0, service.deliveredEvents.size)

        // 2. Retry with same eventId succeeds once transient failure clears.
        service.deliveryFailureMessage = null
        assertEquals(NotificationDeliveryResult.Delivered("evt-retry-1"), service.deliverLocal(event))
        assertEquals(1, service.deliveredEvents.size)

        // 3. Third call with same eventId is now properly deduplicated.
        assertEquals(
            NotificationDeliveryResult.Suppressed(NotificationSuppressionReason.DUPLICATE_EVENT),
            service.deliverLocal(event),
        )

        // 4. Token-guarded release never deletes an entry overwritten by a newer claim.
        val dedup = NotificationEventDedup(clockService = clock)
        val tok1 = dedup.claimWithToken(eventId = "evt-tok", nowMs = 1_000L)
        assertNotNull(tok1)
        assertNull(dedup.claimWithToken(eventId = "evt-tok", nowMs = 1_500L))
        // After TTL expires, a new claim writes timestamp 1_000_000L; releasing stale tok1 must NOT delete it!
        val tok2 = dedup.claimWithToken(eventId = "evt-tok", nowMs = 1_000_000L)
        assertNotNull(tok2)
        dedup.release(tok1)
        assertTrue(dedup.hasSeenEventId("evt-tok", nowMs = 1_000_500L))
        dedup.release(tok2)
        assertFalse(dedup.hasSeenEventId("evt-tok", nowMs = 1_000_500L))
    }

    @Test
    fun pushTokenWatcherHubEliminatesDisposalVsCallbackToctouRaceUnderConcurrency() = runBlocking {
        // Hammer publish() vs scope.dispose() across real threads: ZERO callbacks may execute
        // after scope.dispose() returns, and re-entrant disposal from inside callback must not deadlock.
        val rounds = 200
        for (round in 0 until rounds) {
            val hub = PushTokenWatcherHub()
            val scope = Scope.root("hub-race-$round", dispatcher = Dispatchers.Default)
            val disposedReturned = AtomicBoolean(false)
            val postDisposeCallbacks = AtomicInteger(0)
            val startGate = CountDownLatch(1)
            val ready = CountDownLatch(2)

            hub.watch(scope) { _ ->
                if (disposedReturned.get()) {
                    postDisposeCallbacks.incrementAndGet()
                }
            }

            val publisher = Thread {
                ready.countDown()
                startGate.await()
                for (i in 0 until 25) {
                    hub.publish(PushTokenUpdate(PushTokenProviderKind.JPUSH, "tok-$round-$i"))
                }
            }
            val disposer = Thread {
                ready.countDown()
                startGate.await()
                if (round % 2 == 1) Thread.yield()
                runBlocking { scope.dispose() }
                disposedReturned.set(true)
            }

            publisher.start()
            disposer.start()
            ready.await()
            startGate.countDown()
            publisher.join()
            disposer.join()

            assertEquals(
                0,
                postDisposeCallbacks.get(),
                "Round $round: callback ran after scope.dispose() returned",
            )
            assertEquals(0, hub.activeWatcherCount)
        }

        // Re-entrant disposal from inside callback must complete without deadlocking.
        val reentrantHub = PushTokenWatcherHub()
        val reentrantScope = Scope.root("hub-reentrant", dispatcher = Dispatchers.Default)
        val callbackRan = AtomicInteger(0)
        reentrantHub.watch(reentrantScope) {
            callbackRan.incrementAndGet()
            reentrantScope.disposeAsync()
        }
        reentrantHub.publish(PushTokenUpdate(PushTokenProviderKind.JPUSH, "tok-reentrant-1"))
        withTimeout(5_000L) {
            reentrantScope.dispose()
        }
        reentrantHub.publish(PushTokenUpdate(PushTokenProviderKind.JPUSH, "tok-reentrant-2"))
        assertEquals(1, callbackRan.get())
        assertEquals(0, reentrantHub.activeWatcherCount)
    }
}
