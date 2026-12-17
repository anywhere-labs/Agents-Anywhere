package dev.agentsanywhere.v3.bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ScrollStabilityPolicyTest {

    @Test
    fun bottomInsetPolicySubtractsTransientPopoversAndRespectsFloor() {
        // Resting docked bar (100dp), no popover -> 100dp
        assertEquals(
            100f,
            ConversationBottomInsetPolicy.effectiveBottomInsetDp(
                dockedColumnHeightDp = 100f,
                floatingPopoverHeightDp = 0f,
                minFloorDp = 88f,
            ),
            1e-4f,
        )
        // `@` mention popover adds 278dp to docked column -> net inset stays unchanged at 100dp
        assertEquals(
            100f,
            ConversationBottomInsetPolicy.effectiveBottomInsetDp(
                dockedColumnHeightDp = 378f,
                floatingPopoverHeightDp = 278f,
                minFloorDp = 88f,
            ),
            1e-4f,
        )
        // Transient over-subtraction during close frame never dips below resting floor
        assertEquals(
            88f,
            ConversationBottomInsetPolicy.effectiveBottomInsetDp(
                dockedColumnHeightDp = 100f,
                floatingPopoverHeightDp = 278f,
                minFloorDp = 88f,
            ),
            1e-4f,
        )
    }

    @Test
    fun scrollToBottomMachineAppliesHysteresisAndAbsorbsTransientSpikes() {
        val m = ScrollToBottomVisibilityMachine()
        assertTrue(m.isAtBottom)

        // Small distance inside 48..96px hysteresis band never flashes the button on.
        val insideBand = m.onScrollState(reportedAtBottom = false, distancePx = 72.0, nowMs = 1000L)
        assertTrue(insideBand.isAtBottom)
        assertNull(insideBand.scheduleShowDelayMs)

        // Single-frame 150px hydration/streaming spike followed by return to bottom within 50ms -> ZERO flash!
        val spike = m.onScrollState(reportedAtBottom = false, distancePx = 150.0, nowMs = 1100L)
        assertTrue("Must stay hidden until show-debounce elapses", spike.isAtBottom)
        assertEquals(ScrollToBottomVisibilityMachine.SHOW_DEBOUNCE_MS, spike.scheduleShowDelayMs)

        val settled = m.onScrollState(reportedAtBottom = true, distancePx = 0.0, nowMs = 1150L)
        assertTrue(settled.isAtBottom)
        assertTrue(settled.cancelPendingShow)
        val lateTick = m.onDebounceTimerFired(nowMs = 1250L)
        assertTrue("Cancelled debounce must not flash button on", lateTick.isAtBottom)
    }

    @Test
    fun scrollToBottomMachineShowsAfterSustainedScrollUpAndHidesImmediatelyAtBottom() {
        val m = ScrollToBottomVisibilityMachine()
        val start = m.onScrollState(reportedAtBottom = false, distancePx = 220.0, nowMs = 2000L)
        assertTrue(start.isAtBottom)
        assertEquals(ScrollToBottomVisibilityMachine.SHOW_DEBOUNCE_MS, start.scheduleShowDelayMs)

        // Sustained scroll away for >= 140ms -> smoothly show `[↓ 到底部]`.
        val shown = m.onDebounceTimerFired(nowMs = 2140L)
        assertFalse(shown.isAtBottom)

        // Still above 48px -> stays steadily visible.
        val mid = m.onScrollState(reportedAtBottom = false, distancePx = 64.0, nowMs = 2200L)
        assertFalse(mid.isAtBottom)

        // Crosses <= 48px -> hides on frame 0 (0ms).
        val hidden = m.onScrollState(reportedAtBottom = true, distancePx = 32.0, nowMs = 2250L)
        assertTrue(hidden.isAtBottom)
    }

    @Test
    fun tapScrollToBottomSuppressesLandingJitterButYieldsToUpwardUserDrag() {
        val m = ScrollToBottomVisibilityMachine()
        m.onScrollState(reportedAtBottom = false, distancePx = 1800.0, nowMs = 100L)
        m.onDebounceTimerFired(nowMs = 300L)
        assertFalse(m.isAtBottom)

        // Tapping `[↓ 到底部]` hides immediately and suppresses re-show during leap + smooth glide.
        val tapped = m.onUserTappedScrollToBottom(nowMs = 400L)
        assertTrue(tapped.isAtBottom)
        assertTrue(m.onScrollState(reportedAtBottom = false, distancePx = 900.0, nowMs = 550L).isAtBottom)
        assertTrue(m.onScrollState(reportedAtBottom = false, distancePx = 120.0, nowMs = 700L).isAtBottom)

        // Lands at dist = 0 -> brief 220ms post-landing grace absorbs late LazyTurn hydration spike!
        assertTrue(m.onScrollState(reportedAtBottom = true, distancePx = 0.0, nowMs = 780L).isAtBottom)
        assertTrue(m.onScrollState(reportedAtBottom = false, distancePx = 110.0, nowMs = 830L).isAtBottom)
        assertTrue(m.onScrollState(reportedAtBottom = true, distancePx = 0.0, nowMs = 860L).isAtBottom)

        // Conversely, if the user deliberately drags back UP mid-glide (> +120px), guard yields cleanly.
        m.onUserTappedScrollToBottom(nowMs = 2000L)
        m.onScrollState(reportedAtBottom = false, distancePx = 400.0, nowMs = 2050L)
        val reversed = m.onScrollState(reportedAtBottom = false, distancePx = 560.0, nowMs = 2100L)
        assertEquals(ScrollToBottomVisibilityMachine.SHOW_DEBOUNCE_MS, reversed.scheduleShowDelayMs)
        assertFalse(m.onDebounceTimerFired(nowMs = 2260L).isAtBottom)
    }

    @Test
    fun bottomInsetLiftPlannerObeysThreeIosGoldenInvariants() {
        val planner = BottomInsetScrollLiftPlanner(initialBottomDp = 100f)

        // Invariant 1a: Growing at bottom -> lifts & pins to bottom, records appliedLiftDp.
        val openAtBottom = planner.plan(nextBottomDp = 420f, currentlyAtBottom = true)
        assertNotNull(openAtBottom)
        assertTrue(openAtBottom!!.pinToBottom)
        assertEquals(320f, planner.appliedLiftDp, 1e-4f)

        // Invariant 2: Closing while still at bottom -> lowers cleanly & stays pinned at bottom.
        val closeAtBottom = planner.plan(nextBottomDp = 100f, currentlyAtBottom = true)
        assertNotNull(closeAtBottom)
        assertTrue(closeAtBottom!!.pinToBottom)
        assertEquals(0f, planner.appliedLiftDp, 1e-4f)

        // Invariant 1b: Growing while scrolled up reading history -> NEVER touches scrollTop!
        val openInHistory = planner.plan(nextBottomDp = 420f, currentlyAtBottom = false)
        assertNotNull(openInHistory)
        assertFalse(openInHistory!!.pinToBottom)
        assertEquals(0f, openInHistory.scrollDeltaDp, 1e-4f)
        assertEquals(0f, planner.appliedLiftDp, 1e-4f)

        // Closing while reading history -> NEVER yanks reader!
        val closeInHistory = planner.plan(nextBottomDp = 100f, currentlyAtBottom = false)
        assertNotNull(closeInHistory)
        assertFalse(closeInHistory!!.pinToBottom)
        assertEquals(0f, closeInHistory.scrollDeltaDp, 1e-4f)

        // Invariant 3: Opened at bottom (lifted), then user manually scrolls up into history ->
        // closing keyboard MUST NOT snap the reader back down!
        planner.plan(nextBottomDp = 420f, currentlyAtBottom = true)
        assertEquals(320f, planner.appliedLiftDp, 1e-4f)
        planner.onUserScrolledAwayFromBottom()
        assertEquals(0f, planner.appliedLiftDp, 1e-4f)
        val closeAfterManualScroll = planner.plan(nextBottomDp = 100f, currentlyAtBottom = false)
        assertNotNull(closeAfterManualScroll)
        assertFalse(closeAfterManualScroll!!.pinToBottom)
        assertEquals(0f, closeAfterManualScroll.scrollDeltaDp, 1e-4f)
    }

    @Test
    fun imeGlideEnginePreExpandsOnStartGlidesFrameByFrameAndDefersShrinkOnClose() {
        val d = 2.625f // 420dpi phone
        val engine = WebViewImeGlideEngine(initialBottomDp = 92f)
        engine.reset(92f, d)

        // Frame 0: IME opening from 92dp -> predicted 440dp while at bottom (`scrollY = 10000px`).
        val openStart = engine.onImeAnimationStart(
            opening = true,
            currentBottomPx = 92f * d,
            predictedTargetBottomDp = 440f,
            currentScrollYPx = 10_000,
            atBottom = true,
            density = d,
        )
        assertEquals(440f, openStart.setCssBottomDp!!, 1e-3f)
        assertTrue(openStart.suppressScrollIntentMs!! >= 500L)

        // Mid-glide 120Hz frames: NO extra CSS updates, synchronous `scrollToYPx` glides monotonically!
        val frame1 = engine.onLiveBottomPxChanged(192f * d, currentScrollYPx = 10_000, atBottom = true, density = d)!!
        assertNull("Opening progress must NOT thrash CSS inset", frame1.setCssBottomDp)
        assertEquals((10_000 + 100f * d).toInt(), frame1.scrollToYPx)

        val frame2 = engine.onLiveBottomPxChanged(392f * d, currentScrollYPx = frame1.scrollToYPx!!, atBottom = true, density = d)!!
        assertNull(frame2.setCssBottomDp)
        assertEquals((10_000 + 300f * d).toInt(), frame2.scrollToYPx)

        val openEnd = engine.onImeAnimationEnd(430f * d, currentScrollYPx = frame2.scrollToYPx!!, atBottom = true, density = d)
        assertEquals(430f, openEnd.setCssBottomDp!!, 1e-3f)
        assertTrue(openEnd.pinToBottom)
        val peakScrollY = (10_000 + 338f * d).toInt()

        // Now close IME (`430dp -> 92dp`): MUST DEFER CSS shrink until `onImeAnimationEnd`!
        val closeStart = engine.onImeAnimationStart(
            opening = false,
            currentBottomPx = 430f * d,
            predictedTargetBottomDp = 92f,
            currentScrollYPx = peakScrollY,
            atBottom = true,
            density = d,
        )
        assertNull("Closing MUST defer CSS shrink to avoid clamp teleport!", closeStart.setCssBottomDp)

        val closeMid = engine.onLiveBottomPxChanged(230f * d, currentScrollYPx = peakScrollY, atBottom = true, density = d)!!
        assertNull("Mid-close MUST keep old large CSS inset", closeMid.setCssBottomDp)
        assertEquals((peakScrollY - 200f * d).toInt(), closeMid.scrollToYPx)

        val closeEnd = engine.onImeAnimationEnd(92f * d, currentScrollYPx = 10_000, atBottom = true, density = d)
        assertEquals("Deferred CSS shrink commits cleanly onEnd", 92f, closeEnd.setCssBottomDp!!, 1e-3f)
        assertEquals(0f, engine.appliedLiftPx, 1e-3f)
    }

    @Test
    fun imeGlideEngineNeverMovesHistoryAndHonorsManualDragBreak() {
        val d = 2.0f
        val engine = WebViewImeGlideEngine(initialBottomDp = 92f)
        engine.reset(92f, d)

        // Reading history (`atBottom = false`) -> IME open & close NEVER call scrollToYPx!
        engine.onImeAnimationStart(true, 92f * d, 400f, currentScrollYPx = 3000, atBottom = false, density = d)
        val openMid = engine.onLiveBottomPxChanged(250f * d, currentScrollYPx = 3000, atBottom = false, density = d)!!
        assertNull(openMid.scrollToYPx)
        val openEnd = engine.onImeAnimationEnd(400f * d, currentScrollYPx = 3000, atBottom = false, density = d)
        assertFalse(openEnd.pinToBottom)
        assertEquals(0f, engine.appliedLiftPx, 1e-3f)

        engine.onImeAnimationStart(false, 400f * d, 92f, currentScrollYPx = 3000, atBottom = false, density = d)
        val closeMid = engine.onLiveBottomPxChanged(200f * d, currentScrollYPx = 3000, atBottom = false, density = d)!!
        assertNull(closeMid.scrollToYPx)
        val closeEnd = engine.onImeAnimationEnd(92f * d, currentScrollYPx = 3000, atBottom = false, density = d)
        assertFalse(closeEnd.pinToBottom)

        // Opened at bottom (lifted), THEN user touches/drags WebView -> closing MUST NOT yank back!
        engine.onImeAnimationStart(true, 92f * d, 400f, currentScrollYPx = 9000, atBottom = true, density = d)
        engine.onLiveBottomPxChanged(400f * d, currentScrollYPx = 9000, atBottom = true, density = d)
        engine.onImeAnimationEnd(400f * d, currentScrollYPx = (9000 + 308f * d).toInt(), atBottom = true, density = d)
        assertTrue(engine.appliedLiftPx > 500f)

        engine.onUserTouchedOrLeftBottom()
        assertEquals(0f, engine.appliedLiftPx, 1e-3f)

        engine.onImeAnimationStart(false, 400f * d, 92f, currentScrollYPx = 5000, atBottom = false, density = d)
        val closeMidAfterDrag = engine.onLiveBottomPxChanged(200f * d, currentScrollYPx = 5000, atBottom = false, density = d)!!
        assertNull("After manual drag, closing IME must never pull reader back", closeMidAfterDrag.scrollToYPx)
    }

    @Test
    fun imeGlideEnginePromotesInFlightComposerMorphWithoutResidualSnap() {
        val d = 2.0f
        val engine = WebViewImeGlideEngine(initialBottomDp = 93f)
        engine.reset(93f, d)

        // Frame 1: Composer starts morphing 93dp -> 105dp BEFORE IME `onStart` arrives.
        val morphStep = engine.onLiveBottomPxChanged(105f * d, currentScrollYPx = 26_322, atBottom = true, density = d)!!
        assertEquals(105f, morphStep.setCssBottomDp!!, 1e-3f)
        assertEquals(26_346, morphStep.scrollToYPx)

        // Frame 2: Composer already grew to 115dp while `scrollY` is still at 26_346 when IME `onStart` fires.
        // Promoting the in-flight non-IME opening glide preserves the pre-morph baseline (93dp / 26_322).
        val imeStart = engine.onImeAnimationStart(
            opening = true,
            currentBottomPx = 115f * d,
            predictedTargetBottomDp = 490f,
            currentScrollYPx = 26_346,
            atBottom = true,
            density = d,
        )
        assertEquals(490f, imeStart.setCssBottomDp!!, 1e-3f)

        // Final progress tick at 485dp lands at 26_322 + (485 - 93) * 2 = 27_106 (0px residual snap!).
        val finalTick = engine.onLiveBottomPxChanged(485f * d, currentScrollYPx = 27_080, atBottom = true, density = d)!!
        assertEquals(27_106, finalTick.scrollToYPx)
    }

    @Test
    fun imeGlideEngineTwoStageOemImeResizeAndWatchdogSettleNeverDoubleCountOrStick() {
        val d = 3.0f // 1080x2400 phone (360x800dp)
        val engine = WebViewImeGlideEngine(initialBottomDp = 88f)
        engine.reset(88f, d)

        // Stage 1: IME opens (`310dp` keyboard + `10dp` gap + `112dp` expanded composer = `432dp`).
        val stage1Start = engine.onImeAnimationStart(
            opening = true,
            currentBottomPx = 88f * d,
            predictedTargetBottomDp = 432f,
            currentScrollYPx = 12_000,
            atBottom = true,
            density = d,
        )
        assertEquals(432f, stage1Start.setCssBottomDp!!, 1e-3f)
        assertTrue(engine.isImeAnimating)

        // Stage 2: OEM Chinese IME expands candidate toolbar by +35dp (`467dp` total) BEFORE Stage 1 onEnd.
        // Because bar height is measured strictly inside `.imeAwareBottomPadding()` (`112dp`),
        // predicted target is `467dp` (NEVER `345 + 432 = 777dp`!).
        val stage2Start = engine.onImeAnimationStart(
            opening = true,
            currentBottomPx = 432f * d,
            predictedTargetBottomDp = 467f,
            currentScrollYPx = (12_000 + 344f * d).toInt(),
            atBottom = true,
            density = d,
        )
        assertEquals(467f, stage2Start.setCssBottomDp!!, 1e-3f)
        assertEquals(467f, engine.committedCssBottomDp, 1e-3f)

        // If an OEM drops `onEnd`, watchdog invokes `onImeAnimationEnd` with real measured height (`467dp`),
        // clearing `isImeAnimating` and pinning cleanly at the bottom.
        val settled = engine.onImeAnimationEnd(
            finalBottomPx = 467f * d,
            currentScrollYPx = (12_000 + 379f * d).toInt(),
            atBottom = true,
            density = d,
        )
        assertFalse(engine.isImeAnimating)
        assertTrue(settled.pinToBottom)
        assertEquals(467f, engine.committedCssBottomDp, 1e-3f)
    }

    @Test
    fun shortConversationNeverInflatesAppliedLiftAndDoesNotJumpOnClose() {
        val d = 3.0f
        val engine = WebViewImeGlideEngine(initialBottomDp = 92f)
        engine.reset(92f, d)

        // Short thread (`scrollY == 0` throughout because content fits above keyboard):
        // opening +338dp (1014px) keyboard yields `actualGainPx == 0`, so `appliedLiftPx` stays 0!
        engine.onImeAnimationStart(true, 92f * d, 430f, currentScrollYPx = 0, atBottom = true, density = d)
        engine.onLiveBottomPxChanged(260f * d, currentScrollYPx = 0, atBottom = true, density = d)
        engine.onImeAnimationEnd(430f * d, currentScrollYPx = 0, atBottom = true, density = d)
        assertEquals("Short thread with 0 scroll gain must NOT accumulate phantom lift", 0f, engine.appliedLiftPx, 1e-3f)

        // Closing keyboard later (even if content grew slightly) must not retract phantom ~900px lift.
        engine.onImeAnimationStart(false, 430f * d, 92f, currentScrollYPx = 120, atBottom = true, density = d)
        val closeMid = engine.onLiveBottomPxChanged(200f * d, currentScrollYPx = 120, atBottom = true, density = d)!!
        assertNull("With 0 applied lift, close must not yank short thread upward", closeMid.scrollToYPx)

        // Semi-short thread: keyboard could only lift by 150px out of 1014px expected.
        engine.reset(92f, d)
        engine.onImeAnimationStart(true, 92f * d, 430f, currentScrollYPx = 0, atBottom = true, density = d)
        engine.onLiveBottomPxChanged(430f * d, currentScrollYPx = 150, atBottom = true, density = d)
        engine.onImeAnimationEnd(430f * d, currentScrollYPx = 150, atBottom = true, density = d)
        assertEquals(150f, engine.appliedLiftPx, 1e-3f)

        // Closing retracts at most 150px back to 0 (never negative or over-retracted).
        engine.onImeAnimationStart(false, 430f * d, 92f, currentScrollYPx = 150, atBottom = true, density = d)
        val semiCloseMid = engine.onLiveBottomPxChanged(200f * d, currentScrollYPx = 150, atBottom = true, density = d)!!
        assertEquals(0, semiCloseMid.scrollToYPx)
    }

    @Test
    fun forcePinToBottomOnSendLandsAtBottomEvenWhenReaderStartedInHistory() {
        val d = 2.625f
        val engine = WebViewImeGlideEngine(initialBottomDp = 92f)
        engine.reset(92f, d)

        // Reader opened keyboard while scrolled up (`atBottom = false`, `appliedLiftPx = 0`), then
        // tapped Send (`forcePinToBottom = true`) while keyboard dismissed.
        engine.onImeAnimationStart(false, 430f * d, 92f, currentScrollYPx = 4000, atBottom = false, density = d)
        val closeEnd = engine.onImeAnimationEnd(
            finalBottomPx = 92f * d,
            currentScrollYPx = 4000,
            atBottom = false,
            density = d,
            forcePinToBottom = true,
        )
        assertTrue("Sending a message MUST pin to bottom when keyboard settles", closeEnd.pinToBottom)
        assertEquals(92f, closeEnd.setCssBottomDp!!, 1e-3f)
    }
}
