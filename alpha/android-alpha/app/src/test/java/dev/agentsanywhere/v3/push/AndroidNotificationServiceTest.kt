package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.LocalNotificationEvent
import dev.agentsanywhere.v3.core.services.NotificationDeliveryResult
import dev.agentsanywhere.v3.core.services.NotificationPermissionState
import dev.agentsanywhere.v3.core.services.NotificationSuppressionReason
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Unit tests for the Android OS platform driver [AndroidNotificationService]. */
class AndroidNotificationServiceTest {

    @Test
    fun androidNotificationServiceRollsBackDedupClaimOnDeliveryFailureAndHonorsPermissionRequester() = runTest {
        val fakeClock = FakeClockService(initialNowMs = 1_700_000_000_000L)
        val dedup = NotificationEventDedup(clockService = fakeClock)
        var shouldThrow = true
        var postedCount = 0
        var requesterInvoked = 0

        val driverWithoutRequester = AndroidNotificationService(
            context = null,
            liveUpdates = null,
            dedup = dedup,
            permissionStateOverride = { NotificationPermissionState.DENIED },
            localPosterOverride = { _, _ -> },
        )
        assertEquals(
            NotificationPermissionState.DENIED,
            driverWithoutRequester.requestPermission(),
        )

        val driver = AndroidNotificationService(
            context = null,
            liveUpdates = null,
            dedup = dedup,
            permissionRequester = {
                requesterInvoked += 1
                NotificationPermissionState.AUTHORIZED
            },
            permissionStateOverride = { NotificationPermissionState.AUTHORIZED },
            localPosterOverride = { _, _ ->
                if (shouldThrow) throw IllegalStateException("NotificationManager post failed")
                postedCount += 1
            },
        )
        assertEquals(NotificationPermissionState.AUTHORIZED, driver.requestPermission())
        assertEquals(1, requesterInvoked)

        val event = LocalNotificationEvent(
            eventId = "evt-android-retry-1",
            deviceId = "dev-1",
            deviceName = "Mac",
            sessionId = "sess-1",
            eventType = "activity",
            title = "回复已完成",
            body = "Done",
        )

        val first = driver.deliverLocal(event)
        assertTrue(first is NotificationDeliveryResult.Failed)
        assertEquals(0, postedCount)

        shouldThrow = false
        val second = driver.deliverLocal(event)
        assertEquals(NotificationDeliveryResult.Delivered("evt-android-retry-1"), second)
        assertEquals(1, postedCount)

        val third = driver.deliverLocal(event)
        assertEquals(
            NotificationDeliveryResult.Suppressed(NotificationSuppressionReason.DUPLICATE_EVENT),
            third,
        )
        assertEquals(1, postedCount)
    }
}
