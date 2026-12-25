package dev.agentsanywhere.v3.core.bridge

/**
 * Pure, deterministic state machine for iOS PR #1121 parity on Android:
 * - **Optimistic collapse forecast on Send**: on frame 0 of tapping Send (before IME dismissal and
 *   Composer multiline/attachment collapse finish laying out), forecasts the resting collapsed bottom
 *   inset so WebView collapses `--aa-inset-bottom` and glides to bottom in one unified pass.
 * - **2.2s smooth follow-to-bottom window**: follows newly appended user bubbles and initial streaming
 *   tokens (`extendAfterSendSuccess` adds 1.6s once the send RPC succeeds), immediately cancelling the
 *   moment the user touches/drags the thread or switches routes.
 * - **Monotonic clock**: every timestamp is caller-supplied monotonic milliseconds (`uptimeMillis`).
 */
enum class SendFollowAction {
    NONE,
    SMOOTH_RETARGET,
    JUMP_TO_BOTTOM,
}

class SendFollowBottomController {
    companion object {
        const val DEFAULT_FOLLOW_DURATION_MS: Long = 2_200L
        const val EXTEND_AFTER_SEND_SUCCESS_MS: Long = 1_600L
        const val DIRECT_SMOOTH_MAX_VIEWPORT_MULTIPLIER: Double = 3.5
        const val RESTING_COLLAPSED_BAR_DP: Float = 76f
        private const val COLLAPSE_SETTLE_TOLERANCE_DP: Float = 4f
    }

    private var followUntilMs: Long = 0L
    private var collapseForecastActive: Boolean = false

    fun beginSend(nowMs: Long, durationMs: Long = DEFAULT_FOLLOW_DURATION_MS) {
        val safeDuration = durationMs.coerceAtLeast(0L)
        collapseForecastActive = true
        followUntilMs = maxOf(followUntilMs, nowMs + safeDuration)
    }

    fun extendAfterSendSuccess(nowMs: Long, extendMs: Long = EXTEND_AFTER_SEND_SUCCESS_MS) {
        if (!isFollowing(nowMs)) return
        val safeExtend = extendMs.coerceAtLeast(0L)
        followUntilMs = maxOf(followUntilMs, nowMs + safeExtend)
    }

    fun onUserInteracted() {
        cancel()
    }

    fun onRouteChanged() {
        cancel()
    }

    fun cancel() {
        collapseForecastActive = false
        followUntilMs = 0L
    }

    fun isFollowing(nowMs: Long): Boolean {
        if (followUntilMs <= 0L) return false
        if (nowMs >= followUntilMs) {
            followUntilMs = 0L
            collapseForecastActive = false
            return false
        }
        return true
    }

    fun isCollapseForecastActive(nowMs: Long): Boolean {
        if (!collapseForecastActive) return false
        if (!isFollowing(nowMs)) {
            collapseForecastActive = false
            return false
        }
        return true
    }

    fun shouldSuppressScrollToBottomButton(nowMs: Long): Boolean = isFollowing(nowMs)

    /**
     * Returns the effective `--aa-inset-bottom` (dp) for the conversation WebView:
     * - While the soft keyboard is physically visible / gliding closed (`imeVisible = true`),
     *   keeps the real live measured height so `WebViewImeGlideEngine` can glide smoothly from the
     *   true keyboard baseline without dropping chat content behind the keyboard.
     * - Once the keyboard is hidden (`imeVisible = false`), forecasts any lingering multiline /
     *   attachment Composer collapse straight to [restingCollapsedChromeDp] in one clean pass.
     */
    fun effectiveBottomInsetDp(
        measuredChromeDp: Float,
        restingCollapsedChromeDp: Float,
        imeVisible: Boolean,
        nowMs: Long,
    ): Float {
        val safeMeasured = if (measuredChromeDp.isFinite()) measuredChromeDp.coerceAtLeast(0f) else 0f
        val safeResting = if (restingCollapsedChromeDp.isFinite()) restingCollapsedChromeDp.coerceAtLeast(0f) else 0f
        if (!isCollapseForecastActive(nowMs)) return safeMeasured
        if (imeVisible) {
            return safeMeasured
        }
        if (safeMeasured <= safeResting + COLLAPSE_SETTLE_TOLERANCE_DP) {
            collapseForecastActive = false
            return safeMeasured
        }
        return minOf(safeMeasured, safeResting)
    }

    fun planGrowthFollow(
        nowMs: Long,
        isUserDragging: Boolean,
        distanceToBottomPx: Double,
        viewportHeightPx: Double,
    ): SendFollowAction {
        if (isUserDragging) {
            onUserInteracted()
            return SendFollowAction.NONE
        }
        if (!isFollowing(nowMs)) return SendFollowAction.NONE
        val safeDist = if (distanceToBottomPx.isFinite()) distanceToBottomPx.coerceAtLeast(0.0) else 0.0
        val safeViewport = if (viewportHeightPx.isFinite() && viewportHeightPx > 0.0) viewportHeightPx else 800.0
        if (safeDist <= 1.0) return SendFollowAction.NONE
        return if (safeDist <= safeViewport * DIRECT_SMOOTH_MAX_VIEWPORT_MULTIPLIER) {
            SendFollowAction.SMOOTH_RETARGET
        } else {
            SendFollowAction.JUMP_TO_BOTTOM
        }
    }
}
