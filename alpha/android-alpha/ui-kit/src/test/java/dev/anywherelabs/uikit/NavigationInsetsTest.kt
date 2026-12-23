package dev.anywherelabs.uikit

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Verifies [NavigationPage] & [NavigationInsetsPolicy] single-source-of-truth inset geometry:
 * - No premature `measured = true` on Frame 0 before bars finish laying out (prevents 0dp WebView jumps).
 * - Top inset equals `max(safeTop, topBarHeight + bannerHeight)` and NEVER adds the 40dp soft-edge skirt.
 * - Hidden top bar still respects `safeTop` without double-deducting or zeroing safe area.
 */
class NavigationInsetsTest {

    @Test
    fun reportsUnmeasuredBeforeActiveBarsCompleteLayout() {
        val beforeTopBar = NavigationInsetsPolicy.compute(
            safeTop = 36.dp,
            safeBottom = 24.dp,
            hasTopBar = true,
            measuredTopBarHeight = 0.dp,
            hasBanner = false,
            measuredBannerHeight = 0.dp,
            hasBottomBar = false,
            measuredBottomBarHeight = 0.dp,
        )
        assertFalse(beforeTopBar.measured)
        assertEquals(36.dp, beforeTopBar.topContentInset)
        assertEquals(24.dp, beforeTopBar.bottomContentInset)

        val beforeBanner = NavigationInsetsPolicy.compute(
            safeTop = 36.dp,
            safeBottom = 24.dp,
            hasTopBar = true,
            measuredTopBarHeight = 96.dp,
            hasBanner = true,
            measuredBannerHeight = 0.dp,
            hasBottomBar = false,
            measuredBottomBarHeight = 0.dp,
        )
        assertFalse(beforeBanner.measured)
        assertEquals(96.dp, beforeBanner.topContentInset)
    }

    @Test
    fun includesTopBarAndBannerExactlyWithoutSoftEdgeSkirt() {
        val settled = NavigationInsetsPolicy.compute(
            safeTop = 36.dp,
            safeBottom = 24.dp,
            hasTopBar = true,
            measuredTopBarHeight = 96.dp,
            hasBanner = true,
            measuredBannerHeight = 44.dp,
            hasBottomBar = true,
            measuredBottomBarHeight = 76.dp,
        )
        assertTrue(settled.measured)
        assertEquals(96.dp, settled.topBarHeight)
        assertEquals(44.dp, settled.bannerHeight)
        assertEquals(140.dp, settled.topContentInset)
        assertEquals(76.dp, settled.bottomContentInset)
        assertEquals(36.dp, settled.safeTop)
        assertEquals(24.dp, settled.safeBottom)
    }

    @Test
    fun hiddenTopBarPreservesSafeTopAndIgnoresBanner() {
        val hidden = NavigationInsetsPolicy.compute(
            safeTop = 44.dp,
            safeBottom = 24.dp,
            hasTopBar = false,
            measuredTopBarHeight = 96.dp,
            hasBanner = true,
            measuredBannerHeight = 44.dp,
            hasBottomBar = false,
            measuredBottomBarHeight = 0.dp,
        )
        assertTrue(hidden.measured)
        assertEquals(0.dp, hidden.topBarHeight)
        assertEquals(0.dp, hidden.bannerHeight)
        assertEquals(44.dp, hidden.topContentInset)
        assertEquals(24.dp, hidden.bottomContentInset)
    }
}
