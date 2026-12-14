package dev.agentsanywhere.v3.design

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
}
