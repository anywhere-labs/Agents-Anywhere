package dev.anywherelabs.uikit

import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SoftEdgeOpticsTest {

    @Test
    fun safeAreaHoldsFlatPlateauAndTransitionsSmoothlyAcrossBarPlus40Dp() {
        val safePx = 96f
        val heightPx = 360f // e.g. 32dp safe + 56dp bar + 40dp skirt @ 3x

        // TopEdge: [0, safePx] maps strictly to u = 0; bottom maps strictly to u = 1
        assertEquals(0f, IOSSoftEdge.normalizedTransitionU(0f, heightPx, safePx, fromBottom = false), 1e-5f)
        assertEquals(0f, IOSSoftEdge.normalizedTransitionU(safePx, heightPx, safePx, fromBottom = false), 1e-5f)
        assertEquals(0.5f, IOSSoftEdge.normalizedTransitionU(safePx + (heightPx - safePx) * 0.5f, heightPx, safePx, fromBottom = false), 1e-4f)
        assertEquals(1f, IOSSoftEdge.normalizedTransitionU(heightPx, heightPx, safePx, fromBottom = false), 1e-5f)

        // BottomEdge mirror: [heightPx - safePx, heightPx] maps strictly to u = 0; top maps strictly to u = 1
        assertEquals(0f, IOSSoftEdge.normalizedTransitionU(heightPx, heightPx, safePx, fromBottom = true), 1e-5f)
        assertEquals(0f, IOSSoftEdge.normalizedTransitionU(heightPx - safePx, heightPx, safePx, fromBottom = true), 1e-5f)
        assertEquals(1f, IOSSoftEdge.normalizedTransitionU(0f, heightPx, safePx, fromBottom = true), 1e-5f)
    }

    @Test
    fun ios27SoftEdgeMatchesCalibratedScrimAndDualScaleBlurWeights() {
        // Peak at u = 0 (never an 88% opaque slab!)
        assertEquals(0.45f, IOSSoftEdge.scrimAlpha(0f, dark = false), 1e-4f)
        assertEquals(0.56f, IOSSoftEdge.scrimAlpha(0f, dark = true), 1e-4f)
        assertEquals(1.00f, IOSSoftEdge.coreMaskAlpha(0f), 1e-4f)
        assertEquals(0.66f, IOSSoftEdge.haloMaskAlpha(0f, dark = false), 1e-4f)
        assertEquals(0.52f, IOSSoftEdge.haloMaskAlpha(0f, dark = true), 1e-4f)

        // S-curve shoulder at u = 0.10 stays gently near peak (zero slope at u = 0)
        assertTrue(IOSSoftEdge.scrimAlpha(0.10f, dark = false) in 0.435f..0.448f)
        assertTrue(IOSSoftEdge.scrimAlpha(0.10f, dark = true) in 0.540f..0.556f)

        // Exact zero at inner end u = 1.0 (zero seam)
        assertEquals(0f, IOSSoftEdge.scrimAlpha(1f, dark = false), 1e-5f)
        assertEquals(0f, IOSSoftEdge.scrimAlpha(1f, dark = true), 1e-5f)
        assertEquals(0f, IOSSoftEdge.coreMaskAlpha(1f), 1e-5f)
        assertEquals(0f, IOSSoftEdge.haloMaskAlpha(1f, dark = false), 1e-5f)
        assertEquals(0f, IOSSoftEdge.haloMaskAlpha(1f, dark = true), 1e-5f)
    }

    @Test
    fun edgeOverlayBandTracksStructuralChangesWithoutSteadyScrollChurn() {
        val band = EdgeOverlayBand()
        assertFalse(band.active)
        assertEquals(0L, band.revision)

        val scrim1 = Brush.verticalGradient(listOf(Color.Black, Color.Transparent), startY = 0f, endY = 240f)
        band.update(
            coreLayer = null,
            haloLayer = null,
            corePadTopHalfPx = 0f,
            haloPadTopQuarterPx = 0f,
            scrimBrush = scrim1,
            edgeLeftInStagePx = 0f,
            edgeTopInStagePx = 0f,
            edgeWidthPx = 1080f,
            edgeHeightPx = 240f,
            visibilityAlpha = 1f,
        )
        assertTrue(band.active)
        assertEquals(1L, band.revision)

        // Identical steady-scroll update MUST NOT churn revision (zero extra Draw-phase invalidations).
        band.update(
            coreLayer = null,
            haloLayer = null,
            corePadTopHalfPx = 0f,
            haloPadTopQuarterPx = 0f,
            scrimBrush = scrim1,
            edgeLeftInStagePx = 0f,
            edgeTopInStagePx = 0f,
            edgeWidthPx = 1080f,
            edgeHeightPx = 240f,
            visibilityAlpha = 1f,
        )
        assertEquals(1L, band.revision)

        // Geometry or position change (e.g. split-pane sidebar toggle / resize) invalidates once.
        band.update(
            coreLayer = null,
            haloLayer = null,
            corePadTopHalfPx = 0f,
            haloPadTopQuarterPx = 0f,
            scrimBrush = scrim1,
            edgeLeftInStagePx = 624f,
            edgeTopInStagePx = 0f,
            edgeWidthPx = 1936f,
            edgeHeightPx = 240f,
            visibilityAlpha = 1f,
        )
        assertEquals(2L, band.revision)

        // Turning off soft edge clears cleanly and bumps revision once; redundant clear is a no-op.
        band.clear()
        assertFalse(band.active)
        assertEquals(3L, band.revision)
        band.clear()
        assertEquals(3L, band.revision)
    }

    @Test
    fun sidebarTopSoftEdgeEndsStrictlyAboveFirstRowAtAllStatusBarHeights() {
        for (statusTop in listOf(0f, 24f, 32f, 44f, 60f)) {
            val firstRowTop = SidebarEdgePolicy.topHeaderHeightDp(statusTop)
            val edgeHeight = SidebarEdgePolicy.topSoftEdgeHeightDp(statusTop)
            val safeInset = SidebarEdgePolicy.topSoftEdgeSafeInsetDp(statusTop)

            assertTrue(
                "topSoftEdgeHeight ($edgeHeight) must stay strictly above firstRowTop ($firstRowTop) for statusTop=$statusTop",
                edgeHeight <= firstRowTop - 1f + 1e-4f,
            )
            assertTrue("safeInset ($safeInset) must leave a smooth transition span inside edgeHeight ($edgeHeight)", safeInset <= edgeHeight - 12f + 1e-4f)
            assertTrue("safeInset must cover status bar and wordmark body", safeInset >= statusTop + 36f - 1e-4f)

            val uAtEdgeEnd = IOSSoftEdge.normalizedTransitionU(edgeHeight, edgeHeight, safeInset, fromBottom = false)
            assertEquals(1f, uAtEdgeEnd, 1e-5f)
            assertEquals(0f, IOSSoftEdge.coreMaskAlpha(uAtEdgeEnd), 1e-5f)
            assertEquals(0f, IOSSoftEdge.haloMaskAlpha(uAtEdgeEnd, dark = true), 1e-5f)
            assertEquals(0f, IOSSoftEdge.haloMaskAlpha(uAtEdgeEnd, dark = false), 1e-5f)
            assertEquals(0f, IOSSoftEdge.scrimAlpha(uAtEdgeEnd, dark = true), 1e-5f)
            assertEquals(0f, IOSSoftEdge.scrimAlpha(uAtEdgeEnd, dark = false), 1e-5f)
        }
    }

    @Test
    fun sidebarScrollActivationStaysZeroAtRestAndEngagesSmoothlyBeforeWordmark() {
        val density = 3f
        assertEquals(0f, SidebarEdgePolicy.scrollActivationAlpha(0, 0, density), 1e-5f)
        assertEquals(0.5f, SidebarEdgePolicy.scrollActivationAlpha(0, 18, density), 1e-4f)
        assertEquals(1f, SidebarEdgePolicy.scrollActivationAlpha(0, 36, density), 1e-5f)
        assertEquals(1f, SidebarEdgePolicy.scrollActivationAlpha(1, 0, density), 1e-5f)

        assertEquals(0f, SidebarEdgePolicy.blendedScrollActivationAlpha(0f, 1f, 0f), 1e-5f)
        assertEquals(0.5f, SidebarEdgePolicy.blendedScrollActivationAlpha(0f, 1f, 0.5f), 1e-5f)
        assertEquals(1f, SidebarEdgePolicy.blendedScrollActivationAlpha(0f, 1f, 1f), 1e-5f)
    }
}
