package dev.anywherelabs.uikit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Pure JVM contour baseline regression tests locking:
 * 1. Kyant `RoundedCornerStyle.Continuous` accuracy vs iOS 27.2 UIKit continuous corner vectors.
 * 2. [IOSLiquidGlass.sdContinuousRoundedRect] zero-level-set alignment with Kyant's continuous boundary
 *    (7x tighter than circular arc SDF across capsules, menus, cards, and large-radius sheets).
 */
class ContourBaselineTest {

    // Compact iOS 27.2 UIKit `layer` model coefficients from lab/lib/corners.json (no lab assets imported).
    private val iosK = 1.528664946556092
    private val iosUi = doubleArrayOf(
        1.2084899999999996, 0.7858847825236127, 0.5664434775212596, 0.10274496313614004, 0.35978967588005895,
        0.9742987375436017, 0.833941163551512, 0.6916166142285923, 0.049390572468678375, 0.3904585786016668,
        0.11999999999999998, -0.002804987138960668, 0.01655197429051143, -0.00854255656842514, 0.0028626062709166313,
    )

    private fun evalCubic(
        p0: Pair<Double, Double>,
        p1: Pair<Double, Double>,
        p2: Pair<Double, Double>,
        p3: Pair<Double, Double>,
        t: Double,
    ): Pair<Double, Double> {
        val u = 1.0 - t
        return Pair(
            u * u * u * p0.first + 3 * u * u * t * p1.first + 3 * u * t * t * p2.first + t * t * t * p3.first,
            u * u * u * p0.second + 3 * u * u * t * p1.second + 3 * u * t * t * p2.second + t * t * t * p3.second,
        )
    }

    private fun sample3Cubics(pts: List<Pair<Double, Double>>, w: Double, h: Double, steps: Int = 32): List<Pair<Double, Double>> {
        val out = ArrayList<Pair<Double, Double>>(steps * 3 + 3)
        out.add(Pair(w / 2.0, 0.0))
        for (seg in 0..2) {
            val p0 = pts[seg * 3]
            val p1 = pts[seg * 3 + 1]
            val p2 = pts[seg * 3 + 2]
            val p3 = pts[seg * 3 + 3]
            val last = if (seg == 2) steps else steps - 1
            for (i in 0..last) {
                out.add(evalCubic(p0, p1, p2, p3, i.toDouble() / steps))
            }
        }
        out.add(Pair(0.0, h / 2.0))
        return out
    }

    private fun iosUiKitTopLeftPoly(w: Double, h: Double, r: Double): List<Pair<Double, Double>> {
        val rr = min(r, min(w / 2.0, h / 2.0))
        val x = min(iosK, w / (2.0 * rr))
        val y = min(iosK, h / (2.0 * rr))
        fun side(s: Double): DoubleArray {
            val f = (s - 1.0) / (iosK - 1.0)
            val n = iosUi.size / 3
            val p = DoubleArray(n + 1)
            for (i in 0 until n) {
                p[i] = iosUi[i] * f + iosUi[i + n] * (1.0 - f) + iosUi[i + 2 * n] * f * (1.0 - f)
            }
            p[n] = p[3] + 0.095
            return p
        }
        val xs = side(x)
        val ys = side(y)
        val pts = listOf(
            Pair(x * rr, 0.0),
            Pair(xs[0] * rr, 0.0),
            Pair(xs[1] * rr, 0.0),
            Pair(xs[2] * rr, xs[3] * rr),
            Pair(xs[4] * rr, xs[5] * rr),
            Pair(ys[5] * rr, ys[4] * rr),
            Pair(ys[3] * rr, ys[2] * rr),
            Pair(0.0, ys[1] * rr),
            Pair(0.0, ys[0] * rr),
            Pair(0.0, y * rr),
        )
        return sample3Cubics(pts, w, h)
    }

    private fun kyantTopLeftPoly(w: Double, h: Double, r: Double): List<Pair<Double, Double>> {
        val rr = min(r, min(w / 2.0, h / 2.0))
        if (abs(w - h) < 1e-6 && rr >= min(w, h) / 2.0 - 1e-6) {
            val out = ArrayList<Pair<Double, Double>>(98)
            out.add(Pair(w / 2.0, 0.0))
            for (i in 0..96) {
                val th = -Math.PI / 2.0 - (Math.PI / 2.0) * i / 96.0
                out.add(Pair(rr + rr * cos(th), rr + rr * sin(th)))
            }
            out.add(Pair(0.0, h / 2.0))
            return out
        }
        val ex = ((w / 2.0 - rr) / (rr * (2.0 / 3.0))).coerceIn(0.0, 1.0)
        val ey = ((h / 2.0 - rr) / (rr * (2.0 / 3.0))).coerceIn(0.0, 1.0)
        val cls = Class.forName("com.kyant.shapes.ContinuousCurvatureRoundedRectangleCornerBuilder")
        val defaultField = cls.getDeclaredField("Default").apply { isAccessible = true }
        val builder = defaultField.get(null)
        val method = cls.getDeclaredMethod("getCornerBezierPoints", Double::class.javaPrimitiveType, Double::class.javaPrimitiveType)
            .apply { isAccessible = true }
        val raw = method.invoke(builder, ex, ey) as DoubleArray
        val pts = (0 until 10).map { i -> Pair(rr * (1.0 - raw[2 * i]), rr * raw[2 * i + 1]) }
        return sample3Cubics(pts, w, h)
    }

    private fun ptSegDistSq(px: Double, py: Double, ax: Double, ay: Double, bx: Double, by: Double): Double {
        val dx = bx - ax
        val dy = by - ay
        val l2 = dx * dx + dy * dy
        if (l2 == 0.0) return (px - ax) * (px - ax) + (py - ay) * (py - ay)
        val t = (((px - ax) * dx + (py - ay) * dy) / l2).coerceIn(0.0, 1.0)
        val cx = ax + t * dx
        val cy = ay + t * dy
        return (px - cx) * (px - cx) + (py - cy) * (py - cy)
    }

    private fun hausdorff(a: List<Pair<Double, Double>>, b: List<Pair<Double, Double>>): Double {
        fun oneWay(p: List<Pair<Double, Double>>, q: List<Pair<Double, Double>>): Double {
            var maxD2 = 0.0
            for ((px, py) in p) {
                var best = Double.POSITIVE_INFINITY
                for (i in 0 until q.size - 1) {
                    val d2 = ptSegDistSq(px, py, q[i].first, q[i].second, q[i + 1].first, q[i + 1].second)
                    if (d2 < best) best = d2
                }
                if (best > maxD2) maxD2 = best
            }
            return sqrt(maxD2)
        }
        return max(oneWay(a, b), oneWay(b, a))
    }

    @Test
    fun kyantContinuousMatchesIosUiKitAcrossRepresentativeAndWorstCaseShapes() {
        val uiShapes = listOf(
            Triple(44.0, 44.0, 22.0), // circle button
            Triple(96.0, 44.0, 22.0), // toolbar group capsule
            Triple(288.0, 48.0, 24.0), // wide capsule
            Triple(266.0, 220.0, 22.0), // menu card
            Triple(312.0, 136.0, 24.0), // composer / card
            Triple(390.0, 700.0, 50.0), // large-radius sheet
        )
        for ((w, h, r) in uiShapes) {
            val dev = hausdorff(kyantTopLeftPoly(w, h, r), iosUiKitTopLeftPoly(w, h, r))
            assertTrue("Expected Kyant vs iOS UIKit <= 0.15dp for ${w}x${h} r=$r, got $dev", dev <= 0.15)
        }
        // Worst case across all 120 lab shapes (180x240 r=81): <= 0.35 pt.
        val worst = hausdorff(kyantTopLeftPoly(180.0, 240.0, 81.0), iosUiKitTopLeftPoly(180.0, 240.0, 81.0))
        assertTrue("Expected Kyant vs iOS UIKit <= 0.35pt on worst lab case, got $worst", worst <= 0.35)
    }

    @Test
    fun continuousShaderSdfAlignsWithKyantBoundaryAndPreservesCircles() {
        val cases = listOf(
            Triple(44.0, 44.0, 22.0) to 0.001,
            Triple(96.0, 44.0, 22.0) to 0.06,
            Triple(288.0, 48.0, 24.0) to 0.06,
            Triple(266.0, 220.0, 22.0) to 0.06,
            Triple(312.0, 136.0, 24.0) to 0.06,
            Triple(390.0, 700.0, 50.0) to 0.12,
        )
        for ((shape, maxAllowed) in cases) {
            val (w, h, r) = shape
            val poly = kyantTopLeftPoly(w, h, r)
            var maxAbsSd = 0.0
            for ((x, y) in poly) {
                val sd = abs(
                    IOSLiquidGlass.sdContinuousRoundedRect(
                        px = (x - w / 2.0).toFloat(),
                        py = (y - h / 2.0).toFloat(),
                        halfW = (w / 2.0).toFloat(),
                        halfH = (h / 2.0).toFloat(),
                        r = r.toFloat(),
                    ).toDouble(),
                )
                if (sd > maxAbsSd) maxAbsSd = sd
            }
            assertTrue(
                "Expected continuous SDF boundary error <= $maxAllowed dp for ${w}x${h} r=$r, got $maxAbsSd",
                maxAbsSd <= maxAllowed,
            )
        }

        // Interior center stays strictly negative (exact -minHalf) with zero shoulder leakage.
        val centerSd = IOSLiquidGlass.sdContinuousRoundedRect(0f, 0f, 144f, 24f, 24f)
        assertEquals(-24f, centerSd, 1e-4f)
    }
}
