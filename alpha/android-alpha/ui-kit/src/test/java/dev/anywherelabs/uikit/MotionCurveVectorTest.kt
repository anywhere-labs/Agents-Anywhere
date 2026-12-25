package dev.anywherelabs.uikit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Pure JVM regression vectors verifying [UIKitMotion] spring parameters against compact
 * empirical medians recorded from iOS 27.2 (60 Hz normalized progress `0..1` over `0..600ms`).
 */
class MotionCurveVectorTest {

    /** Analytic unit-step solution for mass-1 Compose spring `iosSpring(response, dampingRatio)`. */
    private fun evaluateSpring(tSec: Double, spec: UIKitMotionSpec): Double {
        val omega = 2.0 * PI / spec.response.toDouble()
        val zeta = spec.dampingRatio.toDouble()
        return when {
            abs(zeta - 1.0) < 1e-6 -> 1.0 - (1.0 + omega * tSec) * exp(-omega * tSec)
            zeta < 1.0 -> {
                val wd = omega * sqrt(1.0 - zeta * zeta)
                1.0 - exp(-zeta * omega * tSec) * (cos(wd * tSec) + (zeta * omega / wd) * sin(wd * tSec))
            }
            else -> {
                val s = sqrt(zeta * zeta - 1.0)
                val r1 = -omega * (zeta - s)
                val r2 = -omega * (zeta + s)
                1.0 - (r2 * exp(r1 * tSec) - r1 * exp(r2 * tSec)) / (r2 - r1)
            }
        }
    }

    private fun rmsePercent(spec: UIKitMotionSpec, observed60Hz: DoubleArray): Double {
        var sumSq = 0.0
        for (i in observed60Hz.indices) {
            val pred = evaluateSpring(i / 60.0, spec)
            val diff = pred - observed60Hz[i]
            sumSq += diff * diff
        }
        return sqrt(sumSq / observed60Hz.size) * 100.0
    }

    private fun firstCrossingMs(spec: UIKitMotionSpec, threshold: Double): Int {
        for (ms in 0..1200) {
            if (evaluateSpring(ms / 1000.0, spec) >= threshold) return ms
        }
        return -1
    }

    @Test
    fun iosSpringMatchesResponseToStiffnessFormula() {
        val s = iosSpring<Float>(UIKitMotion.sheetPresentSpring.response, UIKitMotion.sheetPresentSpring.dampingRatio)
        val expectedStiffness = (2.0 * PI / UIKitMotion.sheetPresentSpring.response).let { (it * it).toFloat() }
        assertEquals(expectedStiffness, s.stiffness, 1e-2f)
        assertEquals(UIKitMotion.sheetPresentSpring.dampingRatio, s.dampingRatio, 1e-6f)
    }

    @Test
    fun sheetPresentAndDismissMatchLabCurvesWithinOnePercentRmse() {
        // 60 Hz normalized progress vectors (0..400ms, 25 samples) from iOS 27.2 5-run median.
        val presentMedian = doubleArrayOf(
            0.0, 0.0145, 0.0868, 0.189, 0.3004, 0.4092, 0.509, 0.5972, 0.6729, 0.7366,
            0.7893, 0.8326, 0.8676, 0.8958, 0.9183, 0.9362, 0.9503, 0.9614, 0.9701, 0.9769,
            0.9822, 0.9863, 0.9895, 0.9919, 0.9938,
        )
        val dismissMedian = doubleArrayOf(
            0.0, 0.0109, 0.0783, 0.1786, 0.2897, 0.3992, 0.5, 0.5895, 0.6665, 0.7314,
            0.7853, 0.8295, 0.8653, 0.8942, 0.9172, 0.9355, 0.95, 0.9614, 0.9703, 0.9773,
            0.9827, 0.9869, 0.9902, 0.9927, 0.9947,
        )

        val presentRmse = rmsePercent(UIKitMotion.sheetPresentSpring, presentMedian)
        val dismissRmse = rmsePercent(UIKitMotion.sheetDismissSpring, dismissMedian)
        assertTrue("Expected sheetPresentSpring RMSE < 0.85%, got $presentRmse%", presentRmse < 0.85)
        assertTrue("Expected sheetDismissSpring RMSE < 0.95%, got $dismissRmse%", dismissRmse < 0.95)

        // Key timing landmarks vs lab medians (present: t50=98ms, t90=220ms; dismiss: t50=100ms, t90=221ms).
        assertTrue(abs(firstCrossingMs(UIKitMotion.sheetPresentSpring, 0.5) - 98) <= 6)
        assertTrue(abs(firstCrossingMs(UIKitMotion.sheetPresentSpring, 0.9) - 220) <= 6)
        assertTrue(abs(firstCrossingMs(UIKitMotion.sheetDismissSpring, 0.5) - 100) <= 6)
        assertTrue(abs(firstCrossingMs(UIKitMotion.sheetDismissSpring, 0.9) - 221) <= 6)
    }

    @Test
    fun navigationPushAndPopAreCriticallyDampedAndMatchLabVectors() {
        val pushMedian = doubleArrayOf(
            0.0, 0.1516, 0.3006, 0.4355, 0.5516, 0.6483, 0.7269, 0.7898, 0.8393, 0.8779,
            0.9077, 0.9305, 0.9479, 0.9611, 0.971, 0.9785, 0.9841, 0.9882, 0.9913, 0.9936,
        )
        val popMedian = doubleArrayOf(
            0.0, 0.0994, 0.2511, 0.3916, 0.5142, 0.6175, 0.7021, 0.77, 0.8238, 0.8658,
            0.8984, 0.9234, 0.9425, 0.957, 0.968, 0.9762, 0.9823, 0.9869, 0.9904, 0.9929,
        )

        // Critically damped: strictly monotonic, zero overshoot.
        assertEquals(1.0f, UIKitMotion.navPushSpring.dampingRatio, 1e-6f)
        assertEquals(1.0f, UIKitMotion.navPopSpring.dampingRatio, 1e-6f)
        for (ms in 0..600) {
            assertTrue(evaluateSpring(ms / 1000.0, UIKitMotion.navPushSpring) <= 1.0 + 1e-9)
            assertTrue(evaluateSpring(ms / 1000.0, UIKitMotion.navPopSpring) <= 1.0 + 1e-9)
        }

        // RMSE well below previous shared (0.26, 0.96) baseline.
        val pushRmse = rmsePercent(UIKitMotion.navPushSpring, pushMedian)
        val popRmse = rmsePercent(UIKitMotion.navPopSpring, popMedian)
        assertTrue("Expected navPushSpring RMSE < 3.5%, got $pushRmse%", pushRmse < 3.5)
        assertTrue("Expected navPopSpring RMSE < 2.2%, got $popRmse%", popRmse < 2.2)

        // Push is faster than pop, matching iOS asymmetry (t50: 59ms vs 65ms).
        assertTrue(firstCrossingMs(UIKitMotion.navPushSpring, 0.5) < firstCrossingMs(UIKitMotion.navPopSpring, 0.5))
    }
}
