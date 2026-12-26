package dev.agentsanywhere.v3.push

import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.push.NotificationEventDedup
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushAvailability
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.ui.resolveNotificationsRootBadge
import dev.agentsanywhere.v3.ui.resolveNotificationsStatusSubtitle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * App-layer unit tests for #1263:
 * - Multi-task grouped Live Update planning, deterministic per-task child IDs, deep-link routing & non-terminal finish
 * - JPush incoming filtering, cross-channel event_id deduplication, silent questions & foreground/background routing
 * - Independent channel & LAN-mode / SERVER_DISABLED settings copy
 */
class NotificationsAndLiveUpdateApp1263Test {

    @Test
    fun groupedMultiTaskPlanRoutesEachChildToExactConversationAndOnlyCancelsFinishedChild() {
        val pinnedA = LiveUpdateSessionEntry(
            deviceId = "dev-mac",
            deviceName = "Mac Studio",
            sessionId = "claude:a",
            title = "Build Pipeline",
            phase = LiveUpdatePhase.RUNNING,
            todoDone = 3,
            todoTotal = 6,
            updatedAtEpoch = 100.0,
            encrypted = false,
        )
        val approvalB = LiveUpdateSessionEntry(
            deviceId = "dev-linux",
            deviceName = "Linux Box",
            sessionId = "codex:b",
            title = "Run Migration",
            phase = LiveUpdatePhase.WAITING_APPROVAL,
            updatedAtEpoch = 120.0,
            encrypted = false,
        )
        val encryptedC = LiveUpdateSessionEntry(
            deviceId = "dev-e2ee",
            deviceName = "Secure Mac",
            sessionId = "secret-session",
            title = "Top Secret",
            phase = LiveUpdatePhase.WAITING_QUESTION,
            updatedAtEpoch = 115.0,
            encrypted = true,
        )
        val runningD = LiveUpdateSessionEntry(
            deviceId = "dev-mac",
            deviceName = "Mac Studio",
            sessionId = "codex:d",
            title = "Background Tests",
            phase = LiveUpdatePhase.RUNNING,
            updatedAtEpoch = 110.0,
            encrypted = false,
        )

        val multi4 = LiveUpdatePlanner.orderSessions(
            sessions = listOf(pinnedA, approvalB, encryptedC, runningD),
            pinnedDeviceId = "dev-mac",
            pinnedSessionId = "claude:a",
        )
        val plan4 = LiveUpdateNotificationPlanner.buildPlan(multi4)

        assertEquals(LiveUpdateRenderMode.GROUPED, plan4.mode)
        assertEquals("aa_live_tasks", plan4.groupKey)
        assertEquals(3, plan4.children.size)
        assertEquals("另有 1 个对话运行中", plan4.overflowLine)
        assertTrue(plan4.summaryLines.contains("另有 1 个对话运行中"))

        // Slot 0 stays pinned A with 3/6 progress intact; summary tap target spotlights approvalB via alertFocus!
        assertEquals("dev-mac", plan4.children[0].deepLinkDeviceId)
        assertEquals("claude:a", plan4.children[0].deepLinkSessionId)
        assertEquals(3, plan4.children[0].entry.todoDone)
        assertEquals(6, plan4.children[0].entry.todoTotal)

        assertEquals("dev-linux", plan4.children[1].deepLinkDeviceId)
        assertEquals("codex:b", plan4.children[1].deepLinkSessionId)
        assertTrue("Alert focus child B should be promoted spotlight", plan4.children[1].isPromotedSpotlight)
        assertEquals("dev-linux", plan4.summaryTapDeviceId)
        assertEquals("codex:b", plan4.summaryTapSessionId)

        // Cloud E2EE child C MUST have device-only deep link and redacted title
        assertEquals("dev-e2ee", plan4.children[2].deepLinkDeviceId)
        assertNull(plan4.children[2].deepLinkSessionId)
        assertTrue(plan4.children[2].encrypted)
        assertEquals("已加密", plan4.children[2].entry.title)

        // All 3 child IDs are deterministic, distinct, and disjoint from summary NOTIFICATION_ID (3001)
        val prevIds = plan4.children.map { it.notificationId }.toSet()
        assertEquals(3, prevIds.size)
        assertFalse(LiveUpdateManager.NOTIFICATION_ID in prevIds)

        // When approvalB finishes, ONLY B's child ID is cancelled while A, C, D keep the group alive!
        val multi3 = LiveUpdatePlanner.orderSessions(
            sessions = listOf(pinnedA, encryptedC, runningD),
            pinnedDeviceId = "dev-mac",
            pinnedSessionId = "claude:a",
        )
        val planAfterBFinished = LiveUpdateNotificationPlanner.buildPlan(multi3, previousChildIds = prevIds)
        assertEquals(LiveUpdateRenderMode.GROUPED, planAfterBFinished.mode)
        assertEquals(setOf(plan4.children[1].notificationId), planAfterBFinished.cancelChildIds)
        assertEquals(3, planAfterBFinished.children.size)
        assertEquals("dev-mac", planAfterBFinished.children[0].deepLinkDeviceId)
        assertEquals(3, planAfterBFinished.children[0].entry.todoDone)

        // Back-to-back interactions on the same session produce distinct one-shot notification IDs
        val id1 = LiveUpdateNotificationPlanner.eventNotificationId("dev-1", "s1", "int_1")
        val id2 = LiveUpdateNotificationPlanner.eventNotificationId("dev-1", "s1", "int_2")
        assertNotEquals(id1, id2)
    }

    @Test
    fun jpushIncomingPolicyEnforcesDedupForegroundSuppressionCategoriesAndSilentQuestions() {
        val dedup = NotificationEventDedup(clockService = FakeClockService(initialNowMs = 2_000_000L))
        val now = 2_000_000L

        val baseSnapshot = PushRuntimeSnapshot(
            isAppForegrounded = false,
            activeDeviceId = "d1",
            activeSessionId = "s1",
            sharedDeviceIds = setOf("d-shared"),
            preferences = NotificationPreferences(
                pushEnabled = true,
                notifyOnApproval = true,
                notifyOnQuestion = true,
                notifyOnComplete = true,
                notifyOnError = true,
                notifySound = true,
                notifySharedActivity = false,
                onlyWhenBackground = false,
            ),
        )

        // 1. Cross-channel dedup: local watch already claimed int:d1:s1:int_1 -> JPush duplicate suppressed!
        val ev1 = NotificationEventId.interactionEventId("d1", "s1", "int_1")
        assertTrue(dedup.claim(eventId = ev1, nowMs = now))
        val dupRes = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s1", "approval", false, eventId = ev1),
            snapshot = baseSnapshot,
            dedup = dedup,
            nowMs = now + 500L,
        )
        assertFalse(dupRes.allowShow)
        assertEquals("duplicate_event", dupRes.suppressReason)

        // 2. Distinct approval int_2 succeeds with sound ON -> aa_alerts
        val ev2 = NotificationEventId.interactionEventId("d1", "s1", "int_2")
        val okApproval = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s1", "approval", false, eventId = ev2),
            snapshot = baseSnapshot,
            dedup = dedup,
            nowMs = now + 1_000L,
        )
        assertTrue(okApproval.allowShow)
        assertTrue(okApproval.playSound)
        assertEquals(
            NotificationChannels.CHANNEL_ALERTS,
            NotificationChannels.resolveChannelId(NotificationEventType.APPROVAL, okApproval.playSound),
        )

        // 3. Non-blocking question is allowed but SILENT by default -> aa_quiet
        val evQ = NotificationEventId.interactionEventId("d1", "s2", "q_1")
        val okQuestion = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s2", "question", false, eventId = evQ, silent = true),
            snapshot = baseSnapshot,
            dedup = dedup,
            nowMs = now + 2_000L,
        )
        assertTrue(okQuestion.allowShow)
        assertFalse(okQuestion.playSound)
        assertEquals(
            NotificationChannels.CHANNEL_QUIET,
            NotificationChannels.resolveChannelId(NotificationEventType.QUESTION, okQuestion.playSound),
        )

        // 4. Foreground viewing target suppresses banner; viewing another session obeys onlyWhenBackground
        val fgSnapshot = baseSnapshot.copy(isAppForegrounded = true)
        val sameTarget = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s1", "approval", false, eventId = "int:d1:s1:int_fg1"),
            snapshot = fgSnapshot,
            dedup = dedup,
            nowMs = now + 3_000L,
        )
        assertFalse(sameTarget.allowShow)
        assertEquals("viewing_target_foreground", sameTarget.suppressReason)

        val otherSessionAllowed = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s2", "approval", false, eventId = "int:d1:s2:int_fg2"),
            snapshot = fgSnapshot,
            dedup = dedup,
            nowMs = now + 3_500L,
        )
        assertTrue(otherSessionAllowed.allowShow)

        val otherSessionBlockedByOnlyBg = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s2", "approval", false, eventId = "int:d1:s2:int_fg3"),
            snapshot = fgSnapshot.copy(preferences = fgSnapshot.preferences.copy(onlyWhenBackground = true)),
            dedup = dedup,
            nowMs = now + 4_000L,
        )
        assertFalse(otherSessionBlockedByOnlyBg.allowShow)
        assertEquals("only_when_background", otherSessionBlockedByOnlyBg.suppressReason)

        // 5. Collaborator actor & shared device suppressed when notifySharedActivity == false
        val collabSuppressed = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s2", "approval", false, eventId = "int:d1:s2:int_c1", actorRole = "collaborator"),
            snapshot = baseSnapshot,
            dedup = dedup,
            nowMs = now + 5_000L,
        )
        assertFalse(collabSuppressed.allowShow)
        assertEquals("shared_suppressed", collabSuppressed.suppressReason)

        val sharedDeviceSuppressed = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d-shared", "s9", "approval", false, eventId = "int:d-shared:s9:int_s1"),
            snapshot = baseSnapshot,
            dedup = dedup,
            nowMs = now + 5_500L,
        )
        assertFalse(sharedDeviceSuppressed.allowShow)

        // 6. notifySound == false mutes even approvals cleanly -> aa_quiet
        val mutedApproval = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s2", "approval", false, eventId = "int:d1:s2:int_m1"),
            snapshot = baseSnapshot.copy(preferences = baseSnapshot.preferences.copy(notifySound = false)),
            dedup = dedup,
            nowMs = now + 6_000L,
        )
        assertTrue(mutedApproval.allowShow)
        assertFalse(mutedApproval.playSound)
        assertEquals(
            NotificationChannels.CHANNEL_QUIET,
            NotificationChannels.resolveChannelId(NotificationEventType.APPROVAL, mutedApproval.playSound),
        )

        // 7. Live-activity-only events NEVER display normal banners
        val startedBlocked = JPushIncomingPolicy.evaluate(
            dest = PushNotificationDestination("d1", "s2", "started", false, eventId = "turn:d1:s2:1:started"),
            snapshot = baseSnapshot,
            dedup = dedup,
            nowMs = now + 7_000L,
        )
        assertFalse(startedBlocked.allowShow)
        assertEquals("live_activity_only", startedBlocked.suppressReason)
    }

    @Test
    fun notificationsSettingsCopyStaysHonestForLanOnlyAndServerDisabledModes() {
        val lanBadge = resolveNotificationsRootBadge(
            pushEnabled = true,
            liveUpdatesEnabled = true,
            isSignedInCloud = false,
            availability = PushAvailability.SERVER_DISABLED,
        )
        assertEquals("直连可用", lanBadge)

        val liveOnlyBadge = resolveNotificationsRootBadge(
            pushEnabled = false,
            liveUpdatesEnabled = true,
            isSignedInCloud = true,
            availability = PushAvailability.USER_DISABLED,
        )
        assertEquals("仅实时更新", liveOnlyBadge)

        val serverDisabledSubtitle = resolveNotificationsStatusSubtitle(
            pushEnabled = true,
            privacyConsented = true,
            isSignedInCloud = true,
            availability = PushAvailability.SERVER_DISABLED,
        )
        assertTrue(serverDisabledSubtitle.contains("直连"))
        assertFalse(serverDisabledSubtitle.contains("JPush"))
        assertFalse(serverDisabledSubtitle.contains("Noise"))
    }
}
