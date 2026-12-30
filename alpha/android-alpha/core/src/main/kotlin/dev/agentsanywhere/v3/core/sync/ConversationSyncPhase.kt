package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.i18n.l10n

/**
 * Explicit 3-stage connection & sync lifecycle for active conversations
 * (`Live` -> `Reconnecting` -> `Syncing` -> `Live`), 1:1 mirror of iOS
 * `AAClientCore/Mesh/ConversationSyncPhase.swift`.
 *
 * Ensures the top status capsule stays visible through the post-reconnect snapshot hydration window
 * so it never vanishes prematurely while stale pre-background turns are still on screen.
 */
sealed interface ConversationSyncPhase {
    /** Connected and up to date (or cold open before first snapshot, where the page loading skeleton leads). */
    data object Live : ConversationSyncPhase

    /** Transport disconnected or stale tunnel being re-established. */
    data object Reconnecting : ConversationSyncPhase

    /** Transport/stream is open; waiting for the fresh authoritative snapshot to arrive & finish loading. */
    data class Syncing(val afterReconnect: Boolean) : ConversationSyncPhase

    val isVisibleBanner: Boolean
        get() = this != Live

    val showsRetryAction: Boolean
        get() = this == Reconnecting

    val bannerText: String
        get() = when (this) {
            Live -> ""
            Reconnecting -> l10n("连接已断开，正在重连…")
            is Syncing -> if (afterReconnect) l10n("已重新连接，正在同步…") else l10n("正在同步最新内容…")
        }
}

/**
 * Pure deterministic state machine governing [ConversationSyncPhase] transitions across
 * cold opens, warm reconnects, `"loading"` hydration, foreground resume, and offline handoff.
 */
class ConversationSyncStateMachine(
    initialPhase: ConversationSyncPhase = ConversationSyncPhase.Live,
    initialAwaitingFreshSnapshot: Boolean = false,
) {
    var phase: ConversationSyncPhase = initialPhase
        private set

    var awaitingFreshSnapshot: Boolean = initialAwaitingFreshSnapshot
        private set

    /** Invoked when returning from background with an already-loaded conversation. */
    fun beginForegroundResume(hasExistingSnapshot: Boolean, streamAlive: Boolean) {
        if (!hasExistingSnapshot) return
        awaitingFreshSnapshot = true
        phase = if (!streamAlive || phase == ConversationSyncPhase.Reconnecting) {
            ConversationSyncPhase.Reconnecting
        } else {
            ConversationSyncPhase.Syncing(afterReconnect = false)
        }
    }

    /** Invoked when user manually taps Retry or a forced reconnect starts. */
    fun beginManualReconnect(hasExistingSnapshot: Boolean) {
        awaitingFreshSnapshot = true
        if (hasExistingSnapshot || phase == ConversationSyncPhase.Reconnecting) {
            phase = ConversationSyncPhase.Reconnecting
        }
    }

    /** Invoked right after `aap.v1.Sessions/watch` opens on a live tunnel (BEFORE first event arrives). */
    fun handleStreamOpened(hasExistingSnapshot: Boolean) {
        when (val current = phase) {
            ConversationSyncPhase.Reconnecting -> {
                phase = ConversationSyncPhase.Syncing(afterReconnect = true)
                awaitingFreshSnapshot = true
            }
            is ConversationSyncPhase.Syncing -> {
                phase = ConversationSyncPhase.Syncing(afterReconnect = current.afterReconnect)
                awaitingFreshSnapshot = true
            }
            ConversationSyncPhase.Live -> {
                if (hasExistingSnapshot) {
                    phase = ConversationSyncPhase.Syncing(afterReconnect = false)
                    awaitingFreshSnapshot = true
                } else {
                    awaitingFreshSnapshot = false
                }
            }
        }
    }

    /**
     * Invoked when an AAP `snapshot` event arrives.
     * Returns `true` when sync has settled and the banner may dismiss (after a brief paint delay).
     */
    fun handleSnapshotReceived(loadState: String?): Boolean {
        val stillLoading = loadState == "loading"
        if (stillLoading) {
            // Keep syncing visible while remote adapter is still hydrating turns.
            if (phase == ConversationSyncPhase.Reconnecting) {
                phase = ConversationSyncPhase.Syncing(afterReconnect = true)
            }
            return false
        }
        awaitingFreshSnapshot = false
        if (phase == ConversationSyncPhase.Live) return false
        phase = ConversationSyncPhase.Live
        return true
    }

    /** Invoked when a non-snapshot `load_upsert` event arrives. Returns `true` when sync settles. */
    fun handleLoadStateEvent(loadState: String): Boolean {
        if (!awaitingFreshSnapshot || loadState == "loading") return false
        awaitingFreshSnapshot = false
        if (phase == ConversationSyncPhase.Live) return false
        phase = ConversationSyncPhase.Live
        return true
    }

    /** Invoked on clean EOF or retryable transport failure. */
    fun handleTransportDropped(deviceOnline: Boolean) {
        awaitingFreshSnapshot = true
        phase = if (deviceOnline) ConversationSyncPhase.Reconnecting else ConversationSyncPhase.Live
    }

    /** Invoked on terminal error (e.g. `PairingException`), offline handoff, or teardown. */
    fun resetToLive() {
        awaitingFreshSnapshot = false
        phase = ConversationSyncPhase.Live
    }
}
