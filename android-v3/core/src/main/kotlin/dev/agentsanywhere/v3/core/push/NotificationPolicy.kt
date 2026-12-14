package dev.agentsanywhere.v3.core.push

import java.util.concurrent.ConcurrentHashMap

enum class LocalSessionNotificationKind {
    APPROVAL,
    COMPLETE,
    ERROR,
}

/**
 * Shared/collaborator notification filtering & manual-interrupt suppression policy
 * (1:1 aligned with `web-v3/lib/notifications/dispatcher.ts`).
 *
 * Backward-compatibility invariant:
 * - Older Connectors (`<= beta.7`) omit `aa/last_actor_role`, `aa/last_actor_user_id`, and
 *   `aa/last_interrupted_at`; owned devices with missing actor fields stay non-shared (`false`)
 *   so existing notifications keep firing normally.
 */
object NotificationPolicy {
    const val MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS = 15_000L

    fun normalizeState(state: String?): String? = when (state?.trim()?.lowercase()) {
        null, "" -> null
        "waiting_interaction" -> "waiting"
        else -> state.trim().lowercase()
    }

    /**
     * Returns `true` when a session represents shared/collaborator activity:
     * - The device is shared with the current user (`isSharedDevice`), OR
     * - A collaborator triggered the latest turn on the user's own device
     *   (`lastActorRole == "collaborator"` or `lastActorUserId != currentUserId`).
     */
    fun isSharedActivitySession(
        isSharedDevice: Boolean,
        lastActorRole: String? = null,
        lastActorUserId: String? = null,
        currentUserId: String? = null,
    ): Boolean {
        if (isSharedDevice) return true
        if (lastActorRole?.trim()?.equals("collaborator", ignoreCase = true) == true) return true
        val actorUid = lastActorUserId?.trim().orEmpty()
        val myUid = currentUserId?.trim().orEmpty()
        if (actorUid.isNotEmpty() && myUid.isNotEmpty() && actorUid != myUid) {
            return true
        }
        return false
    }

    /**
     * Returns `true` when client-side notifications, Live Updates, and unread badges should be
     * silenced because `notifySharedActivity` is OFF and the session is shared/collaborator activity.
     */
    fun shouldSuppressForSharedPreference(
        notifySharedActivity: Boolean,
        isSharedDevice: Boolean,
        lastActorRole: String? = null,
        lastActorUserId: String? = null,
        currentUserId: String? = null,
    ): Boolean {
        if (notifySharedActivity) return false
        return isSharedActivitySession(
            isSharedDevice = isSharedDevice,
            lastActorRole = lastActorRole,
            lastActorUserId = lastActorUserId,
            currentUserId = currentUserId,
        )
    }

    /** Detects a user-notifiable transition between two observed states of the same session. */
    fun detectSessionTransition(
        prevState: String?,
        nextState: String,
    ): LocalSessionNotificationKind? {
        val prev = normalizeState(prevState)
        val next = normalizeState(nextState) ?: return null
        if (prev == next) return null
        return when (next) {
            "waiting" -> LocalSessionNotificationKind.APPROVAL
            "error" -> LocalSessionNotificationKind.ERROR
            "idle" -> if (prev == "running" || prev == "waiting") LocalSessionNotificationKind.COMPLETE else null
            else -> null
        }
    }

    /** Decides whether a local notification should be delivered for a session transition. */
    fun shouldDeliverLocalNotification(
        notificationsEnabled: Boolean,
        notifySharedActivity: Boolean,
        kind: LocalSessionNotificationKind,
        isAppForegrounded: Boolean,
        isViewingTarget: Boolean,
        isSharedDevice: Boolean,
        lastActorRole: String? = null,
        lastActorUserId: String? = null,
        currentUserId: String? = null,
        locallyInterrupted: Boolean = false,
        lastInterruptedAt: String? = null,
    ): Boolean {
        if (!notificationsEnabled) return false
        if (isAppForegrounded && isViewingTarget) return false
        if (
            shouldSuppressForSharedPreference(
                notifySharedActivity = notifySharedActivity,
                isSharedDevice = isSharedDevice,
                lastActorRole = lastActorRole,
                lastActorUserId = lastActorUserId,
                currentUserId = currentUserId,
            )
        ) {
            return false
        }
        if (kind == LocalSessionNotificationKind.COMPLETE || kind == LocalSessionNotificationKind.ERROR) {
            if (locallyInterrupted || !lastInterruptedAt.isNullOrBlank()) {
                return false
            }
        }
        return true
    }
}

/**
 * Tracks recent manual Stop/Interrupt clicks per `(deviceId, sessionId)` within a 15-second window
 * so the resulting `running/waiting -> idle|error` transition stays silent.
 */
class ManualInterruptTracker(
    private val windowMs: Long = NotificationPolicy.MANUAL_INTERRUPT_SUPPRESS_WINDOW_MS,
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
    private val recent = ConcurrentHashMap<String, Long>()

    private fun key(deviceId: String, sessionId: String): String = "$deviceId::$sessionId"

    fun markInterrupted(deviceId: String, sessionId: String) {
        val now = nowMs()
        recent[key(deviceId, sessionId)] = now
        pruneIfLarge(now)
    }

    fun clear(deviceId: String, sessionId: String) {
        recent.remove(key(deviceId, sessionId))
    }

    fun isRecentlyInterrupted(deviceId: String, sessionId: String): Boolean {
        val k = key(deviceId, sessionId)
        val ts = recent[k] ?: return false
        val age = nowMs() - ts
        if (age < 0L || age >= windowMs) {
            recent.remove(k, ts)
            return false
        }
        return true
    }

    fun consumeRecentInterrupt(deviceId: String, sessionId: String): Boolean {
        val k = key(deviceId, sessionId)
        val ts = recent.remove(k) ?: return false
        val age = nowMs() - ts
        return age in 0L until windowMs
    }

    fun clearAll() {
        recent.clear()
    }

    private fun pruneIfLarge(now: Long) {
        if (recent.size <= 100) return
        for ((k, ts) in recent) {
            val age = now - ts
            if (age < 0L || age >= windowMs) {
                recent.remove(k, ts)
            }
        }
    }
}
