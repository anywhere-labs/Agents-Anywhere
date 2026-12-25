package dev.anywherelabs.uikit

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.sqrt

/**
 * Pure JVM tests for [RubberBandPhysics] and [UIKitRubberBandOverscrollEffect], verified against
 * empirical iOS 27.2 scroll/range resistance landmarks (`H = 320 / 640 / 750 pt`, settle timing,
 * inverse continuity on re-grab, and boundary-only remainder consumption for sheet compatibility).
 */
class RubberBandOverscrollTest {

    @Test
    fun forwardFormulaMatchesLabLandmarksAcrossViewportHeights() {
        // H = 640: d = 122 -> 60.7, d = 270 -> 120.7, d = 450 -> 178.3
        assertEquals(60.7f, RubberBandPhysics.offset(122f, 640f), 0.25f)
        assertEquals(120.7f, RubberBandPhysics.offset(270f, 640f), 0.25f)
        assertEquals(178.3f, RubberBandPhysics.offset(450f, 640f), 0.25f)

        // H = 320: d = 150 -> 65.6, d = 270 -> 101.3
        assertEquals(65.6f, RubberBandPhysics.offset(150f, 320f), 0.25f)
        assertEquals(101.3f, RubberBandPhysics.offset(270f, 320f), 0.25f)

        // H = 750: d = 270 -> 124.2
        assertEquals(124.2f, RubberBandPhysics.offset(270f, 750f), 0.25f)

        // Exact symmetry for bottom-edge negative pulls.
        assertEquals(-120.7f, RubberBandPhysics.offset(-270f, 640f), 0.25f)
    }

    @Test
    fun inverseReconstructsExactGestureDistanceForRegrabContinuity() {
        val heights = floatArrayOf(320f, 640f, 750f, 1920f)
        val distances = floatArrayOf(-450f, -270f, -45f, 0f, 45f, 270f, 450f)
        for (h in heights) {
            for (d in distances) {
                val b = RubberBandPhysics.offset(d, h)
                val recovered = RubberBandPhysics.inverseDistance(b, h)
                assertEquals("Inverse mismatch at H=$h, d=$d", d, recovered, 1e-2f)
                assertEquals("Round-trip offset mismatch at H=$h, d=$d", b, RubberBandPhysics.offset(recovered, h), 1e-3f)
            }
        }
    }

    @Test
    fun bounceSpringSettles120ptWithinOnePtNear526msWithoutCrossingZero() {
        val spec = UIKitMotion.overscrollBounceSpring
        val w = 2.0 * PI / spec.response
        val zeta = spec.dampingRatio.toDouble()
        assertTrue("Overscroll bounce spring must be critically or overdamped", zeta >= 1.0)
        val s = sqrt(zeta * zeta - 1.0)
        val r1 = -w * (zeta - s)
        val r2 = -w * (zeta + s)
        val c1 = -r2 / (r1 - r2)
        val c2 = 1.0 - c1

        var settleMs = -1
        for (ms in 0..800) {
            val t = ms / 1000.0
            val pos = 120.7 * (c1 * exp(r1 * t) + c2 * exp(r2 * t))
            assertTrue("Bounce must never cross zero (got $pos at ${ms}ms)", pos >= -1e-6)
            if (settleMs < 0 && pos <= 1.0) {
                settleMs = ms
            }
        }
        // Observed iOS 27.2 settle to <=1pt at H=640, d=270..450 is ~515..549ms.
        assertTrue("Expected settle <=1pt in 490..570ms, got ${settleMs}ms", settleMs in 490..570)
    }

    @Test
    fun flingVelocityStaysSmoothlyBoundedBelowViewportCap() {
        val h = 1920f // 640dp @ 3x
        val gentle = RubberBandPhysics.clampedFlingVelocity(3000f, h)
        val fast = RubberBandPhysics.clampedFlingVelocity(36000f, h)
        val gentlePeak = gentle * RubberBandPhysics.IMPULSE_PEAK_PER_VELOCITY
        val fastPeak = fast * RubberBandPhysics.IMPULSE_PEAK_PER_VELOCITY
        assertTrue("Fast fling should peak higher than gentle fling", fastPeak > gentlePeak)
        assertTrue("Even extreme fling peak stays under 28% viewport height", fastPeak < h * RubberBandPhysics.MAX_FLING_PEAK_FRACTION)
        assertEquals(-gentle, RubberBandPhysics.clampedFlingVelocity(-3000f, h), 1e-3f)
    }

    @Test
    fun effectOnlyConsumesBoundaryRemainderSoModalSheetNestedScrollWinsAtTop() {
        val effect = UIKitRubberBandOverscrollEffect()
        // Simulate pulling down at the top of a list inside ModalSheet:
        // performScroll (which includes ModalSheet.onPostScroll) consumes the full +100px pull.
        val consumed = effect.applyToScroll(
            delta = Offset(0f, 100f),
            source = NestedScrollSource.UserInput,
            performScroll = { available -> available }, // Sheet consumed 100%!
        )
        assertEquals(Offset(0f, 100f), consumed)
        assertFalse("Overscroll must stay inactive when sheet consumes top pull", effect.isInProgress)
    }

    @Test
    fun pullbackUnwindsOverscrollBeforeForwardingRemainderToInnerList() {
        val (consumed1, drag1) = RubberBandPhysics.consumePullBack(dragDistance = 100f, delta = -40f)
        assertEquals(-40f, consumed1, 1e-4f)
        assertEquals(60f, drag1, 1e-4f)

        // Pulling further than existing overscroll unwinds exact 60f and leaves -30f for the list.
        val (consumed2, drag2) = RubberBandPhysics.consumePullBack(dragDistance = 60f, delta = -90f)
        assertEquals(-60f, consumed2, 1e-4f)
        assertEquals(0f, drag2, 1e-4f)

        // Same-direction delta is never consumed during pre-scroll pullback.
        val (consumed3, drag3) = RubberBandPhysics.consumePullBack(dragDistance = 60f, delta = 25f)
        assertEquals(0f, consumed3, 1e-4f)
        assertEquals(60f, drag3, 1e-4f)
    }

    @Test
    fun factoryStructuralEqualityMatchesComposeContract() {
        assertEquals(UIKitRubberBandOverscrollFactory(0.55f), UIKitRubberBandOverscrollFactory(0.55f))
        assertEquals(UIKitRubberBandOverscrollFactory(0.55f).hashCode(), UIKitRubberBandOverscrollFactory(0.55f).hashCode())
    }

    @Test
    fun isolatedNestedScrollCapturesTopAndBottomBoundaryAndUnwindsBeforeListScrolls() {
        val effect = UIKitRubberBandOverscrollEffect()
        effect.setViewportHeightForTest(640f)
        val conn = effect.asIsolatedVerticalNestedScroll(kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined))

        // Pulling down at top boundary (`available.y = +270`) is fully consumed so ancestor ModalSheet never dismisses.
        val postConsumed = conn.onPostScroll(
            consumed = Offset.Zero,
            available = Offset(0f, 270f),
            source = NestedScrollSource.UserInput,
        )
        assertEquals(Offset(0f, 270f), postConsumed)
        assertTrue("Isolated overscroll must activate on top boundary pull", effect.isStretchedY)

        // Dragging back up unwinds the rubber band first during onPreScroll before list content scrolls.
        val pre1 = conn.onPreScroll(Offset(0f, -100f), NestedScrollSource.UserInput)
        assertEquals(Offset(0f, -100f), pre1)
        assertTrue("Remaining stretch should stay active until fully unwound", effect.isStretchedY)

        val pre2 = conn.onPreScroll(Offset(0f, -200f), NestedScrollSource.UserInput)
        assertEquals(Offset(0f, -170f), pre2)
        assertFalse("Overscroll should settle cleanly at zero once fully unwound", effect.isStretchedY)
    }
}
