package dev.agentsanywhere.v3.core.sync

/**
 * Pure, deterministic on-demand Foreground Service keep-alive policy for Android v3
 * (`targetSdk = 36`, Play Store compliant `FOREGROUND_SERVICE_DATA_SYNC`).
 *
 * Design invariants:
 * 1. Only promotes the process while genuine user-initiated work is active:
 *    running Agent turn, pending blocking approval, or open remote terminal.
 * 2. Respects Android 12+ background FGS launch restrictions: NEVER requests a cold
 *    `startForegroundService()` while backgrounded unless the service is already running.
 * 3. Steps down cleanly after an idle grace window (`60s`) so back-to-back turns don't
 *    thrash FGS starts while guaranteeing zero all-day idle battery drain.
 * 4. Respects Android 15/16 `dataSync` timeout (`Service.onTimeout()`): immediately
 *    stops FGS on timeout until the user next returns to foreground.
 */
data class KeepAliveSnapshot(
    val userEnabled: Boolean,
    val signedIn: Boolean,
    val hasRunningSession: Boolean,
    val hasWaitingInteraction: Boolean,
    val hasActiveTerminal: Boolean,
    val isForegrounded: Boolean,
    val serviceCurrentlyRunning: Boolean,
    val timedOutBySystem: Boolean = false,
) {
    val hasActiveWork: Boolean
        get() = hasRunningSession || hasWaitingInteraction || hasActiveTerminal
}

enum class KeepAliveDecision {
    /** Start (if foregrounded) or maintain the active foreground service and keep live sockets open. */
    START_OR_KEEP_FOREGROUND,

    /** Work just became idle while service is running: hold briefly (60s) before stopping to avoid thrashing. */
    HOLD_GRACE_THEN_STOP,

    /** Immediately stop foreground service (if running) and allow normal background socket suspension. */
    STOP_IMMEDIATELY,
}

object BackgroundKeepAlivePolicy {
    /** Idle hold window before stopping an active foreground service after all work finishes. */
    const val IDLE_STOP_GRACE_MS: Long = 60_000L

    fun evaluate(snapshot: KeepAliveSnapshot): KeepAliveDecision {
        if (!snapshot.signedIn || !snapshot.userEnabled || snapshot.timedOutBySystem) {
            return KeepAliveDecision.STOP_IMMEDIATELY
        }
        if (snapshot.hasActiveWork) {
            // Obey Android 12+ background FGS launch restriction: only start fresh while foregrounded,
            // or continue maintaining an already-running foreground service across background transitions.
            return if (snapshot.isForegrounded || snapshot.serviceCurrentlyRunning) {
                KeepAliveDecision.START_OR_KEEP_FOREGROUND
            } else {
                KeepAliveDecision.STOP_IMMEDIATELY
            }
        }
        return if (snapshot.serviceCurrentlyRunning) {
            KeepAliveDecision.HOLD_GRACE_THEN_STOP
        } else {
            KeepAliveDecision.STOP_IMMEDIATELY
        }
    }

    /**
     * Returns true when active conversation/control sockets should stay connected while the app
     * is in the background instead of running the 30-second idle disconnect timer.
     */
    fun shouldKeepSocketsAliveInBackground(snapshot: KeepAliveSnapshot): Boolean =
        evaluate(snapshot) != KeepAliveDecision.STOP_IMMEDIATELY && snapshot.serviceCurrentlyRunning
}
