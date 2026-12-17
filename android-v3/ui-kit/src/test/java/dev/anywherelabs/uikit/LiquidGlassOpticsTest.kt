package dev.anywherelabs.uikit

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LiquidGlassOpticsTest {

    @Test
    fun twoLayerBlurKeepsClearSharpZeroAndFixedWideSigmaWithPolarityEnvelopeAcrossFrost() {
        for (dark in listOf(false, true)) {
            val tints = listOf(0.0f, 0.15f, 0.30f, 0.50f, 0.70f, 0.85f, 1.0f)
            val samples = tints.map { t ->
                IOSLiquidGlass.twoLayerBlurParams(widthDp = 96f, heightDp = 44f, dark = dark, frost = t, isSheet = false)
            }
            val fixedSigma = samples.first().sigmaWideDp
            assertTrue("Expected fixed wide sigma in 12..17.5dp, got $fixedSigma", fixedSigma in 12f..17.5f)
            assertEquals("Clear (0%) controls must keep 0dp sharp warped layer", 0f, samples.first().sigmaSharpDp, 1e-4f)

            var prevAlpha = -1f
            var prevEnv = -1f
            for (p in samples) {
                assertEquals("Wide blur sigma must stay constant across 0..100% frost", fixedSigma, p.sigmaWideDp, 1e-4f)
                assertTrue("Wide blur blend weight must increase monotonically", p.wideBlendAlpha > prevAlpha)
                assertTrue("Polarity envelope gain must stay non-decreasing in 0.7..1.0", p.envelopeGain >= prevEnv && p.envelopeGain in 0.70f..1.0f)
                prevAlpha = p.wideBlendAlpha
                prevEnv = p.envelopeGain
            }
            assertEquals("At t=0.0 wide blur alpha starts at 0.0", 0.0f, samples.first().wideBlendAlpha, 1e-4f)
            assertEquals("At t=1.0 wide blur alpha reaches 1.0", 1.0f, samples.last().wideBlendAlpha, 1e-4f)
        }
    }

    @Test
    fun darkModeToneStaysFlatBelow50PercentAndDarkensAbove50Percent() {
        val t00 = IOSLiquidGlass.toneParams(dark = true, frost = 0.00f, panelWeight = 0f, isSheet = false)
        val t25 = IOSLiquidGlass.toneParams(dark = true, frost = 0.25f, panelWeight = 0f, isSheet = false)
        val t50 = IOSLiquidGlass.toneParams(dark = true, frost = 0.50f, panelWeight = 0f, isSheet = false)
        val t75 = IOSLiquidGlass.toneParams(dark = true, frost = 0.75f, panelWeight = 0f, isSheet = false)
        val t100 = IOSLiquidGlass.toneParams(dark = true, frost = 1.00f, panelWeight = 0f, isSheet = false)

        // 0%..50%: zero material darkening change (slider only mixes fixed-radius blurred warped layer)
        assertEquals(t00.c0, t25.c0, 1e-5f)
        assertEquals(t00.c0, t50.c0, 1e-5f)
        assertEquals(t00.c1, t25.c1, 1e-5f)
        assertEquals(t00.c1, t50.c1, 1e-5f)
        assertEquals(t00.c2, t50.c2, 1e-5f)

        // >50%..100%: linear material darkening kicks in
        fun whiteOut(tp: IOSLiquidGlass.ToneParams): Float = tp.c0 + (tp.c1 + tp.c2 * 1f) * 1f
        assertTrue(whiteOut(t75) < whiteOut(t50) - 0.12f)
        assertTrue(whiteOut(t100) < whiteOut(t75) - 0.12f)
    }

    @Test
    fun lightModeToneInflectsUpwardPast50PercentAndOuterShadowsStayCalibrated() {
        val t00 = IOSLiquidGlass.toneParams(dark = false, frost = 0.00f, panelWeight = 0f, isSheet = false)
        val t50 = IOSLiquidGlass.toneParams(dark = false, frost = 0.50f, panelWeight = 0f, isSheet = false)
        val t100 = IOSLiquidGlass.toneParams(dark = false, frost = 1.00f, panelWeight = 0f, isSheet = false)

        val slopeLow = (t50.c0 - t00.c0) / 0.5f
        val slopeHigh = (t100.c0 - t50.c0) / 0.5f
        assertTrue("Light mode frosted veil slope must accelerate past 50%", slopeHigh > slopeLow * 1.35f)

        for (dark in listOf(false, true)) {
            val ctrlShadow = IOSLiquidGlass.outerShadow(dark = dark, isSheet = false)
            val sheetShadow = IOSLiquidGlass.outerShadow(dark = dark, isSheet = true)
            assertTrue(ctrlShadow.radius.value >= 12f)
            assertTrue(ctrlShadow.color.alpha >= 0.12f)
            assertTrue(sheetShadow.radius.value > ctrlShadow.radius.value)
            assertTrue(sheetShadow.color.alpha > ctrlShadow.color.alpha)
        }
    }

    @Test
    fun opticalSampleScaleDownsamplesHighDpiNormalAndSheetGlassWhileKeepingClearSharp() {
        // High-DPI phones (420dpi = 2.625, 480dpi = 3.0): 0.50x (1/4 pixel area!) for default/frosted & sheets
        assertEquals(0.50f, IOSLiquidGlass.opticalSampleScale(density = 2.625f, frost = 0.50f, isSheet = false), 1e-4f)
        assertEquals(0.50f, IOSLiquidGlass.opticalSampleScale(density = 3.0f, frost = 1.00f, isSheet = false), 1e-4f)
        assertEquals(0.50f, IOSLiquidGlass.opticalSampleScale(density = 2.625f, frost = 0.00f, isSheet = true), 1e-4f)
        // Ultra-clear glass (< 20% frost) uses 0.75x to preserve fine bevel refraction crispness
        assertEquals(0.75f, IOSLiquidGlass.opticalSampleScale(density = 2.625f, frost = 0.00f, isSheet = false), 1e-4f)
        // Lower-DPI screens never over-downsample
        assertEquals(0.75f, IOSLiquidGlass.opticalSampleScale(density = 1.75f, frost = 0.50f, isSheet = false), 1e-4f)
        assertEquals(1.00f, IOSLiquidGlass.opticalSampleScale(density = 1.0f, frost = 0.50f, isSheet = false), 1e-4f)
    }

    @Test
    fun mergedPremultipliedRimMatchesTwoPassScreenThenMultiplyAcrossAllBoundaries() {
        val stops = listOf(0.0f, 0.05f, 0.25f, 0.50f, 0.75f, 0.95f, 1.0f)
        for (s in stops) {
            for (m in stops) {
                val sample = IOSLiquidGlass.composeRimPremul(spec = s, hairMul = m)
                // Valid premultiplied alpha invariant: 0 <= rgb <= alpha <= 1
                assertTrue("premulRgb out of [0,1]: ${sample.premulRgb}", sample.premulRgb in 0f..1f)
                assertTrue("alpha out of [0,1]: ${sample.alpha}", sample.alpha in 0f..1f)
                assertTrue(
                    "Premultiplied invariant violated for s=$s m=$m: rgb=${sample.premulRgb} > a=${sample.alpha}",
                    sample.premulRgb <= sample.alpha + 1e-6f,
                )

                // Exact equivalence over every opaque interior color C in [0, 1]
                for (c in stops) {
                    val twoPass = m * (s + c * (1f - s))
                    val onePassSrcOver = sample.premulRgb + c * (1f - sample.alpha)
                    assertEquals("Mismatch for s=$s m=$m c=$c", twoPass, onePassSrcOver, 1e-6f)
                }

                // Semi-transparent premultiplied destination (D_rgb, a_d): RGB matches identically,
                // and output alpha stays monotonic in [a_d, 1] instead of snapping to 1 when transparent.
                val dstAlpha = 0.5f
                val dstPremul = 0.25f
                val twoPassRgb = m * (s + dstPremul * (1f - s))
                val onePassRgb = sample.premulRgb + dstPremul * (1f - sample.alpha)
                val onePassAlpha = sample.alpha + dstAlpha * (1f - sample.alpha)
                assertEquals("Semi-transparent RGB mismatch s=$s m=$m", twoPassRgb, onePassRgb, 1e-6f)
                assertTrue("Semi-transparent alpha bounds violated", onePassAlpha in dstAlpha - 1e-6f..1f + 1e-6f)
            }
        }

        // Clamping safety for out-of-range inputs
        val clampedHigh = IOSLiquidGlass.composeRimPremul(spec = 1.5f, hairMul = 1.5f)
        assertEquals(1f, clampedHigh.premulRgb, 1e-6f)
        assertEquals(1f, clampedHigh.alpha, 1e-6f)
        val clampedLow = IOSLiquidGlass.composeRimPremul(spec = -0.3f, hairMul = -0.2f)
        assertEquals(0f, clampedLow.premulRgb, 1e-6f)
        assertEquals(1f, clampedLow.alpha, 1e-6f)
        val identity = IOSLiquidGlass.composeRimPremul(spec = 0f, hairMul = 1f)
        assertEquals(0f, identity.premulRgb, 1e-6f)
        assertEquals(0f, identity.alpha, 1e-6f)

        // AA clip-coverage fringe residual bound: |twoPassClipped - onePassClipped| == c*(1-c)*(1-m)*s*(1-D0)
        // For realistic Liquid Glass rim values (s <= 0.30, 1-m <= 0.20), worst-case 1px fringe delta is < 3/255.
        val sRim = 0.28f
        val mRim = 0.85f
        val cCov = 0.5f
        val d0 = 0.2f
        val d1 = (1f - cCov) * d0 + cCov * (sRim + d0 * (1f - sRim))
        val twoPassClipped = (1f - cCov) * d1 + cCov * (mRim * d1)
        val sampleRim = IOSLiquidGlass.composeRimPremul(sRim, mRim)
        val onePassClipped = (1f - cCov) * d0 + cCov * (sampleRim.premulRgb + d0 * (1f - sampleRim.alpha))
        val expectedResidual = cCov * (1f - cCov) * (1f - mRim) * sRim * (1f - d0)
        assertEquals(expectedResidual, kotlin.math.abs(twoPassClipped - onePassClipped), 1e-6f)
        assertTrue("AA fringe residual must stay below 3/255", expectedResidual < 3f / 255f)
    }
}
