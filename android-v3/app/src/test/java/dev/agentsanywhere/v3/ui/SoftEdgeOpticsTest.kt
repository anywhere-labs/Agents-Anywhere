package dev.agentsanywhere.v3.ui

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.GraphicsLayerScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.unit.Density
import com.kyant.backdrop.Backdrop
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SoftEdgeOpticsTest {

    private class FakeBackdrop : Backdrop {
        override val isCoordinatesDependent: Boolean = false
        override fun DrawScope.drawBackdrop(
            density: Density,
            coordinates: LayoutCoordinates?,
            layerBlock: (GraphicsLayerScope.() -> Unit)?,
        ) = Unit
    }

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
    fun softEdgeBackdropTracksStructuralChangesWithoutSteadyScrollChurn() {
        val composite = SoftEdgeBackdrop(FakeBackdrop())
        assertFalse(composite.isActive)
        assertEquals(0, composite.currentRevision)

        val scrim1 = Brush.verticalGradient(listOf(Color.Black, Color.Transparent), startY = 0f, endY = 240f)
        composite.update(
            coreLayer = null,
            haloLayer = null,
            coreScale = IOSSoftEdge.CORE_SCALE,
            haloScale = IOSSoftEdge.HALO_SCALE,
            corePadTop = 0f,
            haloPadTop = 0f,
            scrim = scrim1,
            edgeCoords = null,
            edgePosInRoot = Offset(0f, 0f),
            edgeWidthPx = 1080f,
            edgeHeightPx = 240f,
        )
        assertTrue(composite.isActive)
        assertEquals(1, composite.currentRevision)

        // Identical steady-scroll update MUST NOT churn revision (zero extra Draw-phase invalidations).
        composite.update(
            coreLayer = null,
            haloLayer = null,
            coreScale = IOSSoftEdge.CORE_SCALE,
            haloScale = IOSSoftEdge.HALO_SCALE,
            corePadTop = 0f,
            haloPadTop = 0f,
            scrim = scrim1,
            edgeCoords = null,
            edgePosInRoot = Offset(0f, 0f),
            edgeWidthPx = 1080f,
            edgeHeightPx = 240f,
        )
        assertEquals(1, composite.currentRevision)

        // Geometry or position change (e.g. split-pane sidebar toggle / resize) invalidates once.
        composite.update(
            coreLayer = null,
            haloLayer = null,
            coreScale = IOSSoftEdge.CORE_SCALE,
            haloScale = IOSSoftEdge.HALO_SCALE,
            corePadTop = 0f,
            haloPadTop = 0f,
            scrim = scrim1,
            edgeCoords = null,
            edgePosInRoot = Offset(624f, 0f),
            edgeWidthPx = 1936f,
            edgeHeightPx = 240f,
        )
        assertEquals(2, composite.currentRevision)

        // Turning off soft edge clears cleanly and bumps revision once; redundant clear is a no-op.
        composite.clear()
        assertFalse(composite.isActive)
        assertEquals(3, composite.currentRevision)
        composite.clear()
        assertEquals(3, composite.currentRevision)
    }

    @Test
    fun sidebarTopSoftEdgeEndsStrictlyAboveFirstRowAtAllStatusBarHeights() {
        for (statusTop in listOf(0f, 24f, 32f, 44f, 60f)) {
            val firstRowTop = SidebarEdgePolicy.topHeaderHeightDp(statusTop)
            val edgeHeight = SidebarEdgePolicy.topSoftEdgeHeightDp(statusTop)
            val safeInset = SidebarEdgePolicy.topSoftEdgeSafeInsetDp(statusTop)

            // Soft blur region must finish strictly above the first row (`+ 新对话` / `← 返回工作台`).
            assertTrue(
                "topSoftEdgeHeight ($edgeHeight) must stay strictly above firstRowTop ($firstRowTop) for statusTop=$statusTop",
                edgeHeight <= firstRowTop - 1f + 1e-4f,
            )
            assertTrue("safeInset ($safeInset) must leave a smooth transition span inside edgeHeight ($edgeHeight)", safeInset <= edgeHeight - 12f + 1e-4f)
            assertTrue("safeInset must cover status bar and wordmark body", safeInset >= statusTop + 36f - 1e-4f)

            // At the bottom edge of the soft region (above row 1), blur & scrim reach exact zero.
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
        // Resting at scrollY = 0: strictly 0 so drawer open & idle incur zero soft-edge blur work or bleed.
        assertEquals(0f, SidebarEdgePolicy.scrollActivationAlpha(0, 0, density), 1e-5f)
        // Mid-ramp at 6dp (18px @ 3x): 0.5
        assertEquals(0.5f, SidebarEdgePolicy.scrollActivationAlpha(0, 18, density), 1e-4f)
        // Fully active at 12dp (36px @ 3x), right as row 1 reaches the wordmark bottom.
        assertEquals(1f, SidebarEdgePolicy.scrollActivationAlpha(0, 36, density), 1e-5f)
        // Past item 0: always 1.0 even if offset resets.
        assertEquals(1f, SidebarEdgePolicy.scrollActivationAlpha(1, 0, density), 1e-5f)

        // Pane 1 <-> Pane 2 drill interpolation
        assertEquals(0f, SidebarEdgePolicy.blendedScrollActivationAlpha(0f, 1f, 0f), 1e-5f)
        assertEquals(0.5f, SidebarEdgePolicy.blendedScrollActivationAlpha(0f, 1f, 0.5f), 1e-5f)
        assertEquals(1f, SidebarEdgePolicy.blendedScrollActivationAlpha(0f, 1f, 1f), 1e-5f)
    }
}
