package dev.anywherelabs.uikit

import android.graphics.RenderEffect as PlatformRenderEffect
import android.graphics.RuntimeShader
import android.graphics.Shader as PlatformShader
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.CornerBasedShape
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.kyant.shapes.RoundedRectangularShape
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** Pure `:ui-kit` drop shadow specification (decoupled from any external backdrop library). */
internal data class GlassShadowSpec(
    val radius: Dp,
    val offsetY: Dp,
    val color: Color,
)

/**
 * Empirically reverse-engineered iOS 27.2 Liquid Glass optical math & AGSL shaders (`.glassEffect(.regular)` /
 * `UIViewGlassGetTintAmount` 0.0..1.0):
 *
 * - **Live Path (API 33+, single-pass `FUSED_GLASS_AGSL`)**:
 *   Consumes the stage-level [SharedBackdropPyramid]'s `1/2` detail and `1/8` wide-blur layers packed into
 *   one control-sized `opticalLayer`. Computes the continuous-corner SDF & gradient ONCE per pixel and executes:
 *   1. Inward edge-only spherical bevel refraction on `1/2 -> 1.0` detail (flat center skips gradient math),
 *      leaving `1/8` wide blur unrefracted;
 *   2. Per-channel nonlinear text-softening mix `mix(mix(base, sharp, k), wide, frostBlend)` (with smooth
 *      `panelWeight` transition for large cards & sheets);
 *   3. Unclamped vibrancy (`sat = 1.90` Light, `1.35` Dark) + exact `t = 0.50` piecewise luminance-adaptive
 *      tone curve + dark upper-half concave dim + Light 3D inner bevel;
 *   4. Fused 1.0× polar specular rim + 1-physical-pixel side hairline contour (`m * (s + glass * (1 - s))`)
 *      in the SAME shader pass (0 second full-resolution rim pass).
 *   Transient press tint & finger-tracked highlight draw strictly on the foreground Canvas (0 re-records).
 *
 * - **Static / Prominent / Subtle Path (0 FBOs)**:
 *   Uses calibrated solid [staticBaseGlassColor] + analytical 1.0× [RIM_COMBINED_AGSL] / [RIM_SPEC_AGSL] /
 *   [RIM_HAIR_AGSL] with zero offscreen `GraphicsLayer`s and zero stencil interior punch-out.
 */
object IOSLiquidGlass {

    // Calibrated small-control dual-scale text-softening constants (iOS 27.2 `sharedMixFull` fit).
    internal const val TEXT_SOFTEN_SMALL_MAX_MIN_DIM_DP = 68f
    internal const val TEXT_SOFTEN_WIDE_SIGMA_DARK_DP = 14.35f
    internal const val TEXT_SOFTEN_WIDE_SIGMA_LIGHT_DP = 14.6f
    internal const val TEXT_SOFTEN_LENS_WIDTH_DP = 12.0f
    internal const val TEXT_SOFTEN_REFRACT_DISP_DP = 24.0f
    internal const val TEXT_SOFTEN_PYRAMID_PAD_DP = 44.0f
    internal const val TEXT_SOFTEN_WIDE_MARGIN_PX = 1
    internal const val TEXT_SOFTEN_BAND_GUTTER_PX = 2

    internal fun usesTextSofteningSmallControlPath(
        widthDp: Float,
        heightDp: Float,
        isSheet: Boolean,
    ): Boolean {
        if (isSheet) return false
        if (!widthDp.isFinite() || !heightDp.isFinite() || widthDp <= 0f || heightDp <= 0f) return false
        return min(widthDp, heightDp) <= TEXT_SOFTEN_SMALL_MAX_MIN_DIM_DP
    }

    /**
     * Channel-wise detail retention factor `k = max(0.10, 0.325 - 0.45 * frost)` for the restricted
     * polarity direction (bright text on dark bg / dark text on light bg). Reaches `0.10` at default
     * `frost = 0.50` so net restricted-direction detail weight `(1 - t) * k == 0.05`.
     */
    internal fun textSofteningKeepFactor(frost: Float): Float {
        val t = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        return max(0.10f, 0.325f - 0.45f * t)
    }

    /**
     * Pure CPU mirror of `FUSED_GLASS_AGSL`'s channel-wise nonlinear text-softening blend:
     *   `base = dark ? min(sharp, wide) : max(sharp, wide)`
     *   `rgb  = mix(mix(base, sharp, k), wide, t)`
     */
    internal fun mixTextSofteningChannel(
        sharp: Float,
        wide: Float,
        dark: Boolean,
        frost: Float,
    ): Float {
        val t = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        val k = textSofteningKeepFactor(t)
        val base = if (dark) min(sharp, wide) else max(sharp, wide)
        val env = base + (sharp - base) * k
        return env + (wide - env) * t
    }

    /** Subtle concave dark-mode tone dip across `frost ∈ (0.50, 1.00)` peaking at `-4/255` at `t = 0.75`. */
    internal fun smallControlDarkDim(dark: Boolean, frost: Float): Float {
        if (!dark) return 0f
        val t = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        val f = (2f * t - 1f).coerceIn(0f, 1f)
        val bend = 4f * f * (1f - f)
        return (4f * bend) / 255f
    }

    /** Skia blur radius (in `1/8`-res buffer px) for the shared `1/2 -> 1/4 -> 1/8` wide blur level. */
    internal fun pyramidWideBlurRadiusPx(dark: Boolean, density: Float): Float {
        val safeDensity = if (density.isFinite()) density.coerceAtLeast(0.5f) else 1f
        val sigmaDp = if (dark) TEXT_SOFTEN_WIDE_SIGMA_DARK_DP else TEXT_SOFTEN_WIDE_SIGMA_LIGHT_DP
        val sigmaAtEighthPx = sigmaDp * safeDensity / 8f
        return ((sigmaAtEighthPx - 0.25f) * 1.73205f).coerceAtLeast(0.5f)
    }

    /** Exact integer-aligned `1/2 -> 1/4 -> 1/8` pyramid & packed `1.0×` shader atlas geometry. */
    internal data class TextSofteningPyramidGeometry(
        val wOpt: Int,
        val hOpt: Int,
        val padWide: Int,
        val padQuarter: Int,
        val padHalf: Int,
        val padFull: Int,
        val halfW: Int,
        val halfH: Int,
        val quarterW: Int,
        val quarterH: Int,
        val wideW: Int,
        val wideH: Int,
        val wideMargin: Int,
        val wideOriginY: Int,
        val wideSlotW: Int,
        val wideSlotH: Int,
        val opticalW: Int,
        val opticalH: Int,
    )

    internal fun computeTextSofteningPyramidGeometry(
        widthPx: Float,
        heightPx: Float,
        density: Float,
    ): TextSofteningPyramidGeometry? {
        if (!widthPx.isFinite() || !heightPx.isFinite() || !density.isFinite()) return null
        if (widthPx <= 1f || heightPx <= 1f || density <= 0f) return null
        val safeDensity = density.coerceAtLeast(0.5f)
        val wOpt = ceil(widthPx.toDouble()).toInt().coerceAtLeast(1)
        val hOpt = ceil(heightPx.toDouble()).toInt().coerceAtLeast(1)
        val padWide = ceil((TEXT_SOFTEN_PYRAMID_PAD_DP * safeDensity / 8f).toDouble()).toInt().coerceAtLeast(2)
        val padQuarter = padWide * 2
        val padHalf = padWide * 4
        val padFull = padWide * 8
        val capFullW = ((wOpt + 2 * padFull + 7) / 8) * 8
        val capFullH = ((hOpt + 2 * padFull + 7) / 8) * 8
        val wideMargin = TEXT_SOFTEN_WIDE_MARGIN_PX
        val wideOriginY = hOpt + TEXT_SOFTEN_BAND_GUTTER_PX
        val wideSlotW = ceil(widthPx / 8.0).toInt().coerceAtLeast(1) + 2 * wideMargin
        val wideSlotH = ceil(heightPx / 8.0).toInt().coerceAtLeast(1) + 2 * wideMargin
        val opticalW = max(wOpt, wideSlotW)
        val opticalH = wideOriginY + wideSlotH
        return TextSofteningPyramidGeometry(
            wOpt = wOpt,
            hOpt = hOpt,
            padWide = padWide,
            padQuarter = padQuarter,
            padHalf = padHalf,
            padFull = padFull,
            halfW = capFullW / 2,
            halfH = capFullH / 2,
            quarterW = capFullW / 4,
            quarterH = capFullH / 4,
            wideW = capFullW / 8,
            wideH = capFullH / 8,
            wideMargin = wideMargin,
            wideOriginY = wideOriginY,
            wideSlotW = wideSlotW,
            wideSlotH = wideSlotH,
            opticalW = opticalW,
            opticalH = opticalH,
        )
    }

    /** Packed `opticalLayer` atlas dimensions for a single Live control sampling the shared pyramid. */
    internal data class FusedAtlasGeometry(
        val wOpt: Int,
        val hOpt: Int,
        val wideMargin: Int,
        val wideOriginY: Int,
        val wideSlotW: Int,
        val wideSlotH: Int,
        val opticalW: Int,
        val opticalH: Int,
    )

    internal fun computeFusedAtlasGeometry(widthPx: Float, heightPx: Float): FusedAtlasGeometry? {
        if (!widthPx.isFinite() || !heightPx.isFinite() || widthPx <= 1f || heightPx <= 1f) return null
        val wOpt = ceil(widthPx.toDouble()).toInt().coerceAtLeast(1)
        val hOpt = ceil(heightPx.toDouble()).toInt().coerceAtLeast(1)
        val wideMargin = TEXT_SOFTEN_WIDE_MARGIN_PX
        val wideOriginY = hOpt + TEXT_SOFTEN_BAND_GUTTER_PX
        val wideSlotW = ceil(widthPx / 8.0).toInt().coerceAtLeast(1) + 2 * wideMargin
        val wideSlotH = ceil(heightPx / 8.0).toInt().coerceAtLeast(1) + 2 * wideMargin
        return FusedAtlasGeometry(
            wOpt = wOpt,
            hOpt = hOpt,
            wideMargin = wideMargin,
            wideOriginY = wideOriginY,
            wideSlotW = wideSlotW,
            wideSlotH = wideSlotH,
            opticalW = max(wOpt, wideSlotW),
            opticalH = wideOriginY + wideSlotH,
        )
    }

    internal data class FusedGlassPlan(
        val atlas: FusedAtlasGeometry,
        val fusedEffect: PlatformRenderEffect,
        val cornerRadiiFullPx: FloatArray,
    )

    /**
     * Builds the unified single-pass `FUSED_GLASS_AGSL` [PlatformRenderEffect] for ANY Live glass control
     * (small controls, capsules, approval docks, provider bars, live sheets) backed by [SharedBackdropPyramid].
     */
    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun buildFusedGlassPlan(
        size: Size,
        shape: Shape,
        layoutDirection: LayoutDirection,
        density: Density,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
        fusedShader: RuntimeShader = newFusedGlassShader(),
    ): FusedGlassPlan? {
        val d = density.density.coerceAtLeast(0.5f)
        val atlas = computeFusedAtlasGeometry(size.width, size.height) ?: return null
        val tClamped = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        val radiiFull = resolveCornerRadiiPx(shape, size, layoutDirection, density)

        val widthDp = size.width / d
        val heightDp = size.height / d
        val pw = panelWeight(widthDp, heightDp, isSheet)

        val minHalfPx = min(size.width, size.height) * 0.5f
        val lensWidthDp = lerp(TEXT_SOFTEN_LENS_WIDTH_DP, 16.0f, pw)
        val refractDispDp = lerp(TEXT_SOFTEN_REFRACT_DISP_DP, 28.0f, pw)
        val lensWidthPx = min(lensWidthDp * d, minHalfPx * 0.90f).coerceAtLeast(1f)
        val refractAmtPx = min(refractDispDp * d, minHalfPx * 1.45f).coerceAtLeast(0f)

        val smallKeepK = textSofteningKeepFactor(tClamped)
        val keepK = lerp(smallKeepK, 0.08f, pw)
        val panelFrostFloor = (0.55f + 0.45f * tClamped).coerceIn(0f, 1f)
        val frostBlend = lerp(tClamped, panelFrostFloor, pw)

        val tone = toneParams(dark = dark, frost = tClamped, panelWeight = pw, isSheet = isSheet)
        val c0Effective = tone.c0 - smallControlDarkDim(dark = dark, frost = tClamped) * (1f - pw)
        val hairEdgePx = max(1.15f, d * 0.72f)

        fusedShader.apply {
            setFloatUniform("size", size.width, size.height)
            setFloatUniform("cornerRadii", radiiFull)
            setFloatUniform("lensParams", lensWidthPx, 1f / lensWidthPx, refractAmtPx, 1f / d)
            setFloatUniform(
                "wideRegion",
                atlas.wideOriginY.toFloat(),
                atlas.wideMargin.toFloat(),
                atlas.wideSlotW - 0.5f,
                atlas.wideOriginY + atlas.wideSlotH - 0.5f,
            )
            setFloatUniform(
                "sharpBounds",
                atlas.wOpt - 0.5f,
                atlas.hOpt - 0.5f,
                keepK,
                frostBlend,
            )
            setFloatUniform("toneParams", c0Effective, tone.c1, tone.c2, tone.saturation)
            setFloatUniform("modeFlags", if (dark) 1f else 0f, hairEdgePx)
        }

        val fusedEffect = PlatformRenderEffect.createRuntimeShaderEffect(fusedShader, "content")
        return FusedGlassPlan(
            atlas = atlas,
            fusedEffect = fusedEffect,
            cornerRadiiFullPx = radiiFull,
        )
    }

    internal fun opticalSampleScale(density: Float, frost: Float, isSheet: Boolean): Float {
        if (!density.isFinite() || density <= 1.25f) return 1.0f
        if (isSheet) return if (density >= 2.0f) 0.50f else 0.75f
        return if (density >= 2.0f && frost.coerceIn(0f, 1f) >= 0.20f) 0.50f else 0.75f
    }

    internal fun casStrength(sampleScale: Float, frost: Float): Float {
        if (!sampleScale.isFinite() || sampleScale >= 0.99f) return 0f
        val t = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        val peak = if (sampleScale <= 0.55f) 0.44f else 0.24f
        val raw = (1f - smoothstep(0.18f, 0.48f, t)) * peak
        return if (raw <= 0.01f) 0f else raw
    }

    internal fun refractionDisplacementPx(
        sdPx: Float,
        bevelHeightPx: Float,
        refractAmountPx: Float,
    ): Float {
        if (!sdPx.isFinite() || !bevelHeightPx.isFinite() || !refractAmountPx.isFinite()) return 0f
        if (refractAmountPx <= 0f) return 0f
        val safeBevel = max(bevelHeightPx, 1f)
        return if (sdPx <= 0f) {
            val dPx = -sdPx
            if (dPx < bevelHeightPx) {
                val u = (1f - dPx / safeBevel).coerceIn(0f, 1f)
                (1f - sqrt((1f - u * u).coerceAtLeast(0f))) * refractAmountPx
            } else {
                0f
            }
        } else {
            val decayWidth = max(bevelHeightPx * 0.45f, 1f)
            refractAmountPx * kotlin.math.exp((-sdPx / decayWidth).toDouble()).toFloat()
        }
    }

    /** Smoothly transitions between small controls (height <= 56dp) and large panels (minDim >= 108dp). */
    internal fun panelWeight(widthDp: Float, heightDp: Float, isSheet: Boolean): Float {
        if (isSheet) return 1f
        val minDim = min(widthDp, heightDp)
        return smoothstep(56f, 108f, minDim)
    }

    internal data class TwoLayerBlurParams(
        val sigmaSharpDp: Float,
        val sigmaWideDp: Float,
        val wideBlendAlpha: Float,
        val envelopeGain: Float,
    )

    internal fun twoLayerBlurParams(
        widthDp: Float,
        heightDp: Float,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
    ): TwoLayerBlurParams {
        val t = frost.coerceIn(0f, 1f)
        val pw = panelWeight(widthDp, heightDp, isSheet)

        val side = sqrt((widthDp * heightDp).coerceAtLeast(1f))
        val sizeFactor = ((side - 44f) / (130f - 44f)).coerceIn(0f, 1f)
        val wideCtrl = if (!dark) lerp(14.0f, 16.8f, sizeFactor) else lerp(13.0f, 15.5f, sizeFactor)
        val widePan = if (!dark) 20.5f else 21.0f
        val sigmaWide = lerp(wideCtrl, widePan, pw)

        val sharpCtrl = if (!dark) piecewise3(t, 0f, 0.85f, 3.6f) else piecewise3(t, 0f, 1.15f, 3.8f)
        val sharpPan = if (!dark) {
            if (isSheet) piecewise3(t, 2.0f, 3.4f, 8.5f) else piecewise3(t, 5.2f, 6.6f, 11.5f)
        } else {
            if (isSheet) piecewise3(t, 1.8f, 3.0f, 7.6f) else piecewise3(t, 4.2f, 5.4f, 9.5f)
        }
        val sigmaSharp = lerp(sharpCtrl, sharpPan, pw)

        val wCtrl = if (!dark) t else piecewise3(t, 0f, 0.62f, 1.0f)
        val wPan = if (!dark) t else piecewise3(t, 0f, 0.52f, 1.0f)
        val wideAlpha = lerp(wCtrl, wPan, pw).coerceIn(0f, 1f)

        val kCtrl = if (!dark) piecewise3(t, 0.74f, 0.92f, 0.96f) else piecewise3(t, 0.76f, 0.94f, 0.98f)
        val kPan = if (!dark) piecewise3(t, 0.68f, 0.88f, 0.95f) else piecewise3(t, 0.46f, 0.58f, 0.80f)
        val envGain = lerp(kCtrl, kPan, pw).coerceIn(0f, 1f)

        return TwoLayerBlurParams(
            sigmaSharpDp = sigmaSharp,
            sigmaWideDp = sigmaWide,
            wideBlendAlpha = wideAlpha,
            envelopeGain = envGain,
        )
    }

    internal data class ToneParams(val c0: Float, val c1: Float, val c2: Float, val saturation: Float)

    internal fun toneParams(dark: Boolean, frost: Float, panelWeight: Float, isSheet: Boolean): ToneParams {
        val t = frost.coerceIn(0f, 1f)
        val pw = panelWeight.coerceIn(0f, 1f)

        val c0: Float
        val c1: Float
        val c2: Float
        val sat: Float
        if (!dark) {
            val sc0 = piecewise3(t, 0.400f, 0.519f, 0.699f)
            val sc1 = piecewise3(t, 0.626f, 0.504f, 0.314f)
            val sc2 = piecewise3(t, -0.035f, -0.031f, -0.018f)

            val rawPc0 = piecewise3(t, 0.402f, 0.528f, 0.719f)
            val rawPc1 = piecewise3(t, 0.713f, 0.583f, 0.342f)
            val pc2 = piecewise3(t, -0.116f, -0.112f, -0.063f)
            val sheetLift = if (isSheet) max(0f, 0.460f - rawPc0) else 0f
            val pc0 = rawPc0 + sheetLift
            val pc1 = (rawPc1 - sheetLift).coerceAtLeast(0.25f)

            c0 = lerp(sc0, pc0, pw)
            c1 = lerp(sc1, pc1, pw)
            c2 = lerp(sc2, pc2, pw)
            sat = 1.90f
        } else {
            val sc0 = 0.125f
            val sc1 = piecewise3(t, 0.995f, 0.995f, 0.500f)
            val sc2 = piecewise3(t, -0.396f, -0.396f, -0.202f)

            val pc0 = piecewise3(t, 0.122f, 0.124f, 0.125f)
            val pc1 = piecewise3(t, 0.969f, 0.963f, 0.482f)
            val rawPc2 = piecewise3(t, -0.517f, -0.611f, -0.279f)
            val pc2 = if (isSheet && t < 0.5f) min(rawPc2, -0.585f) else rawPc2

            c0 = lerp(sc0, pc0, pw)
            c1 = lerp(sc1, pc1, pw)
            c2 = lerp(sc2, pc2, pw)
            sat = 1.35f
        }
        return ToneParams(c0 = c0, c1 = c1, c2 = c2, saturation = sat)
    }

    internal fun outerShadow(dark: Boolean, isSheet: Boolean = false): GlassShadowSpec = if (isSheet) {
        GlassShadowSpec(
            radius = if (dark) 24.dp else 22.dp,
            offsetY = 8.dp,
            color = Color.Black.copy(alpha = if (dark) 0.38f else 0.17f),
        )
    } else {
        GlassShadowSpec(
            radius = if (dark) 14.dp else 12.5.dp,
            offsetY = if (dark) 4.5.dp else 4.dp,
            color = Color.Black.copy(alpha = if (dark) 0.24f else 0.125f),
        )
    }

    /** Exact algebraic premultiplied SrcOver representation of Screen(s) followed by Multiply(m). */
    internal data class RimPremulSample(val premulRgb: Float, val alpha: Float)

    internal fun composeRimPremul(spec: Float, hairMul: Float): RimPremulSample {
        val s = spec.coerceIn(0f, 1f)
        val m = hairMul.coerceIn(0f, 1f)
        val premul = (m * s).coerceIn(0f, 1f)
        val alpha = (1f - m * (1f - s)).coerceIn(0f, 1f)
        return RimPremulSample(premulRgb = premul, alpha = alpha)
    }

    internal fun staticBaseGlassColor(dark: Boolean, frost: Float, isSheet: Boolean): Color {
        val tone = toneParams(dark = dark, frost = frost, panelWeight = if (isSheet) 1f else 0f, isSheet = isSheet)
        val v = if (dark) {
            tone.c0.coerceIn(0f, 1f)
        } else {
            (tone.c0 + tone.c1 + tone.c2).coerceIn(0f, 1f)
        }
        return Color(v, v, v, 1f)
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun updateRimCombinedShader(
        shader: RuntimeShader,
        size: Size,
        cornerRadiiPx: FloatArray,
        density: Float,
        dark: Boolean,
        pressed: Float,
        includeLightInnerBevel: Boolean = false,
    ) {
        val safeDensity = max(density, 1f)
        shader.setFloatUniform("size", size.width, size.height)
        shader.setFloatUniform("cornerRadii", cornerRadiiPx)
        shader.setFloatUniform("metrics", 1f / safeDensity, max(1.15f, safeDensity * 0.72f))
        shader.setFloatUniform(
            "params",
            if (dark) 1f else 0f,
            pressed.coerceIn(0f, 1f),
            if (!dark && includeLightInnerBevel) 1f else 0f,
        )
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun updateRimSpecShader(
        shader: RuntimeShader,
        size: Size,
        cornerRadiiPx: FloatArray,
        density: Float,
        dark: Boolean,
        pressed: Float,
    ) {
        shader.setFloatUniform("size", size.width, size.height)
        shader.setFloatUniform("cornerRadii", cornerRadiiPx)
        shader.setFloatUniform("density", density)
        shader.setFloatUniform("params", if (dark) 1f else 0f, pressed.coerceIn(0f, 1f))
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun updateRimHairShader(
        shader: RuntimeShader,
        size: Size,
        cornerRadiiPx: FloatArray,
        density: Float,
        dark: Boolean,
        pressed: Float,
        includeLightInnerBevel: Boolean = false,
    ) {
        shader.setFloatUniform("size", size.width, size.height)
        shader.setFloatUniform("cornerRadii", cornerRadiiPx)
        shader.setFloatUniform("density", density)
        shader.setFloatUniform(
            "params",
            if (dark) 1f else 0f,
            pressed.coerceIn(0f, 1f),
            if (!dark && includeLightInnerBevel) 1f else 0f,
        )
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newFusedGlassShader(): RuntimeShader = RuntimeShader(FUSED_GLASS_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newRimCombinedShader(): RuntimeShader = RuntimeShader(RIM_COMBINED_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newRimSpecShader(): RuntimeShader = RuntimeShader(RIM_SPEC_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newRimHairShader(): RuntimeShader = RuntimeShader(RIM_HAIR_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newSoftEdgeMaskShader(): RuntimeShader = RuntimeShader(SOFT_EDGE_MASK_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newSoftEdgeCoreBlurMaskShader(): RuntimeShader = RuntimeShader(SOFT_EDGE_CORE_BLUR_MASK_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newSoftEdgeHaloBlurMaskShader(): RuntimeShader = RuntimeShader(SOFT_EDGE_HALO_BLUR_MASK_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newSwitchLensShader(): RuntimeShader = RuntimeShader(SWITCH_LENS_AGSL)

    /** Pre-warms active v2 Skia SkSL shaders on a background daemon thread at app launch (API 33+). */
    fun prewarmShadersAsync() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        Thread(
            {
                runCatching {
                    RuntimeShader(FUSED_GLASS_AGSL)
                    RuntimeShader(RIM_COMBINED_AGSL)
                    RuntimeShader(RIM_SPEC_AGSL)
                    RuntimeShader(RIM_HAIR_AGSL)
                    RuntimeShader(SOFT_EDGE_MASK_AGSL)
                    RuntimeShader(SOFT_EDGE_CORE_BLUR_MASK_AGSL)
                    RuntimeShader(SOFT_EDGE_HALO_BLUR_MASK_AGSL)
                    RuntimeShader(SWITCH_LENS_AGSL)
                }
            },
            "uikit-agsl-prewarm",
        ).apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY - 1
            start()
        }
    }

    internal fun resolveCornerRadiiPx(
        shape: Shape,
        size: Size,
        layoutDirection: LayoutDirection,
        density: Density,
    ): FloatArray {
        val maxR = min(size.width, size.height) * 0.5f
        if (shape == CircleShape) return floatArrayOf(maxR, maxR, maxR, maxR)
        if (shape is RoundedRectangularShape) {
            val c = shape.corners(size, layoutDirection, density)
            return floatArrayOf(
                c.topLeft.coerceAtMost(maxR),
                c.topRight.coerceAtMost(maxR),
                c.bottomRight.coerceAtMost(maxR),
                c.bottomLeft.coerceAtMost(maxR),
            )
        }
        if (shape is CornerBasedShape) {
            val ltr = layoutDirection == LayoutDirection.Ltr
            val tl = (if (ltr) shape.topStart else shape.topEnd).toPx(size, density).coerceAtMost(maxR)
            val tr = (if (ltr) shape.topEnd else shape.topStart).toPx(size, density).coerceAtMost(maxR)
            val br = (if (ltr) shape.bottomEnd else shape.bottomStart).toPx(size, density).coerceAtMost(maxR)
            val bl = (if (ltr) shape.bottomStart else shape.bottomEnd).toPx(size, density).coerceAtMost(maxR)
            return floatArrayOf(tl, tr, br, bl)
        }
        return floatArrayOf(0f, 0f, 0f, 0f)
    }

    private fun lerp(a: Float, b: Float, t: Float): Float = a + (b - a) * t

    private fun piecewise3(t: Float, v0: Float, v5: Float, v1: Float): Float =
        if (t <= 0.5f) lerp(v0, v5, t * 2f) else lerp(v5, v1, (t - 0.5f) * 2f)

    private fun smoothstep(edge0: Float, edge1: Float, x: Float): Float {
        val u = ((x - edge0) / (edge1 - edge0)).coerceIn(0f, 1f)
        return u * u * (3f - 2f * u)
    }

    /** Pure Kotlin mirror of [AGSL_SDF_PRELUDE]'s continuous-corner SDF aligned to Kyant G2 cubics. */
    internal fun sdContinuousRoundedRect(
        px: Float,
        py: Float,
        halfW: Float,
        halfH: Float,
        r: Float,
    ): Float {
        val qx = abs(px) - (halfW - r)
        val qy = abs(py) - (halfH - r)
        val mx = max(qx, 0f)
        val my = max(qy, 0f)
        var sd = hypot(mx.toDouble(), my.toDouble()).toFloat() + min(max(qx, qy), 0f) - r
        if (r > 0.5f) {
            val invR = 1f / r
            val qrx = qx * invR
            val qry = qy * invR
            val extX = sqrt(((halfW - r) * (1.5f * invR)).coerceIn(0f, 1f))
            val extY = sqrt(((halfH - r) * (1.5f * invR)).coerceIn(0f, 1f))
            val tx = (qrx - 0.14f) * 2.0833333f
            val ty = (qry - 0.14f) * 2.0833333f
            val bx0 = (1f - tx * tx).coerceAtLeast(0f)
            val by0 = (1f - ty * ty).coerceAtLeast(0f)
            val bx = bx0 * bx0
            val by = by0 * by0
            sd += r * 0.0155f * (bx * extX * qry.coerceIn(0f, 1f) + by * extY * qrx.coerceIn(0f, 1f))
        }
        return sd
    }

    // ── Single-source continuous-corner SDF prelude shared by all AGSL shaders ──
    private const val AGSL_SDF_PRELUDE = """
float radiusAt(float2 p, float4 radii) {
    if (p.x >= 0.0) {
        return (p.y <= 0.0) ? radii.y : radii.z;
    } else {
        return (p.y <= 0.0) ? radii.x : radii.w;
    }
}

float sdRoundedRect(float2 p, float2 halfSize, float r) {
    float2 q = abs(p) - (halfSize - float2(r));
    float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
    if (r > 0.5) {
        float invR = 1.0 / r;
        float2 qr = q * invR;
        float2 ext = sqrt(clamp((halfSize - float2(r)) * (1.5 * invR), 0.0, 1.0));
        float2 t = (qr - float2(0.14)) * 2.0833333;
        float2 b = max(float2(0.0), float2(1.0) - t * t);
        b *= b;
        sd += r * 0.0155 * dot(b * ext, clamp(qr.yx, 0.0, 1.0));
    }
    return sd;
}

float2 gradSdRoundedRect(float2 p, float2 halfSize, float r) {
    float2 q = abs(p) - (halfSize - float2(r));
    if (q.x >= 0.0 || q.y >= 0.0) {
        float2 m = max(q, 0.0);
        float len = max(length(m), 1e-4);
        return sign(p) * (m / len);
    } else {
        float gx = step(q.y, q.x);
        return sign(p) * float2(gx, 1.0 - gx);
    }
}
"""

    // Unified single-pass 1.0x Live Liquid Glass AGSL:
    // Computes SDF + gradient ONCE and executes edge refraction + nonlinear text-softening mix +
    // vibrancy/tone + Light inner bevel + fused polar specular & hairline rim in ONE GPU pass.
    private val FUSED_GLASS_AGSL = """
uniform shader content;       // top [0..wOpt, 0..hOpt): 1/2->1.0 detail; bottom: 1/8 wide blur
uniform float2 size;          // (widthPx, heightPx)
uniform float4 cornerRadii;   // (topStart, topEnd, bottomEnd, bottomStart) in full px
uniform float4 lensParams;    // (lensWidthPx, invLensWidthPx, refractAmtPx, invDensity)
uniform float4 wideRegion;    // (wideOriginY, wideMarginPx, wideMaxX, wideMaxY)
uniform float4 sharpBounds;   // (sharpMaxX, sharpMaxY, keepK, frostBlend)
uniform float4 toneParams;    // (c0Effective, c1, c2, saturation)
uniform float2 modeFlags;     // (isDark, hairEdgePx)
$AGSL_SDF_PRELUDE
float3 sampleRgb(float2 c) {
    half4 s = content.eval(c);
    float3 r = float3(s.rgb);
    if (s.a > 0.001 && s.a < 0.999) {
        r = r / float(s.a);
    }
    return r;
}

half4 main(float2 coord) {
    // Skip pixels in the gutter and bottom 1/8 wide-blur slot.
    if (coord.y >= sharpBounds.y + 0.5) {
        return half4(0.0);
    }

    // 1. Bilinearly reconstruct 1/8-res wide blur (unrefracted).
    float2 wideUv = float2(
        coord.x * 0.125 + wideRegion.y,
        wideRegion.x + coord.y * 0.125 + wideRegion.y
    );
    float2 wideMin = float2(0.5, wideRegion.x + 0.5);
    float2 wideMax = float2(wideRegion.z, wideRegion.w);
    float3 wide = sampleRgb(clamp(wideUv, wideMin, wideMax));

    // 2. Compute continuous-corner SDF & gradient ONCE (skipped in deep flat interior).
    float2 halfSize = size * 0.5;
    float2 p = coord - halfSize;
    float r = radiusAt(p, cornerRadii);
    float sd = sdRoundedRect(p, halfSize, r);
    float dPx = max(-sd, 0.0);
    float dDp = dPx * lensParams.w;
    float minHalf = min(halfSize.x, halfSize.y);
    float gradR = min(r * 1.25, minHalf);
    bool inRefractBand = (dPx < lensParams.x);
    bool inRimBand = (dDp < 28.0);
    float2 n = (inRefractBand || inRimBand) ? gradSdRoundedRect(p, halfSize, gradR) : float2(0.0);

    // 3. Edge-only inward detail refraction on 1/2->1.0 detail slot.
    float2 uv = coord;
    if (inRefractBand) {
        float u = clamp(1.0 - dPx * lensParams.y, 0.0, 1.0);
        float disp = (1.0 - sqrt(max(0.0, 1.0 - u * u))) * lensParams.z;
        if (disp > 0.01) {
            uv -= disp * n;
        }
    }
    float3 sharp = sampleRgb(clamp(uv, float2(0.5), sharpBounds.xy));

    // 4. Per-channel nonlinear text-softening mix at 1.0x resolution.
    float isDark = modeFlags.x;
    float3 base = (isDark > 0.5) ? min(sharp, wide) : max(sharp, wide);
    float3 env = mix(base, sharp, sharpBounds.z);
    float3 rgb = mix(env, wide, sharpBounds.w);

    // 5. Unclamped vibrancy + piecewise-50% luminance-adaptive tone transfer.
    float luma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    float3 satRgb = float3(luma) + toneParams.w * (rgb - float3(luma));
    float3 glass = clamp(float3(toneParams.x) + (toneParams.y + toneParams.z * luma) * satRgb, 0.0, 1.0);

    // 6. Smooth Light-mode 3D inner bevel + fused 1.0x polar specular rim & hairline contour.
    if (inRimBand) {
        if (isDark < 0.5 && dDp > 0.7) {
            float glassLuma = dot(glass, float3(0.2126, 0.7152, 0.0722));
            float brightBg = smoothstep(0.60, 0.96, glassLuma);
            if (brightBg > 0.001) {
                float topWeight = 0.32 + 0.68 * clamp(-n.y * 0.5 + 0.5, 0.0, 1.0);
                float innerBand = smoothstep(0.7, 2.8, dDp) * exp(-max(dDp - 2.8, 0.0) / 5.5);
                glass = clamp(glass - float3(0.025 * brightBg * topWeight * innerBand), 0.0, 1.0);
            }
        }

        float vertLobe = pow(abs(n.y), 2.3);
        float topBias = (n.y < 0.0) ? 1.03 : 0.97;
        float specSharp = exp(-dDp / 0.67);
        float specCaustic = 0.125 * exp(-dDp / 2.20);
        float cornerAmbient = (isDark > 0.5 ? 0.020 : 0.028) * exp(-dDp / 0.55);
        float spec = (isDark > 0.5 ? mix(0.34, 0.218, step(40.0, minHalf * lensParams.w)) : 0.528)
            * vertLobe * topBias * (specSharp + specCaustic) + cornerAmbient;
        float s = clamp(spec, 0.0, 1.0);

        float sideLobe = pow(abs(n.x), 1.5);
        float outerDark = 0.0;
        if (dPx < modeFlags.y) {
            float boundaryHair = 1.0 - smoothstep(0.0, modeFlags.y, dPx);
            float hairAlpha = 0.19 * sideLobe
                + (1.0 - isDark) * (0.112 + 0.045 * sideLobe + 0.038 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
            outerDark = hairAlpha * boundaryHair * sideLobe * 0.42;
        }
        float sideInner = (isDark > 0.5 ? 0.014 : 0.022) * sideLobe * exp(-dDp / 4.8);
        float m = clamp(1.0 - (outerDark + sideInner), 0.0, 1.0);

        glass = clamp(m * (float3(s) + glass * (1.0 - s)), 0.0, 1.0);
    }

    // Sub-pixel G2 continuous-corner SDF anti-aliasing directly in the single fused pass:
    // eliminates full-framebuffer `clipPath(outlinePath)` StencilAttachment allocations at rest & scroll!
    float edgeCov = clamp(0.5 - sd, 0.0, 1.0);
    return half4(half3(glass * edgeCov), half(edgeCov));
}
"""

    // Analytical 1.0x fused specular rim + hairline contour for 0-FBO Static path.
    private val RIM_COMBINED_AGSL = """
uniform float2 size;
uniform float4 cornerRadii;
uniform float2 metrics; // (invDensity, hairEdgePx)
uniform float3 params;  // (isDark, pressed, includeLightInnerBevel)
$AGSL_SDF_PRELUDE
half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = coord - halfSize;
    float r = radiusAt(centered, cornerRadii);
    float sd = sdRoundedRect(centered, halfSize, r);
    float dPx = max(-sd, 0.0);
    float dDp = dPx * metrics.x;

    float isDark = params.x;
    float pressed = params.y;

    if (dDp > 28.0) {
        if (pressed <= 0.001) {
            return half4(0.0);
        }
        float sOnly = (isDark > 0.5) ? clamp(0.08 * pressed, 0.0, 1.0) : 0.0;
        float mOnly = (isDark < 0.5) ? clamp(1.0 - 0.05 * pressed, 0.0, 1.0) : 1.0;
        float premulOnly = mOnly * sOnly;
        float alphaOnly = 1.0 - mOnly * (1.0 - sOnly);
        return half4(half(premulOnly), half(premulOnly), half(premulOnly), half(alphaOnly));
    }

    float minHalf = min(halfSize.x, halfSize.y);
    float2 n = gradSdRoundedRect(centered, halfSize, min(r * 1.25, minHalf));

    float vertLobe = pow(abs(n.y), 2.3);
    float topBias = (n.y < 0.0) ? 1.03 : 0.97;
    float specSharp = exp(-dDp / 0.67);
    float specCaustic = 0.125 * exp(-dDp / 2.20);
    float cornerAmbient = (isDark > 0.5 ? 0.020 : 0.028) * exp(-dDp / 0.55);
    float spec = (isDark > 0.5 ? mix(0.34, 0.218, step(40.0, minHalf * metrics.x)) : 0.528)
        * vertLobe * topBias * (specSharp + specCaustic) + cornerAmbient;
    spec *= (1.0 + 0.45 * pressed);
    if (isDark > 0.5 && pressed > 0.001) {
        spec += 0.08 * pressed;
    }
    float s = clamp(spec, 0.0, 1.0);

    float includeInnerBevel = params.z;
    float sideLobe = pow(abs(n.x), 1.5);
    float outerDark = 0.0;
    if (dPx < metrics.y) {
        float boundaryHair = 1.0 - smoothstep(0.0, metrics.y, dPx);
        float hairAlpha = 0.19 * sideLobe
            + (1.0 - isDark) * (0.112 + 0.045 * sideLobe + 0.038 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
        outerDark = hairAlpha * boundaryHair * sideLobe * 0.42;
    }
    float sideInner = (isDark > 0.5 ? 0.014 : 0.022) * sideLobe * exp(-dDp / 4.8);
    float innerShade = 0.0;
    if (includeInnerBevel > 0.5 && isDark < 0.5) {
        float topWeight = 0.32 + 0.68 * clamp(-n.y * 0.5 + 0.5, 0.0, 1.0);
        float innerBand = smoothstep(0.7, 2.8, dDp) * exp(-max(dDp - 2.8, 0.0) / 5.5);
        innerShade = 0.025 * topWeight * innerBand;
    }
    float darkFactor = outerDark + sideInner + innerShade + ((isDark < 0.5) ? 0.05 * pressed : 0.0);
    float m = clamp(1.0 - darkFactor, 0.0, 1.0);

    float premul = m * s;
    float alpha = 1.0 - m * (1.0 - s);
    return half4(half(premul), half(premul), half(premul), half(alpha));
}
"""

    // Analytical 1.0x specular rim for Light-mode Prominent buttons (BlendMode.Screen, 0 FBOs).
    private val RIM_SPEC_AGSL = """
uniform float2 size;
uniform float4 cornerRadii;
uniform float density;
uniform float2 params; // (isDark, pressed)
$AGSL_SDF_PRELUDE
half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = coord - halfSize;
    float r = radiusAt(centered, cornerRadii);
    float sd = sdRoundedRect(centered, halfSize, r);
    float dPx = max(-sd, 0.0);
    float dDp = dPx / max(density, 1.0);

    float minHalf = min(halfSize.x, halfSize.y);
    float2 n = gradSdRoundedRect(centered, halfSize, min(r * 1.25, minHalf));

    float isDark = params.x;
    float pressed = params.y;
    float vertLobe = pow(abs(n.y), 2.3);
    float topBias = (n.y < 0.0) ? 1.03 : 0.97;
    float specSharp = exp(-dDp / 0.74);
    float specCaustic = 0.16 * exp(-dDp / 2.20);
    float cornerAmbient = (isDark > 0.5 ? 0.020 : 0.028) * exp(-dDp / 0.55);
    float spec = (isDark > 0.5 ? 0.248 : 0.255) * vertLobe * topBias * (specSharp + specCaustic) + cornerAmbient;
    spec *= (1.0 + 0.45 * pressed);
    if (isDark > 0.5 && pressed > 0.001) {
        spec += 0.08 * pressed;
    }
    float v = clamp(spec, 0.0, 1.0);
    return half4(half(v), half(v), half(v), half(1.0));
}
"""

    // Analytical 1.0x hairline contour for Dark-mode Prominent buttons (BlendMode.Multiply, 0 FBOs).
    private val RIM_HAIR_AGSL = """
uniform float2 size;
uniform float4 cornerRadii;
uniform float density;
uniform float3 params; // (isDark, pressed, includeLightInnerBevel)
$AGSL_SDF_PRELUDE
half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = coord - halfSize;
    float r = radiusAt(centered, cornerRadii);
    float sd = sdRoundedRect(centered, halfSize, r);
    float dPx = max(-sd, 0.0);
    float dDp = dPx / max(density, 1.0);

    float minHalf = min(halfSize.x, halfSize.y);
    float2 n = gradSdRoundedRect(centered, halfSize, min(r * 1.25, minHalf));

    float isDark = params.x;
    float pressed = params.y;
    float includeInnerBevel = params.z;
    float sideLobe = pow(abs(n.x), 1.5);
    float boundaryHair = 1.0 - smoothstep(0.0, max(1.15, density * 0.72), dPx);
    float hairAlpha = 0.19 * sideLobe
        + (1.0 - isDark) * (0.112 + 0.045 * sideLobe + 0.038 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0));
    float outerDark = hairAlpha * boundaryHair;
    float sideInner = (isDark > 0.5 ? 0.014 : 0.022) * sideLobe * exp(-dDp / 4.8);
    float innerShade = 0.0;
    if (includeInnerBevel > 0.5 && isDark < 0.5) {
        float topWeight = 0.32 + 0.68 * clamp(-n.y * 0.5 + 0.5, 0.0, 1.0);
        float innerBand = smoothstep(0.7, 2.8, dDp) * exp(-max(dDp - 2.8, 0.0) / 5.5);
        innerShade = 0.025 * topWeight * innerBand;
    }
    float darkFactor = outerDark + sideInner + innerShade + ((isDark < 0.5) ? 0.05 * pressed : 0.0);
    float mul = clamp(1.0 - darkFactor, 0.0, 1.0);
    return half4(half(mul), half(mul), half(mul), half(1.0));
}
"""

    // Cosine progressive alpha mask on SoftEdge Halo strip (samples pre-blurred SharedBackdropPyramid.wideLayer).
    private const val SOFT_EDGE_MASK_AGSL = """
uniform shader content;
uniform float2 layoutParams; // (padTopPx, fromBottom)
uniform float3 curveParams;  // (edgeHeightPx, safePx, maxAlpha)

half4 main(float2 coord) {
    float localY = coord.y - layoutParams.x;
    float h = max(curveParams.x, 1.0);
    if (localY < 0.0 || localY > h) {
        return half4(0.0);
    }
    float distFromOuter = (layoutParams.y > 0.5) ? (h - localY) : localY;
    float safePx = clamp(curveParams.y, 0.0, h * 0.85);
    float span = max(h - safePx, 1.0);
    float u = clamp((distFromOuter - safePx) / span, 0.0, 1.0);
    float w = (0.5 + 0.5 * cos(3.14159265 * u)) * curveParams.z;
    half4 c = content.eval(coord);
    return c * half(w);
}
"""

    // Single-pass 9-tap bilinear Gaussian + cosine progressive mask on SoftEdge Core strip
    // (samples SharedBackdropPyramid.quarterLayer @ 1/4x with ZERO Skia createBlurEffect scratch FBOs!).
    private const val SOFT_EDGE_CORE_BLUR_MASK_AGSL = """
uniform shader content;
uniform float4 layoutParams; // (padTopPx, fromBottom, stepPx, maxX)
uniform float4 curveParams;  // (edgeHeightPx, safePx, maxAlpha, maxY)

half4 main(float2 coord) {
    float localY = coord.y - layoutParams.x;
    float h = max(curveParams.x, 1.0);
    if (localY < 0.0 || localY > h) {
        return half4(0.0);
    }
    float distFromOuter = (layoutParams.y > 0.5) ? (h - localY) : localY;
    float safePx = clamp(curveParams.y, 0.0, h * 0.85);
    float span = max(h - safePx, 1.0);
    float u = clamp((distFromOuter - safePx) / span, 0.0, 1.0);
    float w = (0.5 + 0.5 * cos(3.14159265 * u)) * curveParams.z;

    float s = layoutParams.z;
    float2 hi = float2(layoutParams.w, curveParams.w);
    half4 acc = content.eval(clamp(coord, float2(0.0), hi)) * half(0.25);
    acc += content.eval(clamp(coord + float2( s, 0.0), float2(0.0), hi)) * half(0.125);
    acc += content.eval(clamp(coord + float2(-s, 0.0), float2(0.0), hi)) * half(0.125);
    acc += content.eval(clamp(coord + float2(0.0,  s), float2(0.0), hi)) * half(0.125);
    acc += content.eval(clamp(coord + float2(0.0, -s), float2(0.0), hi)) * half(0.125);
    acc += content.eval(clamp(coord + float2( s,  s), float2(0.0), hi)) * half(0.0625);
    acc += content.eval(clamp(coord + float2(-s,  s), float2(0.0), hi)) * half(0.0625);
    acc += content.eval(clamp(coord + float2( s, -s), float2(0.0), hi)) * half(0.0625);
    acc += content.eval(clamp(coord + float2(-s, -s), float2(0.0), hi)) * half(0.0625);
    return acc * half(w);
}
"""

    // Single-pass 13-tap isotropic Gaussian diffusion + cosine progressive mask on SoftEdge Halo strip
    // (samples SharedBackdropPyramid.wideLayer @ 1/8x, already pre-blurred at ~14.5dp, adding exact
    // residual sigma = sqrt(30^2 - 14.5^2) = 26.2dp to restore calibrated iOS 27.2 30dp wide haze with
    // ZERO Skia createBlurEffect scratch FBOs!).
    private const val SOFT_EDGE_HALO_BLUR_MASK_AGSL = """
uniform shader content;
uniform float4 layoutParams; // (padTopPx, fromBottom, spreadPx, maxX)
uniform float4 curveParams;  // (edgeHeightPx, safePx, maxAlpha, maxY)

half4 main(float2 coord) {
    float localY = coord.y - layoutParams.x;
    float h = max(curveParams.x, 1.0);
    if (localY < 0.0 || localY > h) {
        return half4(0.0);
    }
    float distFromOuter = (layoutParams.y > 0.5) ? (h - localY) : localY;
    float safePx = clamp(curveParams.y, 0.0, h * 0.85);
    float span = max(h - safePx, 1.0);
    float u = clamp((distFromOuter - safePx) / span, 0.0, 1.0);
    float w = (0.5 + 0.5 * cos(3.14159265 * u)) * curveParams.z;

    float s = layoutParams.z;
    float r1 = 0.90 * s;
    float r2 = 1.75 * s;
    float2 hi = float2(layoutParams.w, curveParams.w);

    half4 acc = content.eval(clamp(coord, float2(0.0), hi)) * half(0.16);
    acc += content.eval(clamp(coord + float2( r1, 0.0), float2(0.0), hi)) * half(0.11);
    acc += content.eval(clamp(coord + float2(-r1, 0.0), float2(0.0), hi)) * half(0.11);
    acc += content.eval(clamp(coord + float2(0.0,  r1), float2(0.0), hi)) * half(0.11);
    acc += content.eval(clamp(coord + float2(0.0, -r1), float2(0.0), hi)) * half(0.11);
    acc += content.eval(clamp(coord + float2( r1,  r1), float2(0.0), hi)) * half(0.06);
    acc += content.eval(clamp(coord + float2(-r1,  r1), float2(0.0), hi)) * half(0.06);
    acc += content.eval(clamp(coord + float2( r1, -r1), float2(0.0), hi)) * half(0.06);
    acc += content.eval(clamp(coord + float2(-r1, -r1), float2(0.0), hi)) * half(0.06);
    acc += content.eval(clamp(coord + float2( r2, 0.0), float2(0.0), hi)) * half(0.04);
    acc += content.eval(clamp(coord + float2(-r2, 0.0), float2(0.0), hi)) * half(0.04);
    acc += content.eval(clamp(coord + float2(0.0,  r2), float2(0.0), hi)) * half(0.04);
    acc += content.eval(clamp(coord + float2(0.0, -r2), float2(0.0), hi)) * half(0.04);
    return acc * half(w);
}
"""

    // Compact refractive capsule lens shader for GlassSwitch thumb while held (API 33+, replaces kyant:backdrop).
    private val SWITCH_LENS_AGSL = """
uniform shader content;
uniform float2 size;
uniform float3 params; // (heldProgress, density, isDark)
uniform float4 fillColor; // premul-free RGBA of resting thumb fill
$AGSL_SDF_PRELUDE
half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float r = min(halfSize.x, halfSize.y);
    float2 p = coord - halfSize;
    float sd = sdRoundedRect(p, halfSize, r);
    float dPx = max(-sd, 0.0);
    float held = clamp(params.x, 0.0, 1.0);
    float d = max(params.y, 1.0);
    float lensW = max(10.0 * d * held, 1.0);
    float dispAmt = 14.0 * d * held;
    float2 uv = coord;
    float2 n = gradSdRoundedRect(p, halfSize, r);
    if (dPx < lensW && held > 0.02) {
        float u = clamp(1.0 - dPx / lensW, 0.0, 1.0);
        float disp = (1.0 - sqrt(max(0.0, 1.0 - u * u))) * dispAmt;
        uv -= disp * n;
    }
    float ca = 1.2 * d * held;
    float2 uvR = clamp(uv - n * ca, float2(0.5), size - float2(0.5));
    float2 uvG = clamp(uv, float2(0.5), size - float2(0.5));
    float2 uvB = clamp(uv + n * ca, float2(0.5), size - float2(0.5));
    float3 refracted = float3(
        float(content.eval(uvR).r),
        float(content.eval(uvG).g),
        float(content.eval(uvB).b)
    );
    float veilAlpha = clamp(1.0 - 0.88 * held, 0.0, 1.0);
    float3 rgb = mix(refracted, fillColor.rgb, veilAlpha);

    // Subtle top/bottom specular highlight matching iOS UISwitch held lens
    float dDp = dPx / d;
    float spec = (params.z > 0.5 ? (0.22 + 0.30 * held) : 0.55)
        * pow(abs(n.y), 2.0) * exp(-dDp / 1.2);
    rgb = clamp(rgb + float3(spec), 0.0, 1.0);
    return half4(half3(rgb), half(1.0));
}
"""
}
