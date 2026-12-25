package dev.anywherelabs.uikit

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SidebarDrawerPhysicsTest {
    private val revealPx = 900f
    private val flingThreshold = 1080f // 360dp/s @ 3x density

    @Test
    fun fastRightFlickOpensEvenWithShortTravel() {
        assertTrue(
            "Fast flick right after only 12% drag must open without bouncing back",
            resolveDrawerTarget(
                progress = 0.12f,
                velocityPxPerSec = 1_450f,
                revealPx = revealPx,
                flingThresholdPxPerSec = flingThreshold,
                wasOpen = false,
                cancelled = false,
            ),
        )
    }

    @Test
    fun fastLeftFlickClosesEvenWithShortTravel() {
        assertFalse(
            "Fast flick left after only 12% drag (progress=0.88) must close without bouncing back",
            resolveDrawerTarget(
                progress = 0.88f,
                velocityPxPerSec = -1_450f,
                revealPx = revealPx,
                flingThresholdPxPerSec = flingThreshold,
                wasOpen = true,
                cancelled = false,
            ),
        )
    }

    @Test
    fun slowDragUsesDirectionalThresholdWithMomentum() {
        // Opening slowly: past 38% opens, below 38% stays closed
        assertTrue(
            resolveDrawerTarget(0.42f, 0f, revealPx, flingThreshold, wasOpen = false, cancelled = false),
        )
        assertFalse(
            resolveDrawerTarget(0.30f, 0f, revealPx, flingThreshold, wasOpen = false, cancelled = false),
        )

        // Closing slowly: dragged below 62% closes, barely nudged stays open
        assertFalse(
            resolveDrawerTarget(0.58f, 0f, revealPx, flingThreshold, wasOpen = true, cancelled = false),
        )
        assertTrue(
            resolveDrawerTarget(0.75f, 0f, revealPx, flingThreshold, wasOpen = true, cancelled = false),
        )
    }

    @Test
    fun cancelledGestureSettlesToNearestHalf() {
        assertFalse(resolveDrawerTarget(0.49f, 2_000f, revealPx, flingThreshold, wasOpen = false, cancelled = true))
        assertTrue(resolveDrawerTarget(0.51f, -2_000f, revealPx, flingThreshold, wasOpen = true, cancelled = true))
    }

    @Test
    fun effectiveVelocityRecoversFastShortFlickWhenTrackerUnderReportsOrFlips() {
        val vOpen = computeEffectiveDrawerVelocity(
            trackerVelPxPerSec = 0f,
            recentDxPx = 210f,
            recentDtMs = 65L,
            totalDxPx = 210f,
            totalDtMs = 65L,
        )
        assertTrue("Expected fast right flick velocity > 2500 px/s, got $vOpen", vOpen > 2500f)
        assertTrue(
            resolveDrawerTarget(0.20f, vOpen, revealPx, flingThreshold, wasOpen = false, cancelled = false),
        )

        val vClose = computeEffectiveDrawerVelocity(
            trackerVelPxPerSec = 180f,
            recentDxPx = -220f,
            recentDtMs = 70L,
            totalDxPx = -220f,
            totalDtMs = 70L,
        )
        assertTrue("Expected fast left flick velocity < -2500 px/s, got $vClose", vClose < -2500f)
        assertFalse(
            resolveDrawerTarget(0.80f, vClose, revealPx, flingThreshold, wasOpen = true, cancelled = false),
        )

        val vReverse = computeEffectiveDrawerVelocity(
            trackerVelPxPerSec = -1100f,
            recentDxPx = -90f,
            recentDtMs = 80L,
            totalDxPx = 160f,
            totalDtMs = 300L,
        )
        assertTrue("Expected intentional pullback to remain negative, got $vReverse", vReverse < -900f)
    }

    @Test
    fun edgeOpenYieldsToHorizontallyScrolledTableAndRestoresWhenUnlocked() {
        val slop = 24f

        // Compact edge width covers the 44dp system-back exclusion band while staying narrower than legacy 72dp.
        assertTrue(SidebarDrawerGesturePolicy.compactEdgeWidth >= UIKitMetrics.sidebarEdgeActivationWidth)
        assertTrue(SidebarDrawerGesturePolicy.compactEdgeWidth < 72.dp)

        // Edge hit-test enforces gestureEnabled and edge width bounds.
        assertTrue(SidebarDrawerGesturePolicy.canStartEdgeOpen(gestureEnabled = true, downX = 48f, edgeWidthPx = 144f))
        assertFalse(SidebarDrawerGesturePolicy.canStartEdgeOpen(gestureEnabled = true, downX = 160f, edgeWidthPx = 144f))
        assertFalse(SidebarDrawerGesturePolicy.canStartEdgeOpen(gestureEnabled = false, downX = 20f, edgeWidthPx = 144f))

        // Right-swipe while WebView reports `chrome.gesture_lock: horizontal=true` MUST yield to table scroll-back.
        assertFalse(
            SidebarDrawerGesturePolicy.shouldClaimEdgeOpenDrag(
                totalDx = 80f,
                totalDy = 6f,
                touchSlop = slop,
                horizontalScrollLocked = true,
            ),
        )

        // Once table is back at column 1 (`horizontalScrollLocked = false`), right-swipe opens the drawer normally.
        assertTrue(
            SidebarDrawerGesturePolicy.shouldClaimEdgeOpenDrag(
                totalDx = 80f,
                totalDy = 6f,
                touchSlop = slop,
                horizontalScrollLocked = false,
            ),
        )

        // Left-swipe (scrolling right into wider columns), vertical scroll, or sub-slop moves never claim drawer.
        assertFalse(
            SidebarDrawerGesturePolicy.shouldClaimEdgeOpenDrag(
                totalDx = -80f,
                totalDy = 4f,
                touchSlop = slop,
                horizontalScrollLocked = false,
            ),
        )
        assertFalse(
            SidebarDrawerGesturePolicy.shouldClaimEdgeOpenDrag(
                totalDx = 40f,
                totalDy = 60f,
                touchSlop = slop,
                horizontalScrollLocked = false,
            ),
        )
        assertFalse(
            SidebarDrawerGesturePolicy.shouldClaimEdgeOpenDrag(
                totalDx = 12f,
                totalDy = 0f,
                touchSlop = slop,
                horizontalScrollLocked = false,
            ),
        )
    }

    @Test
    fun backPressOpensClosedSidebarThenClosesWithExitArmThenPassesThrough() {
        val t0 = 10_000L

        // 1. Sidebar closed, not armed -> intercept & open sidebar.
        assertTrue(
            shouldInterceptSidebarBack(
                sidebarOpen = false,
                openSidebarOnBack = true,
                backAllowed = true,
                nowMs = t0,
                exitArmedUntilMs = 0L,
            ),
        )
        val first = resolveSidebarBackPress(
            sidebarOpen = false,
            openSidebarOnBack = true,
            nowMs = t0,
            exitArmedUntilMs = 0L,
        )
        assertEquals(SidebarBackAction.OPEN_SIDEBAR, first.action)
        assertEquals(0L, first.nextExitArmedUntilMs)
        assertFalse(first.showExitHint)

        // 2. Sidebar open -> intercept, close sidebar, arm 2s exit window, show hint toast.
        val t1 = t0 + 350L
        assertTrue(
            shouldInterceptSidebarBack(
                sidebarOpen = true,
                openSidebarOnBack = true,
                backAllowed = true,
                nowMs = t1,
                exitArmedUntilMs = 0L,
            ),
        )
        val second = resolveSidebarBackPress(
            sidebarOpen = true,
            openSidebarOnBack = true,
            nowMs = t1,
            exitArmedUntilMs = 0L,
        )
        assertEquals(SidebarBackAction.CLOSE_SIDEBAR_AND_ARM_EXIT, second.action)
        assertEquals(t1 + DEFAULT_SIDEBAR_EXIT_ARM_MS, second.nextExitArmedUntilMs)
        assertTrue(second.showExitHint)

        // 3. Sidebar closed & within 2s exit window -> do NOT intercept (pass through to system exit).
        val t2 = t1 + 800L
        assertTrue(isSidebarExitArmed(nowMs = t2, exitArmedUntilMs = second.nextExitArmedUntilMs))
        assertFalse(
            shouldInterceptSidebarBack(
                sidebarOpen = false,
                openSidebarOnBack = true,
                backAllowed = true,
                nowMs = t2,
                exitArmedUntilMs = second.nextExitArmedUntilMs,
            ),
        )
        val third = resolveSidebarBackPress(
            sidebarOpen = false,
            openSidebarOnBack = true,
            nowMs = t2,
            exitArmedUntilMs = second.nextExitArmedUntilMs,
        )
        assertEquals(SidebarBackAction.PASS_THROUGH, third.action)
        assertFalse(third.showExitHint)

        // 4. After 2s window expires -> intercept again and reopen sidebar on Back.
        val tExpired = second.nextExitArmedUntilMs
        assertFalse(isSidebarExitArmed(nowMs = tExpired, exitArmedUntilMs = second.nextExitArmedUntilMs))
        assertTrue(
            shouldInterceptSidebarBack(
                sidebarOpen = false,
                openSidebarOnBack = true,
                backAllowed = true,
                nowMs = tExpired,
                exitArmedUntilMs = second.nextExitArmedUntilMs,
            ),
        )
        val afterExpiry = resolveSidebarBackPress(
            sidebarOpen = false,
            openSidebarOnBack = true,
            nowMs = tExpired,
            exitArmedUntilMs = second.nextExitArmedUntilMs,
        )
        assertEquals(SidebarBackAction.OPEN_SIDEBAR, afterExpiry.action)
    }

    @Test
    fun backPressRespectsDisabledFeatureAndBlockedStates() {
        // When openSidebarOnBack is false (default for non-workspace hosts), closed sidebar never intercepts;
        // open sidebar closes without arming an exit hint.
        assertFalse(
            shouldInterceptSidebarBack(
                sidebarOpen = false,
                openSidebarOnBack = false,
                backAllowed = true,
                nowMs = 5_000L,
                exitArmedUntilMs = 0L,
            ),
        )
        assertTrue(
            shouldInterceptSidebarBack(
                sidebarOpen = true,
                openSidebarOnBack = false,
                backAllowed = true,
                nowMs = 5_000L,
                exitArmedUntilMs = 0L,
            ),
        )
        val legacyClose = resolveSidebarBackPress(
            sidebarOpen = true,
            openSidebarOnBack = false,
            nowMs = 5_000L,
            exitArmedUntilMs = 0L,
        )
        assertEquals(SidebarBackAction.CLOSE_SIDEBAR_AND_ARM_EXIT, legacyClose.action)
        assertEquals(0L, legacyClose.nextExitArmedUntilMs)
        assertFalse(legacyClose.showExitHint)

        // When backAllowed is false (e.g. WebView modal open), closed sidebar does NOT intercept Back.
        assertFalse(
            shouldInterceptSidebarBack(
                sidebarOpen = false,
                openSidebarOnBack = true,
                backAllowed = false,
                nowMs = 5_000L,
                exitArmedUntilMs = 0L,
            ),
        )
        // But if the sidebar itself is open, Back still closes it cleanly.
        assertTrue(
            shouldInterceptSidebarBack(
                sidebarOpen = true,
                openSidebarOnBack = true,
                backAllowed = false,
                nowMs = 5_000L,
                exitArmedUntilMs = 0L,
            ),
        )
    }
}
