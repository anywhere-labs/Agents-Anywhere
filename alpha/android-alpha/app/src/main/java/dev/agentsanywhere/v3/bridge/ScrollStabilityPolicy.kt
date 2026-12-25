package dev.agentsanywhere.v3.bridge

import kotlin.math.abs

/**
 * Pure, unit-testable policies eliminating every source of Android conversation scroll jumping,
 * post-bottom contraction, `[↓ 到底部]` button flicker, and keyboard/composer layout thrashing.
 */
object ConversationBottomInsetPolicy {
    /**
     * Subtracts upward-floating Composer popovers (`/` slash menu, `@` mention picker) from the
     * docked bottom-bar height so opening/closing popovers never inflates or shrinks WebView's
     * `--aa-inset-bottom`.
     */
    fun effectiveBottomInsetDp(
        dockedColumnHeightDp: Float,
        floatingPopoverHeightDp: Float,
        minFloorDp: Float,
    ): Float {
        val safeDocked = if (dockedColumnHeightDp.isFinite()) dockedColumnHeightDp else 0f
        val safePopover = if (floatingPopoverHeightDp.isFinite()) floatingPopoverHeightDp.coerceAtLeast(0f) else 0f
        val safeFloor = if (minFloorDp.isFinite()) minFloorDp.coerceAtLeast(0f) else 0f
        return (safeDocked - safePopover).coerceAtLeast(safeFloor)
    }
}

/** Result returned by [ScrollToBottomVisibilityMachine] after each scroll state report or timer tick. */
data class ScrollToBottomDecision(
    /** True when the reader is considered at the bottom (`[↓ 到底部]` button MUST stay hidden). */
    val isAtBottom: Boolean,
    /**
     * When non-null (`> 0`), the host must schedule a single delayed tick after this many ms to call
     * [ScrollToBottomVisibilityMachine.onDebounceTimerFired]; when `0L` or `null`, cancel pending timer.
     */
    val scheduleShowDelayMs: Long? = null,
    val cancelPendingShow: Boolean = false,
)

/**
 * Flicker-free visibility state machine for the floating `[↓ 到底部]` button:
 * - **Instant hide**: hides on frame 0 as soon as `atBottom || distance <= 48px` (or when tapped).
 * - **Hysteresis band (`48..96px`)**: once hidden at bottom, small streaming / hydration / layout
 *   shifts under `96px` never flash the button back on.
 * - **Show debounce (`140ms`)**: leaving the bottom requires `distance >= 96px` sustained for
 *   `140ms`, absorbing 1–3 frame `LazyTurn` hydration / `settle()` / arrival micro-spikes.
 * - **Tap-to-bottom guard (`1200ms`)**: tapping `[↓ 到底部]` hides immediately and suppresses
 *   re-appearance throughout `shouldLeapBeforeSmoothScrollToEnd` + smooth glide + post-landing
 *   `requestAnimationFrame` settlement (cancelled early on landing `<= 16px` or if the user
 *   actively drags upward by `> 120px`).
 */
class ScrollToBottomVisibilityMachine {
    companion object {
        const val HIDE_THRESHOLD_PX: Double = 48.0
        const val SHOW_THRESHOLD_PX: Double = 96.0
        const val LANDED_CLEAR_SUPPRESS_PX: Double = 16.0
        const val USER_REVERSE_BREAK_SUPPRESS_PX: Double = 120.0
        const val SHOW_DEBOUNCE_MS: Long = 140L
        const val TAP_SUPPRESS_MS: Long = 1200L
    }

    var isAtBottom: Boolean = true
        private set

    private var suppressShowUntilMs: Long = 0L
    private var suppressMinDistancePx: Double = Double.POSITIVE_INFINITY
    private var pendingShowAtMs: Long? = null
    private var lastDistancePx: Double = 0.0

    fun resetToBottom(): ScrollToBottomDecision {
        isAtBottom = true
        suppressShowUntilMs = 0L
        suppressMinDistancePx = Double.POSITIVE_INFINITY
        pendingShowAtMs = null
        lastDistancePx = 0.0
        return ScrollToBottomDecision(isAtBottom = true, cancelPendingShow = true)
    }

    fun onUserTappedScrollToBottom(nowMs: Long): ScrollToBottomDecision {
        isAtBottom = true
        pendingShowAtMs = null
        suppressShowUntilMs = nowMs + TAP_SUPPRESS_MS
        suppressMinDistancePx = if (lastDistancePx > HIDE_THRESHOLD_PX) lastDistancePx else Double.POSITIVE_INFINITY
        return ScrollToBottomDecision(isAtBottom = true, cancelPendingShow = true)
    }

    fun onScrollState(
        reportedAtBottom: Boolean,
        distancePx: Double,
        nowMs: Long,
    ): ScrollToBottomDecision {
        val safeDist = if (distancePx.isFinite()) distancePx.coerceAtLeast(0.0) else 0.0
        lastDistancePx = safeDist

        // 1. At or within resting bottom threshold -> hide immediately (0ms).
        if (reportedAtBottom || safeDist <= HIDE_THRESHOLD_PX) {
            pendingShowAtMs = null
            if (safeDist <= LANDED_CLEAR_SUPPRESS_PX && suppressShowUntilMs > 0L) {
                // Keep a tiny 220ms post-landing grace so late bottom-turn hydration never flashes.
                val grace = nowMs + 220L
                if (suppressShowUntilMs > grace) suppressShowUntilMs = grace
            }
            isAtBottom = true
            return ScrollToBottomDecision(isAtBottom = true, cancelPendingShow = true)
        }

        // 2. Active post-tap / post-landing suppression guard.
        if (nowMs < suppressShowUntilMs) {
            if (safeDist < suppressMinDistancePx) {
                suppressMinDistancePx = safeDist
            }
            val userReversedUpward = safeDist > suppressMinDistancePx + USER_REVERSE_BREAK_SUPPRESS_PX
            if (!userReversedUpward) {
                pendingShowAtMs = null
                isAtBottom = true
                return ScrollToBottomDecision(isAtBottom = true, cancelPendingShow = true)
            }
            // User deliberately dragged back up mid-glide -> break guard and allow normal show.
            suppressShowUntilMs = 0L
            suppressMinDistancePx = Double.POSITIVE_INFINITY
        }

        // 3. Already visible and still above hide threshold -> stay visible steadily.
        if (!isAtBottom) {
            pendingShowAtMs = null
            return ScrollToBottomDecision(isAtBottom = false, cancelPendingShow = true)
        }

        // 4. Currently hidden (`isAtBottom == true`): enforce hysteresis + show debounce.
        if (safeDist < SHOW_THRESHOLD_PX) {
            pendingShowAtMs = null
            return ScrollToBottomDecision(isAtBottom = true, cancelPendingShow = true)
        }

        val deadline = pendingShowAtMs
        if (deadline == null) {
            pendingShowAtMs = nowMs + SHOW_DEBOUNCE_MS
            return ScrollToBottomDecision(isAtBottom = true, scheduleShowDelayMs = SHOW_DEBOUNCE_MS)
        }
        if (nowMs >= deadline) {
            pendingShowAtMs = null
            isAtBottom = false
            return ScrollToBottomDecision(isAtBottom = false, cancelPendingShow = true)
        }
        return ScrollToBottomDecision(isAtBottom = true)
    }

    fun onDebounceTimerFired(nowMs: Long): ScrollToBottomDecision {
        val deadline = pendingShowAtMs ?: return ScrollToBottomDecision(isAtBottom = isAtBottom)
        if (nowMs < deadline) {
            return ScrollToBottomDecision(
                isAtBottom = isAtBottom,
                scheduleShowDelayMs = (deadline - nowMs).coerceAtLeast(1L),
            )
        }
        pendingShowAtMs = null
        if (lastDistancePx >= SHOW_THRESHOLD_PX && nowMs >= suppressShowUntilMs) {
            isAtBottom = false
        }
        return ScrollToBottomDecision(isAtBottom = isAtBottom)
    }
}

/** Atomic WebView inset + scroll adjustment plan returned by [BottomInsetScrollLiftPlanner]. */
data class BottomInsetScrollPlan(
    val nextBottomDp: Float,
    val deltaDp: Float,
    /** When true, pin `el.scrollTop = el.scrollHeight` in the same JS turn as updating `--aa-inset-bottom`. */
    val pinToBottom: Boolean,
    /** Relative scroll adjustment (CSS px / dp) when lowering back after a previous bottom lift. */
    val scrollDeltaDp: Float,
    /** Window (ms) for `window.__aaSuppressScrollIntentUntil` so JS never mistakes inset resizing for user scroll. */
    val suppressScrollIntentMs: Long,
)

/**
 * 1:1 Android counterpart to iOS `DynamicBottomInsetScrollPlanner.swift` (3 Golden Invariants):
 * 1. **Only lift when at the bottom**: when IME / Composer / ApprovalDock grows (`deltaDp > 0`),
 *    pin to the new bottom ONLY if the reader was at the bottom; if reading history, `scrollTop`
 *    is completely untouched (`appliedLiftDp = 0`).
 * 2. **Only lower by previously applied lift**: when IME / Composer collapses (`deltaDp < 0`),
 *    lower back by at most `appliedLiftDp` (and stay cleanly pinned if still at bottom); if the
 *    reader was viewing history (`appliedLiftDp == 0`), never yank their scroll position.
 * 3. **Manual scroll clears `appliedLiftDp`**: as soon as the user scrolls away from bottom while
 *    the keyboard/bar is expanded, reset `appliedLiftDp = 0` so dismissing the keyboard never
 *    snaps them back.
 */
class BottomInsetScrollLiftPlanner(initialBottomDp: Float = 0f) {
    var lastInsetBottomDp: Float = initialBottomDp.coerceAtLeast(0f)
        private set
    var appliedLiftDp: Float = 0f
        private set

    fun reset(initialBottomDp: Float) {
        lastInsetBottomDp = initialBottomDp.coerceAtLeast(0f)
        appliedLiftDp = 0f
    }

    fun onUserScrolledAwayFromBottom() {
        appliedLiftDp = 0f
    }

    fun plan(
        nextBottomDp: Float,
        currentlyAtBottom: Boolean,
    ): BottomInsetScrollPlan? {
        val clampedNext = if (nextBottomDp.isFinite()) nextBottomDp.coerceAtLeast(0f) else return null
        val delta = clampedNext - lastInsetBottomDp
        if (abs(delta) < 0.75f) return null
        lastInsetBottomDp = clampedNext

        return if (delta > 0f) {
            if (currentlyAtBottom) {
                appliedLiftDp += delta
                BottomInsetScrollPlan(
                    nextBottomDp = clampedNext,
                    deltaDp = delta,
                    pinToBottom = true,
                    scrollDeltaDp = 0f,
                    suppressScrollIntentMs = 360L,
                )
            } else {
                appliedLiftDp = 0f
                BottomInsetScrollPlan(
                    nextBottomDp = clampedNext,
                    deltaDp = delta,
                    pinToBottom = false,
                    scrollDeltaDp = 0f,
                    suppressScrollIntentMs = 260L,
                )
            }
        } else {
            val shrink = -delta
            if (appliedLiftDp > 0.5f) {
                val lowerBy = minOf(shrink, appliedLiftDp)
                appliedLiftDp = (appliedLiftDp - lowerBy).coerceAtLeast(0f)
                BottomInsetScrollPlan(
                    nextBottomDp = clampedNext,
                    deltaDp = delta,
                    pinToBottom = currentlyAtBottom,
                    scrollDeltaDp = if (currentlyAtBottom) 0f else -lowerBy,
                    suppressScrollIntentMs = 360L,
                )
            } else {
                BottomInsetScrollPlan(
                    nextBottomDp = clampedNext,
                    deltaDp = delta,
                    pinToBottom = false,
                    scrollDeltaDp = 0f,
                    suppressScrollIntentMs = 260L,
                )
            }
        }
    }
}

/**
 * Synchronous frame-level action returned by [WebViewImeGlideEngine] during 120Hz IME & Composer
 * transitions so Android WebView glides pixel-for-pixel with the keyboard and Composer instead of
 * teleporting after the animation ends.
 */
data class ImeGlideAction(
    /** When non-null, immediately update CSS `--aa-inset-bottom` to this dp value (pre-expand on open, deferred shrink on close). */
    val setCssBottomDp: Float? = null,
    /** When non-null (`> 0`), refresh `window.__aaSuppressScrollIntentUntil` for this many ms. */
    val suppressScrollIntentMs: Long? = null,
    /** When non-null, synchronously call `webView.scrollTo(0, scrollToYPx)` on the UI thread for 120Hz lockstep glide. */
    val scrollToYPx: Int? = null,
    /** When true alongside [setCssBottomDp], finalize `el.scrollTop = el.scrollHeight` atomically at animation settle. */
    val pinToBottom: Boolean = false,
    /** When non-null (`> 0`), schedule a deferred shrink settle callback for non-IME Composer collapse. */
    val scheduleDeferredShrinkMs: Long? = null,
    val cancelDeferredShrink: Boolean = false,
)

/**
 * 120Hz frame-synchronized keyboard & Composer glide controller for Android `WebView`:
 * - **Open (growing)**: Pre-expands CSS `--aa-inset-bottom` ONCE on frame 0 (`onImeAnimationStart`
 *   or first spring frame) so Chromium expands `scrollHeight` immediately; then synchronously calls
 *   `webView.scrollTo(0, startScrollY + deltaPx)` on every VSYNC frame when the reader was at bottom.
 * - **Close (shrinking — Deferred Shrink, 1:1 iOS `WebViewPool.swift:422-495`)**: Keeps the old large
 *   `--aa-inset-bottom` intact throughout the entire closing animation while synchronously lowering
 *   `webView.scrollTo(0, startCloseScrollY - droppedPx)` on every VSYNC frame; only shrinks CSS
 *   `--aa-inset-bottom` on `onImeAnimationEnd` / settle when `scrollY` has already glided home (0px jump!).
 * - **History invariant**: If the reader was scrolled up (`!atBottom`), or touched/dragged the WebView
 *   while the keyboard was open, `followBottom = false` and `appliedLiftPx = 0f` — `scrollY` is NEVER touched!
 */
class WebViewImeGlideEngine(initialBottomDp: Float = 0f) {
    private enum class GlideDir { OPENING, CLOSING }

    private data class ActiveGlide(
        val dir: GlideDir,
        val isImeDriven: Boolean,
        val startScrollYPx: Int,
        val startBottomPx: Float,
        val startAppliedLiftPx: Float,
        var followBottom: Boolean,
    )

    var committedCssBottomDp: Float = initialBottomDp.coerceAtLeast(0f)
        private set
    var appliedLiftPx: Float = 0f
        private set
    var isImeAnimating: Boolean = false
        private set

    private var lastObservedBottomPx: Float = 0f
    private var activeGlide: ActiveGlide? = null

    fun reset(initialBottomDp: Float, density: Float = 1f) {
        val safeDp = initialBottomDp.coerceAtLeast(0f)
        committedCssBottomDp = safeDp
        appliedLiftPx = 0f
        isImeAnimating = false
        lastObservedBottomPx = safeDp * density.coerceAtLeast(0.5f)
        activeGlide = null
    }

    /** Called when the user physically drags the WebView or scrolls away from bottom. */
    fun onUserTouchedOrLeftBottom() {
        appliedLiftPx = 0f
        activeGlide?.followBottom = false
    }

    /**
     * Frame 0 of Android `WindowInsetsAnimationCompat.Callback.onStart`:
     * - When [opening] is true, pre-expands `--aa-inset-bottom` to [predictedTargetBottomDp] immediately
     *   so `webView.scrollTo` has full scroll headroom from frame 1 onward.
     * - When [opening] is false, DEFERS shrinking `--aa-inset-bottom` until [onImeAnimationEnd].
     */
    fun onImeAnimationStart(
        opening: Boolean,
        currentBottomPx: Float,
        predictedTargetBottomDp: Float,
        currentScrollYPx: Int,
        atBottom: Boolean,
        density: Float,
    ): ImeGlideAction {
        val safeDensity = density.coerceAtLeast(0.5f)
        val safeCurPx = currentBottomPx.coerceAtLeast(0f)
        lastObservedBottomPx = safeCurPx
        isImeAnimating = true

        val existing = activeGlide
        return if (opening) {
            val follow = atBottom || appliedLiftPx > 0.5f
            if (!follow) appliedLiftPx = 0f
            activeGlide = if (existing != null && !existing.isImeDriven && existing.dir == GlideDir.OPENING) {
                // Composer morph began 1–2 frames ahead of IME `onStart`: promote the in-flight glide so
                // `startScrollYPx` / `startBottomPx` stay anchored at the true pre-morph baseline (zero residual snap).
                existing.copy(
                    isImeDriven = true,
                    followBottom = existing.followBottom && follow,
                )
            } else {
                ActiveGlide(
                    dir = GlideDir.OPENING,
                    isImeDriven = true,
                    startScrollYPx = currentScrollYPx,
                    startBottomPx = safeCurPx,
                    startAppliedLiftPx = appliedLiftPx,
                    followBottom = follow,
                )
            }
            val preExpandDp = maxOf(committedCssBottomDp, predictedTargetBottomDp, safeCurPx / safeDensity)
            val cssToSend = if (preExpandDp > committedCssBottomDp + 0.5f) {
                committedCssBottomDp = preExpandDp
                preExpandDp
            } else {
                null
            }
            ImeGlideAction(
                setCssBottomDp = cssToSend,
                suppressScrollIntentMs = 700L,
                cancelDeferredShrink = true,
            )
        } else {
            // Never claim more retracted lift than the WebView's actual current scrollY (prevents
            // short conversations from over-retracting or jumping to top on keyboard close).
            val boundedLiftPx = minOf(appliedLiftPx, currentScrollYPx.coerceAtLeast(0).toFloat())
            appliedLiftPx = boundedLiftPx
            val follow = boundedLiftPx > 0.5f && atBottom
            activeGlide = if (existing != null && !existing.isImeDriven && existing.dir == GlideDir.CLOSING) {
                existing.copy(
                    isImeDriven = true,
                    followBottom = existing.followBottom && follow,
                )
            } else {
                ActiveGlide(
                    dir = GlideDir.CLOSING,
                    isImeDriven = true,
                    startScrollYPx = currentScrollYPx,
                    startBottomPx = safeCurPx,
                    startAppliedLiftPx = if (follow) boundedLiftPx else 0f,
                    followBottom = follow,
                )
            }
            // Deferred shrink: keep old large `--aa-inset-bottom` until `onImeAnimationEnd`!
            ImeGlideAction(
                setCssBottomDp = null,
                suppressScrollIntentMs = 700L,
                cancelDeferredShrink = true,
            )
        }
    }

    /**
     * Called on every 120Hz VSYNC frame during IME `onProgress` AND on every docked-bar height change
     * (Composer morph spring, multiline growth, attachment bar, Queue/Approval dock).
     */
    fun onLiveBottomPxChanged(
        liveBottomPx: Float,
        currentScrollYPx: Int,
        atBottom: Boolean,
        density: Float,
        predictedNonImeExpandDp: Float? = null,
    ): ImeGlideAction? {
        val safeDensity = density.coerceAtLeast(0.5f)
        val safeLivePx = liveBottomPx.coerceAtLeast(0f)
        val prevPx = lastObservedBottomPx
        val stepDeltaPx = safeLivePx - prevPx
        if (abs(stepDeltaPx) < 0.5f && activeGlide == null) return null
        lastObservedBottomPx = safeLivePx

        val liveDp = safeLivePx / safeDensity
        var glide = activeGlide

        // Start a non-IME glide automatically if docked bar height changes outside an IME animation
        // (e.g., Composer focusing/collapsing on a hardware keyboard, typing line 2, adding attachments).
        if (glide == null) {
            val diffFromCommittedDp = liveDp - committedCssBottomDp
            if (abs(diffFromCommittedDp) < 0.75f) return null
            val growing = diffFromCommittedDp > 0f
            val basePx = committedCssBottomDp * safeDensity
            val boundedLiftPx = if (growing) appliedLiftPx else minOf(appliedLiftPx, currentScrollYPx.coerceAtLeast(0).toFloat())
            if (!growing) appliedLiftPx = boundedLiftPx
            val follow = if (growing) (atBottom || appliedLiftPx > 0.5f) else (boundedLiftPx > 0.5f && atBottom)
            if (!follow && growing) appliedLiftPx = 0f
            glide = ActiveGlide(
                dir = if (growing) GlideDir.OPENING else GlideDir.CLOSING,
                isImeDriven = false,
                startScrollYPx = currentScrollYPx,
                startBottomPx = basePx,
                startAppliedLiftPx = if (follow) boundedLiftPx else 0f,
                followBottom = follow,
            )
            activeGlide = glide
        }

        return if (glide.dir == GlideDir.OPENING) {
            var cssToSend: Float? = null
            val neededDp = maxOf(liveDp, predictedNonImeExpandDp ?: liveDp)
            if (neededDp > committedCssBottomDp + 0.5f) {
                committedCssBottomDp = neededDp
                cssToSend = neededDp
            }
            val desiredLiftDeltaPx = (safeLivePx - glide.startBottomPx).coerceAtLeast(0f)
            val targetScrollY = if (glide.followBottom) {
                (glide.startScrollYPx + desiredLiftDeltaPx).toInt().coerceAtLeast(0)
            } else {
                null
            }
            if (glide.followBottom) {
                val actualGainSoFarPx = (currentScrollYPx - glide.startScrollYPx).coerceAtLeast(0).toFloat()
                appliedLiftPx = glide.startAppliedLiftPx + minOf(actualGainSoFarPx, desiredLiftDeltaPx)
            }
            ImeGlideAction(
                setCssBottomDp = cssToSend,
                suppressScrollIntentMs = if (cssToSend != null || targetScrollY != null) 420L else null,
                scrollToYPx = targetScrollY,
                scheduleDeferredShrinkMs = if (!glide.isImeDriven) 120L else null,
                cancelDeferredShrink = glide.isImeDriven,
            )
        } else {
            val droppedPx = (glide.startBottomPx - safeLivePx).coerceAtLeast(0f)
            val releasePx = minOf(droppedPx, glide.startAppliedLiftPx)
            val targetScrollY = if (glide.followBottom && glide.startAppliedLiftPx > 0.5f) {
                (glide.startScrollYPx - releasePx).toInt().coerceAtLeast(0)
            } else {
                null
            }
            if (glide.followBottom) {
                appliedLiftPx = (glide.startAppliedLiftPx - releasePx).coerceAtLeast(0f)
            }
            // NEVER shrink CSS mid-close! Defer until `onImeAnimationEnd` or non-IME settle timer.
            ImeGlideAction(
                setCssBottomDp = null,
                suppressScrollIntentMs = 420L,
                scrollToYPx = targetScrollY,
                scheduleDeferredShrinkMs = if (!glide.isImeDriven) 120L else null,
                cancelDeferredShrink = glide.isImeDriven,
            )
        }
    }

    /** Final frame of Android `WindowInsetsAnimationCompat.Callback.onEnd`. */
    fun onImeAnimationEnd(
        finalBottomPx: Float,
        currentScrollYPx: Int,
        atBottom: Boolean,
        density: Float,
        forcePinToBottom: Boolean = false,
    ): ImeGlideAction {
        isImeAnimating = false
        return finishGlide(finalBottomPx, currentScrollYPx, atBottom, density, forcePinToBottom)
    }

    /** Settle callback for non-IME Composer expand/collapse glides. */
    fun onDeferredSettle(
        finalBottomPx: Float,
        currentScrollYPx: Int,
        atBottom: Boolean,
        density: Float,
        forcePinToBottom: Boolean = false,
    ): ImeGlideAction? {
        if (isImeAnimating) return null
        if (!forcePinToBottom && activeGlide == null && abs((finalBottomPx / density.coerceAtLeast(0.5f)) - committedCssBottomDp) < 0.75f) {
            return null
        }
        return finishGlide(finalBottomPx, currentScrollYPx, atBottom, density, forcePinToBottom)
    }

    private fun finishGlide(
        finalBottomPx: Float,
        currentScrollYPx: Int,
        atBottom: Boolean,
        density: Float,
        forcePinToBottom: Boolean = false,
    ): ImeGlideAction {
        val safeDensity = density.coerceAtLeast(0.5f)
        val safeFinalPx = finalBottomPx.coerceAtLeast(0f)
        val finalDp = safeFinalPx / safeDensity
        lastObservedBottomPx = safeFinalPx

        val glide = activeGlide
        activeGlide = null
        val glideDir = glide?.dir

        val wasFollowing = glide?.followBottom == true
        if (glide != null && glideDir == GlideDir.OPENING && wasFollowing) {
            // Use `minOf(actualGainPx, expectedGainPx)` instead of `maxOf` so short conversations
            // that cannot scroll by the full keyboard height never accumulate phantom lift (which
            // would later yank them toward the top when the keyboard closes).
            val actualGainPx = (currentScrollYPx - glide.startScrollYPx).coerceAtLeast(0).toFloat()
            val expectedGainPx = (safeFinalPx - glide.startBottomPx).coerceAtLeast(0f)
            appliedLiftPx = glide.startAppliedLiftPx + minOf(actualGainPx, expectedGainPx)
        } else if (glide != null && glideDir == GlideDir.CLOSING) {
            val droppedPx = (glide.startBottomPx - safeFinalPx).coerceAtLeast(0f)
            appliedLiftPx = (glide.startAppliedLiftPx - droppedPx).coerceAtLeast(0f)
            if (appliedLiftPx < 2f) appliedLiftPx = 0f
        }

        val cssChanged = abs(finalDp - committedCssBottomDp) >= 0.5f
        committedCssBottomDp = finalDp
        val shouldPin = forcePinToBottom || (wasFollowing && (atBottom || glideDir == GlideDir.OPENING))
        return ImeGlideAction(
            setCssBottomDp = if (cssChanged || shouldPin) finalDp else null,
            suppressScrollIntentMs = 240L,
            pinToBottom = shouldPin,
            cancelDeferredShrink = true,
        )
    }
}
