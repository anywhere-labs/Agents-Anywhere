package dev.anywherelabs.uikit

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Verifies Draw-phase [SoftEdgeActivationMath] for [EdgeActivation.Always], [EdgeActivation.OnScroll],
 * and [EdgeActivation.Custom], including intensity scaling and boundary clamping.
 */
class SoftEdgeActivationTest {

    @Test
    fun alwaysActivationTracksClampedIntensity() {
        assertEquals(1f, SoftEdgeActivationMath.evaluate(EdgeActivation.Always, intensity = 1f, density = 3f), 0.0001f)
        assertEquals(0.65f, SoftEdgeActivationMath.evaluate(EdgeActivation.Always, intensity = 0.65f, density = 3f), 0.0001f)
        assertEquals(0f, SoftEdgeActivationMath.evaluate(EdgeActivation.Always, intensity = -0.5f, density = 3f), 0.0001f)
        assertEquals(1f, SoftEdgeActivationMath.evaluate(EdgeActivation.Always, intensity = 2.0f, density = 3f), 0.0001f)
    }

    @Test
    fun onScrollActivationRampsSmoothlyAcrossDistanceInPx() {
        var scrollPx = 0f
        val activation = EdgeActivation.OnScroll(scrollOffsetPx = { scrollPx }, distance = 12.dp)

        // Resting at top -> 0 alpha (allows zero-consumer backdrop bypass)
        assertEquals(0f, SoftEdgeActivationMath.evaluate(activation, intensity = 1f, density = 3f), 0.0001f)

        // Halfway through 12dp (= 36px at 3x) -> 0.5
        scrollPx = 18f
        assertEquals(0.5f, SoftEdgeActivationMath.evaluate(activation, intensity = 1f, density = 3f), 0.0001f)

        // Scaled by intensity = 0.8 -> 0.4
        assertEquals(0.4f, SoftEdgeActivationMath.evaluate(activation, intensity = 0.8f, density = 3f), 0.0001f)

        // Past full distance -> clamped at intensity
        scrollPx = 120f
        assertEquals(0.8f, SoftEdgeActivationMath.evaluate(activation, intensity = 0.8f, density = 3f), 0.0001f)

        // Negative overscroll -> clamped to 0
        scrollPx = -24f
        assertEquals(0f, SoftEdgeActivationMath.evaluate(activation, intensity = 1f, density = 3f), 0.0001f)
    }

    @Test
    fun customActivationClampsInvalidValuesSafely() {
        assertEquals(
            0f,
            SoftEdgeActivationMath.evaluate(EdgeActivation.Custom { Float.NaN }, intensity = 1f, density = 3f),
            0.0001f,
        )
        assertEquals(
            0.5f,
            SoftEdgeActivationMath.evaluate(EdgeActivation.Custom { 1.5f }, intensity = 0.5f, density = 3f),
            0.0001f,
        )
    }
}
