package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.bridge.SendFollowAction
import dev.agentsanywhere.v3.core.bridge.SendFollowBottomController
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SendFollowBottomControllerTest {

    @Test
    fun beginSendForecastsCollapsedBottomInsetUntilImeAndComposerSettle() {
        val ctrl = SendFollowBottomController()
        ctrl.beginSend(nowMs = 1_000L)

        assertTrue(ctrl.isFollowing(1_000L))
        assertTrue(ctrl.isCollapseForecastActive(1_000L))
        assertTrue(ctrl.shouldSuppressScrollToBottomButton(1_000L))

        // While the soft keyboard is physically visible / gliding closed (`imeVisible = true`),
        // keep the real measured height (`420dp`) so WebViewImeGlideEngine glides down from the
        // true IME baseline without dropping chat content behind the keyboard.
        assertEquals(
            420f,
            ctrl.effectiveBottomInsetDp(
                measuredChromeDp = 420f,
                restingCollapsedChromeDp = 96f,
                imeVisible = true,
                nowMs = 1_050L,
            ),
        )
        assertTrue(ctrl.isCollapseForecastActive(1_050L))

        // Once the keyboard has dismissed (`imeVisible = false`) while a multiline Composer is still
        // finishing its collapse (`168dp`), forecast directly to resting `96dp` in one pass.
        assertEquals(
            96f,
            ctrl.effectiveBottomInsetDp(
                measuredChromeDp = 168f,
                restingCollapsedChromeDp = 96f,
                imeVisible = false,
                nowMs = 1_200L,
            ),
        )
        assertTrue(ctrl.isCollapseForecastActive(1_200L))

        // Once keyboard has dismissed and composer settled back to resting 96dp, forecast clears
        // while the 2.2s content-growth follow window stays active for streaming bubbles.
        assertEquals(
            96f,
            ctrl.effectiveBottomInsetDp(
                measuredChromeDp = 96f,
                restingCollapsedChromeDp = 96f,
                imeVisible = false,
                nowMs = 1_300L,
            ),
        )
        assertFalse(ctrl.isCollapseForecastActive(1_300L))
        assertTrue(ctrl.isFollowing(1_300L))
    }

    @Test
    fun sendSuccessExtendsFollowWindowAndExpiryStopsCleanly() {
        val ctrl = SendFollowBottomController()
        ctrl.beginSend(nowMs = 10_000L) // deadline 12_200L
        assertTrue(ctrl.isFollowing(12_199L))

        // RPC completes at 11_800L -> extends follow window to 13_400L (+1.6s)
        ctrl.extendAfterSendSuccess(nowMs = 11_800L)
        assertTrue(ctrl.isFollowing(13_399L))
        assertFalse(ctrl.isFollowing(13_400L))
        assertFalse(ctrl.shouldSuppressScrollToBottomButton(13_400L))

        // Extending after window already expired does not revive follow
        ctrl.extendAfterSendSuccess(nowMs = 13_500L)
        assertFalse(ctrl.isFollowing(13_500L))
    }

    @Test
    fun growthFollowChoosesSmoothRetargetWithinRangeAndJumpWhenFar() {
        val ctrl = SendFollowBottomController()
        ctrl.beginSend(nowMs = 5_000L)

        // Already at bottom (<= 1px) -> no redundant scroll
        assertEquals(
            SendFollowAction.NONE,
            ctrl.planGrowthFollow(nowMs = 5_200L, isUserDragging = false, distanceToBottomPx = 0.5, viewportHeightPx = 800.0),
        )
        // Within 3.5 viewports (2800px) -> smooth retarget glide
        assertEquals(
            SendFollowAction.SMOOTH_RETARGET,
            ctrl.planGrowthFollow(nowMs = 5_200L, isUserDragging = false, distanceToBottomPx = 1_400.0, viewportHeightPx = 800.0),
        )
        // Far scrolled up (> 3.5 viewports) -> direct jump to bottom
        assertEquals(
            SendFollowAction.JUMP_TO_BOTTOM,
            ctrl.planGrowthFollow(nowMs = 5_200L, isUserDragging = false, distanceToBottomPx = 3_600.0, viewportHeightPx = 800.0),
        )
        // User touch/drag immediately cancels follow window
        assertEquals(
            SendFollowAction.NONE,
            ctrl.planGrowthFollow(nowMs = 5_250L, isUserDragging = true, distanceToBottomPx = 400.0, viewportHeightPx = 800.0),
        )
        assertFalse(ctrl.isFollowing(5_260L))
        assertFalse(ctrl.isCollapseForecastActive(5_260L))
    }

    @Test
    fun routeChangeAndFailureImmediatelyCancelFollowAndForecast() {
        val ctrl = SendFollowBottomController()
        ctrl.beginSend(nowMs = 2_000L)
        ctrl.onRouteChanged()
        assertFalse(ctrl.isFollowing(2_010L))
        assertFalse(ctrl.isCollapseForecastActive(2_010L))

        ctrl.beginSend(nowMs = 3_000L)
        ctrl.cancel()
        assertFalse(ctrl.isFollowing(3_010L))
        assertEquals(
            320f,
            ctrl.effectiveBottomInsetDp(
                measuredChromeDp = 320f,
                restingCollapsedChromeDp = 96f,
                imeVisible = true,
                nowMs = 3_010L,
            ),
        )
    }
}
