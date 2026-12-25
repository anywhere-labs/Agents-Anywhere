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

    @Test
    fun casStrengthRetainsClearSharpeningAndReachesZeroByDefaultFrostSmoothly() {
        // Full 1.0x resolution never needs CAS reconstruction
        assertEquals(0f, IOSLiquidGlass.casStrength(sampleScale = 1.0f, frost = 0.0f), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.casStrength(sampleScale = Float.NaN, frost = 0.0f), 1e-6f)

        // Ultra-clear (0.00..0.18 at 0.75x) keeps full sharpening
        assertEquals(0.24f, IOSLiquidGlass.casStrength(sampleScale = 0.75f, frost = 0.00f), 1e-5f)
        assertEquals(0.24f, IOSLiquidGlass.casStrength(sampleScale = 0.75f, frost = 0.18f), 1e-5f)

        // Default frost (0.50) and heavy frost (1.00) must be strictly 0 so POST_INTERIOR_AGSL skips 4 neighbor reads
        assertEquals(0f, IOSLiquidGlass.casStrength(sampleScale = 0.50f, frost = 0.50f), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.casStrength(sampleScale = 0.50f, frost = 0.75f), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.casStrength(sampleScale = 0.50f, frost = 1.00f), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.casStrength(sampleScale = 0.75f, frost = 0.50f), 1e-6f)

        // Smooth monotonic attenuation across 0.20..0.50 (no visible step jumps when dragging slider)
        var prev = IOSLiquidGlass.casStrength(sampleScale = 0.50f, frost = 0.20f)
        assertTrue("Expected active CAS near 0.20 at 0.50x, got $prev", prev > 0.40f)
        for (i in 21..50) {
            val f = i / 100f
            val cur = IOSLiquidGlass.casStrength(sampleScale = 0.50f, frost = f)
            assertTrue("CAS must decrease monotonically at frost=$f: prev=$prev cur=$cur", cur <= prev + 1e-6f)
            assertTrue("CAS step must stay smooth at frost=$f: delta=${prev - cur}", (prev - cur) < 0.04f)
            prev = cur
        }
        assertEquals(0f, prev, 1e-6f)
    }

    @Test
    fun refractionDisplacementSkipsFlatInteriorAndPreservesContinuousBevelAndPaddingDecay() {
        val bevel = 25f
        val refract = 38f

        // Flat interior (sd <= -bevelHeight): strictly 0 -> shader skips gradSdRoundedRect completely
        assertEquals(0f, IOSLiquidGlass.refractionDisplacementPx(sdPx = -bevel, bevelHeightPx = bevel, refractAmountPx = refract), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.refractionDisplacementPx(sdPx = -bevel - 50f, bevelHeightPx = bevel, refractAmountPx = refract), 1e-6f)

        // Exact C0 continuity at boundary sd = 0- and sd = 0+
        val atZero = IOSLiquidGlass.refractionDisplacementPx(sdPx = 0f, bevelHeightPx = bevel, refractAmountPx = refract)
        val justInside = IOSLiquidGlass.refractionDisplacementPx(sdPx = -0.001f, bevelHeightPx = bevel, refractAmountPx = refract)
        val justOutside = IOSLiquidGlass.refractionDisplacementPx(sdPx = 0.001f, bevelHeightPx = bevel, refractAmountPx = refract)
        assertEquals(refract, atZero, 1e-4f)
        assertTrue("Expected continuity inside sd=0-: $justInside vs $refract", kotlin.math.abs(refract - justInside) < 0.4f)
        assertTrue("Expected continuity outside sd=0+: $justOutside vs $refract", kotlin.math.abs(refract - justOutside) < 0.1f)

        // Monotonic exponential decay into offscreen blur padding (sd > 0)
        val pad1 = IOSLiquidGlass.refractionDisplacementPx(sdPx = 5f, bevelHeightPx = bevel, refractAmountPx = refract)
        val pad2 = IOSLiquidGlass.refractionDisplacementPx(sdPx = 15f, bevelHeightPx = bevel, refractAmountPx = refract)
        assertTrue("Outer padding displacement must decay monotonically", pad1 in pad2..refract && pad2 > 0f)

        // Tiny / zero / non-finite edge safety
        assertEquals(0f, IOSLiquidGlass.refractionDisplacementPx(sdPx = -1f, bevelHeightPx = 0f, refractAmountPx = refract), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.refractionDisplacementPx(sdPx = Float.NaN, bevelHeightPx = bevel, refractAmountPx = refract), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.refractionDisplacementPx(sdPx = -2f, bevelHeightPx = bevel, refractAmountPx = 0f), 1e-6f)
    }

    @Test
    fun textSofteningRoutingTargetsStandardSmallControlsAndExcludesSheetsAndLargePanels() {
        // Standard small controls (circles, toolbar groups, pills, buttons, compact composer)
        assertTrue(IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 44f, heightDp = 44f, isSheet = false))
        assertTrue(IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 96f, heightDp = 44f, isSheet = false))
        assertTrue(IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 300f, heightDp = 48f, isSheet = false))
        assertTrue(IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 340f, heightDp = 48f, isSheet = false))
        assertTrue(IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 240f, heightDp = 64f, isSheet = false))
        assertTrue(IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 64f, heightDp = 64f, isSheet = false))

        // Sheets & large panels must stay off the small-control pipeline
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 300f, heightDp = 48f, isSheet = true))
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 312f, heightDp = 120f, isSheet = true))
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 320f, heightDp = 148f, isSheet = false))
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 140f, heightDp = 140f, isSheet = false))
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 240f, heightDp = 130f, isSheet = false))
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 100f, heightDp = 80f, isSheet = false))

        // Invalid dimensions
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = 0f, heightDp = 48f, isSheet = false))
        assertTrue(!IOSLiquidGlass.usesTextSofteningSmallControlPath(widthDp = Float.NaN, heightDp = 48f, isSheet = false))
    }

    @Test
    fun textSofteningNonlinearMixMatchesCalibratedFormulaAcrossFrost() {
        // k = max(0.10, 0.325 - 0.45 * t)
        assertEquals(0.325f, IOSLiquidGlass.textSofteningKeepFactor(0.00f), 1e-6f)
        assertEquals(0.2125f, IOSLiquidGlass.textSofteningKeepFactor(0.25f), 1e-6f)
        assertEquals(0.10f, IOSLiquidGlass.textSofteningKeepFactor(0.50f), 1e-6f)
        assertEquals(0.10f, IOSLiquidGlass.textSofteningKeepFactor(0.75f), 1e-6f)
        assertEquals(0.10f, IOSLiquidGlass.textSofteningKeepFactor(1.00f), 1e-6f)

        // At default frost = 0.50, restricted-direction net detail weight (1 - t) * k == 0.05
        val darkWhiteStroke = IOSLiquidGlass.mixTextSofteningChannel(sharp = 1.0f, wide = 0.0f, dark = true, frost = 0.50f)
        assertEquals(0.05f, darkWhiteStroke, 1e-6f)
        val lightBlackStroke = IOSLiquidGlass.mixTextSofteningChannel(sharp = 0.0f, wide = 1.0f, dark = false, frost = 0.50f)
        assertEquals(0.95f, lightBlackStroke, 1e-6f)

        // Unrestricted direction retains full (1 - t) weight
        val lightHighlight = IOSLiquidGlass.mixTextSofteningChannel(sharp = 1.0f, wide = 0.2f, dark = false, frost = 0.50f)
        assertEquals(0.60f, lightHighlight, 1e-6f)
        val darkShadow = IOSLiquidGlass.mixTextSofteningChannel(sharp = 0.1f, wide = 0.9f, dark = true, frost = 0.50f)
        assertEquals(0.50f, darkShadow, 1e-6f)

        // Exact identity whenever sharp == wide, and exact convergence to wide at frost = 1.0
        for (dark in listOf(false, true)) {
            for (t in listOf(0.0f, 0.25f, 0.50f, 0.75f, 1.0f)) {
                assertEquals(0.42f, IOSLiquidGlass.mixTextSofteningChannel(0.42f, 0.42f, dark, t), 1e-6f)
            }
            assertEquals(0.37f, IOSLiquidGlass.mixTextSofteningChannel(0.95f, 0.37f, dark, 1.0f), 1e-6f)
            assertEquals(0.37f, IOSLiquidGlass.mixTextSofteningChannel(0.05f, 0.37f, dark, 1.0f), 1e-6f)
        }
    }

    @Test
    fun textSofteningDarkDimAndPyramidWideRadiusMatchCalibratedCurves() {
        // Dark upperBend dim is zero on [0..0.5] and at 1.0, peaking at 4/255 at 0.75; always 0 in light mode
        assertEquals(0f, IOSLiquidGlass.smallControlDarkDim(dark = true, frost = 0.0f), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.smallControlDarkDim(dark = true, frost = 0.5f), 1e-6f)
        assertEquals(4f / 255f, IOSLiquidGlass.smallControlDarkDim(dark = true, frost = 0.75f), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.smallControlDarkDim(dark = true, frost = 1.0f), 1e-6f)
        assertEquals(0f, IOSLiquidGlass.smallControlDarkDim(dark = false, frost = 0.75f), 1e-6f)

        // Exact match to 3x calibration formula: (sigma * density / 8 - 0.25) * 1.73205
        assertEquals((14.35f * 3f / 8f - 0.25f) * 1.73205f, IOSLiquidGlass.pyramidWideBlurRadiusPx(dark = true, density = 3f), 1e-4f)
        assertEquals((14.6f * 3f / 8f - 0.25f) * 1.73205f, IOSLiquidGlass.pyramidWideBlurRadiusPx(dark = false, density = 3f), 1e-4f)
        // Scales smoothly with arbitrary screen densities (1x..3.5x)
        var prevR = 0f
        for (d in listOf(1.0f, 1.75f, 2.0f, 2.625f, 3.0f, 3.5f)) {
            val rDark = IOSLiquidGlass.pyramidWideBlurRadiusPx(dark = true, density = d)
            val rLight = IOSLiquidGlass.pyramidWideBlurRadiusPx(dark = false, density = d)
            assertTrue("Radius must increase with density=$d", rDark > prevR && rLight > rDark)
            prevR = rDark
        }
    }

    @Test
    fun textSofteningPyramidGeometryMaintainsExactPowerOfTwoAlignmentAndBounds() {
        val cases = listOf(
            Triple(115.5f, 115.5f, 2.625f), // 44x44dp circle at 420dpi
            Triple(252.0f, 115.5f, 2.625f), // 96x44dp toolbar group at 420dpi
            Triple(787.5f, 126.0f, 2.625f), // 300x48dp pill at 420dpi
            Triple(900.0f, 144.0f, 3.0f),   // 300x48dp pill at 480dpi
            Triple(28.0f, 28.0f, 1.5f),     // small badge at 240dpi
        )
        for ((w, h, d) in cases) {
            val g = IOSLiquidGlass.computeTextSofteningPyramidGeometry(w, h, d)!!
            // Exact integer power-of-two pyramid alignment -> zero sub-pixel drift across 1/2 -> 1/4 -> 1/8
            assertEquals(g.padWide * 2, g.padQuarter)
            assertEquals(g.padWide * 4, g.padHalf)
            assertEquals(g.padWide * 8, g.padFull)
            assertEquals(g.wideW * 2, g.quarterW)
            assertEquals(g.quarterW * 2, g.halfW)
            assertEquals(g.wideH * 2, g.quarterH)
            assertEquals(g.quarterH * 2, g.halfH)
            // Control + margin sits strictly inside halfLayer and wideLayer
            assertTrue(g.padWide >= g.wideMargin + 1)
            assertTrue(g.padWide + g.wideSlotW - g.wideMargin <= g.wideW)
            assertTrue(g.padWide + g.wideSlotH - g.wideMargin <= g.wideH)
            // Sharp and wide bands are cleanly separated by gutter and fit in optical atlas
            assertTrue(g.wideOriginY >= g.hOpt + IOSLiquidGlass.TEXT_SOFTEN_BAND_GUTTER_PX)
            assertTrue(g.opticalW >= g.wOpt && g.opticalW >= g.wideSlotW)
            assertEquals(g.wideOriginY + g.wideSlotH, g.opticalH)
        }
    }
}
