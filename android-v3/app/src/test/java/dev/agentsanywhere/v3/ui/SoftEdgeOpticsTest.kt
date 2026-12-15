package dev.agentsanywhere.v3.ui

import org.junit.Assert.assertEquals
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
}
