package dev.agentsanywhere.v3.core.sync

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class BackgroundKeepAlivePolicyTest {
    @Test
    fun startsForegroundServiceOnlyWhenForegroundedWithActiveWork() {
        val runningInFg = KeepAliveSnapshot(
            userEnabled = true,
            signedIn = true,
            hasRunningSession = true,
            hasWaitingInteraction = false,
            hasActiveTerminal = false,
            isForegrounded = true,
            serviceCurrentlyRunning = false,
        )
        assertEquals(KeepAliveDecision.START_OR_KEEP_FOREGROUND, BackgroundKeepAlivePolicy.evaluate(runningInFg))

        val terminalInFg = runningInFg.copy(hasRunningSession = false, hasActiveTerminal = true)
        assertEquals(KeepAliveDecision.START_OR_KEEP_FOREGROUND, BackgroundKeepAlivePolicy.evaluate(terminalInFg))

        val approvalInFg = runningInFg.copy(hasRunningSession = false, hasWaitingInteraction = true)
        assertEquals(KeepAliveDecision.START_OR_KEEP_FOREGROUND, BackgroundKeepAlivePolicy.evaluate(approvalInFg))

        // Idle in foreground -> never needlessly start FGS.
        val idleInFg = runningInFg.copy(hasRunningSession = false)
        assertEquals(KeepAliveDecision.STOP_IMMEDIATELY, BackgroundKeepAlivePolicy.evaluate(idleInFg))
    }

    @Test
    fun obeysAndroid12BackgroundStartRestriction() {
        // Active work detected from background when service is NOT already running: must NOT cold-start FGS.
        val coldBgStart = KeepAliveSnapshot(
            userEnabled = true,
            signedIn = true,
            hasRunningSession = true,
            hasWaitingInteraction = false,
            hasActiveTerminal = false,
            isForegrounded = false,
            serviceCurrentlyRunning = false,
        )
        assertEquals(KeepAliveDecision.STOP_IMMEDIATELY, BackgroundKeepAlivePolicy.evaluate(coldBgStart))
        assertFalse(BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(coldBgStart))

        // Once already running from foreground, transitioning to background keeps FGS & sockets alive.
        val alreadyRunningInBg = coldBgStart.copy(serviceCurrentlyRunning = true)
        assertEquals(KeepAliveDecision.START_OR_KEEP_FOREGROUND, BackgroundKeepAlivePolicy.evaluate(alreadyRunningInBg))
        assertTrue(BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(alreadyRunningInBg))
    }

    @Test
    fun holdsGraceWindowAfterWorkCompletesThenStops() {
        val justFinished = KeepAliveSnapshot(
            userEnabled = true,
            signedIn = true,
            hasRunningSession = false,
            hasWaitingInteraction = false,
            hasActiveTerminal = false,
            isForegrounded = false,
            serviceCurrentlyRunning = true,
        )
        assertEquals(KeepAliveDecision.HOLD_GRACE_THEN_STOP, BackgroundKeepAlivePolicy.evaluate(justFinished))
        assertTrue(BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(justFinished))
    }

    @Test
    fun stopsImmediatelyOnTimeoutDisableOrSignOut() {
        val base = KeepAliveSnapshot(
            userEnabled = true,
            signedIn = true,
            hasRunningSession = true,
            hasWaitingInteraction = true,
            hasActiveTerminal = true,
            isForegrounded = false,
            serviceCurrentlyRunning = true,
        )
        assertEquals(
            KeepAliveDecision.STOP_IMMEDIATELY,
            BackgroundKeepAlivePolicy.evaluate(base.copy(timedOutBySystem = true)),
        )
        assertFalse(BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(base.copy(timedOutBySystem = true)))

        assertEquals(
            KeepAliveDecision.STOP_IMMEDIATELY,
            BackgroundKeepAlivePolicy.evaluate(base.copy(userEnabled = false)),
        )
        assertEquals(
            KeepAliveDecision.STOP_IMMEDIATELY,
            BackgroundKeepAlivePolicy.evaluate(base.copy(signedIn = false)),
        )
    }
}
