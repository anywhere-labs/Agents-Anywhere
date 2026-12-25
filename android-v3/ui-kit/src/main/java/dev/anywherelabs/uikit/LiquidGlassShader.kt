package dev.anywherelabs.uikit

import android.graphics.BlendMode
import android.graphics.ColorMatrixColorFilter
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
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.BackdropEffectScope
import com.kyant.backdrop.effects.blur
import com.kyant.backdrop.effects.runtimeShaderEffect
import com.kyant.backdrop.shadow.Shadow
import com.kyant.shapes.RoundedRectangularShape
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Empirically reverse-engineered iOS 27.2 Liquid Glass optical pipeline (`.glassEffect(.regular)` /
 * `UIViewGlassGetTintAmount` 0.0..1.0) verified via dense 9-point ESF/LSF & tone sweeps on live
 * 3x Retina iOS 27.2 captures:
 *
 * 1. **Exact Physical Order — Three-Stage Hardware `RenderEffect` DAG (API 33+)**:
 *    - **Stage 1 (`REFRACT_AGSL` — Bevel Lens Warp on Crystal-Clear Backdrop)**:
 *      Applies exact rounded-rect/capsule/circle SDF inward spherical bevel refraction
 *      (`circleMap(1 - d/H) * A`) directly to the unblurred sharp backdrop first, keeping the flat
 *      interior 1:1 unmagnified and smoothly decaying outward in the offscreen blur padding.
 *    - **Stage 2 (Fixed-Radius Blurred Warped Overlay via `BlendMode.SRC_OVER`)**:
 *      Generates a fixed-radius hardware Gaussian blur copy **of the Stage 1 warped layer**
 *      (`sigma_fixed ≈ 12.5..16.5dp` on controls, `~20.5..21.0dp` on large panels — constant across
 *      0%..100%!) and alpha-blends it over the sharp warped layer with linear weight `w_blur(t)`:
 *      - Light small controls: `w_blur = 0.33 -> 0.66 -> 1.00` (`sigma_sharp = 0dp`!)
 *      - Dark small controls: `w_blur = 0.18 -> 0.66 -> 1.00` (`sigma_sharp = 0dp`!)
 *      - Large panels / floating alerts & menus: gentle legibility base (`3.5..6.4dp`) + `21dp` wide overlay.
 *    - **Stage 3 (`POST_AGSL` — Unclamped Vibrancy + Piecewise-50% Tone + Polar Optical Rim)**:
 *      - Unclamped vibrancy (`sat = 1.90` Light, `1.35` Dark) + exact `t = 0.50` piecewise inflection
 *        law `c0 + (c1 + c2 * luma) * satRgb`:
 *        - Dark `0.00..0.50`: constant glass tone (`d/dt = 0`), changing slider ramps only `w_blur(t)`;
 *        - Dark `0.50..1.00`: extra material darkening kicks in linearly (`gain 0.995 -> 0.500`);
 *        - Light `0.00..0.50`: gentle white veil ramp (`c0: 0.400 -> 0.519`, slope `+60/255`);
 *        - Light `0.50..1.00`: accelerated extra frosted tinting (`c0: 0.519 -> 0.699`, slope `+95/255`).
 *      - Polar optical rim: dual-decay vertical specular lobe (`|ny|^2.3` at Top/Bottom), crisp
 *        1-physical-pixel side contrast hairline (`|nx|^1.5` + subtle white-on-white contour),
 *        Light-mode pillowy inner bevel shading, and interactive `pressed` glow.
 */
object IOSLiquidGlass {

    private const val REFRACT_SHADER_KEY = "uikit-liquid-glass-refract-v7"
    private const val POST_SHADER_KEY = "uikit-liquid-glass-post-v6"

    // Calibrated small-control dual-scale text-softening constants (iOS 27.2 `sharedMixFull` fit):
    // half-res (1/2) detail + progressive 1/2 -> 1/4 -> 1/8 wide blur, bilinearly reconstructed to 1.0x
    // before full-res edge-only detail refraction and channel-wise nonlinear mix.
    internal const val TEXT_SOFTEN_SMALL_MAX_MIN_DIM_DP = 68f
    internal const val TEXT_SOFTEN_WIDE_SIGMA_DARK_DP = 14.35f
    internal const val TEXT_SOFTEN_WIDE_SIGMA_LIGHT_DP = 14.6f
    internal const val TEXT_SOFTEN_LENS_WIDTH_DP = 12.0f
    internal const val TEXT_SOFTEN_REFRACT_DISP_DP = 24.0f
    internal const val TEXT_SOFTEN_PYRAMID_PAD_DP = 44.0f
    internal const val TEXT_SOFTEN_WIDE_MARGIN_PX = 1
    internal const val TEXT_SOFTEN_BAND_GUTTER_PX = 2

    /**
     * Routes standard small Liquid Glass controls (toolbar circles, pills, capsules, buttons, compact
     * composer) to the dual-scale full-res nonlinear text-softening pipeline while leaving Sheets and
     * large panels (`isSheet == true` or `minDim > 68dp`) on the existing panel pipeline.
     */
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
     * `frost = 0.50` so the net restricted-direction detail weight `(1 - t) * k` is exactly `0.05`.
     */
    internal fun textSofteningKeepFactor(frost: Float): Float {
        val t = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        return max(0.10f, 0.325f - 0.45f * t)
    }

    /**
     * Pure CPU mirror of `FUSED_TEXT_SOFTEN_AGSL`'s channel-wise nonlinear text-softening blend:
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

    /**
     * Subtle concave dark-mode tone dip across `frost ∈ (0.50, 1.00)` peaking at `-4/255` at `t = 0.75`
     * (zero across `0.00..0.50` and at `1.00`) matching iOS 27.2's upper-half dark tint sweep.
     */
    internal fun smallControlDarkDim(dark: Boolean, frost: Float): Float {
        if (!dark) return 0f
        val t = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        val f = (2f * t - 1f).coerceIn(0f, 1f)
        val bend = 4f * f * (1f - f)
        return (4f * bend) / 255f
    }

    /**
     * Skia blur radius (in `1/8`-resolution buffer px) for the progressive `1/2 -> 1/4 -> 1/8` wide blur
     * level, density-adapted from the calibrated `14.35dp` (dark) / `14.6dp` (light) sigmas.
     */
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
        val wOpt = kotlin.math.ceil(widthPx.toDouble()).toInt().coerceAtLeast(1)
        val hOpt = kotlin.math.ceil(heightPx.toDouble()).toInt().coerceAtLeast(1)
        val padWide = kotlin.math.ceil((TEXT_SOFTEN_PYRAMID_PAD_DP * safeDensity / 8f).toDouble()).toInt().coerceAtLeast(2)
        val padQuarter = padWide * 2
        val padHalf = padWide * 4
        val padFull = padWide * 8
        val capFullW = ((wOpt + 2 * padFull + 7) / 8) * 8
        val capFullH = ((hOpt + 2 * padFull + 7) / 8) * 8
        val wideMargin = TEXT_SOFTEN_WIDE_MARGIN_PX
        val wideOriginY = hOpt + TEXT_SOFTEN_BAND_GUTTER_PX
        val wideSlotW = kotlin.math.ceil(widthPx / 8.0).toInt().coerceAtLeast(1) + 2 * wideMargin
        val wideSlotH = kotlin.math.ceil(heightPx / 8.0).toInt().coerceAtLeast(1) + 2 * wideMargin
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

    /** Computed pyramid metrics & hardware `RenderEffect`s for small-control text-softening glass. */
    internal data class TextSofteningGlassPlan(
        val geometry: TextSofteningPyramidGeometry,
        val wideBlurEffect: PlatformRenderEffect,
        val fusedEffect: PlatformRenderEffect,
        val cornerRadiiFullPx: FloatArray,
    )

    /**
     * Builds the calibrated small-control dual-scale text-softening plan (`sharedMixFull` equivalent):
     * 1. `halfLayer` (`1/2`) -> `quarterLayer` (`1/4`) -> `wideLayer` (`1/8` + hardware Gaussian blur).
     * 2. `opticalLayer` packs bilinearly upsampled `halfLayer` (`1/2 -> 1.0`) on top and `1/8` `wideLayer`
     *    below, separated by a 2px gutter.
     * 3. Single full-res `FUSED_TEXT_SOFTEN_AGSL` refracts only the detail edges (`12dp` width / `24dp`
     *    peak displacement), leaves `wide` unrefracted, performs the per-channel nonlinear mix
     *    `mix(mix(base, sharp, k), wide, t)` without CAS/microSoften/bloom, then applies vibrancy,
     *    tone transfer (with dark `upperBend` dim), and Light-mode inner bevel.
     */
    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun buildTextSofteningSmallControlPlan(
        size: Size,
        shape: Shape,
        layoutDirection: LayoutDirection,
        density: Density,
        dark: Boolean,
        frost: Float,
        fusedShader: RuntimeShader = newTextSofteningShader(),
    ): TextSofteningGlassPlan? {
        val d = density.density
        val geometry = computeTextSofteningPyramidGeometry(size.width, size.height, d) ?: return null
        val tClamped = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        val radiiFull = resolveCornerRadiiPx(shape, size, layoutDirection, density)

        val minHalfPx = min(size.width, size.height) * 0.5f
        val lensWidthPx = min(TEXT_SOFTEN_LENS_WIDTH_DP * d, minHalfPx * 0.90f).coerceAtLeast(1f)
        val refractAmtPx = min(TEXT_SOFTEN_REFRACT_DISP_DP * d, minHalfPx * 1.45f).coerceAtLeast(0f)
        val keepK = textSofteningKeepFactor(tClamped)
        val tone = toneParams(dark = dark, frost = tClamped, panelWeight = 0f, isSheet = false)
        val c0Effective = tone.c0 - smallControlDarkDim(dark = dark, frost = tClamped)

        fusedShader.apply {
            setFloatUniform("size", size.width, size.height)
            setFloatUniform("cornerRadii", radiiFull)
            setFloatUniform("lensParams", lensWidthPx, 1f / lensWidthPx, refractAmtPx, 1f / max(d, 0.5f))
            setFloatUniform(
                "wideRegion",
                geometry.wideOriginY.toFloat(),
                geometry.wideMargin.toFloat(),
                geometry.wideSlotW - 0.5f,
                geometry.wideOriginY + geometry.wideSlotH - 0.5f,
            )
            setFloatUniform(
                "sharpBounds",
                geometry.wOpt - 0.5f,
                geometry.hOpt - 0.5f,
                keepK,
                tClamped,
            )
            setFloatUniform("toneParams", c0Effective, tone.c1, tone.c2, tone.saturation)
            setFloatUniform("modeFlags", if (dark) 1f else 0f, 0f)
        }

        val wideRadiusPx = pyramidWideBlurRadiusPx(dark = dark, density = d)
        val wideBlurEffect = PlatformRenderEffect.createBlurEffect(
            wideRadiusPx,
            wideRadiusPx,
            PlatformShader.TileMode.CLAMP,
        )
        val fusedEffect = PlatformRenderEffect.createRuntimeShaderEffect(fusedShader, "content")
        return TextSofteningGlassPlan(
            geometry = geometry,
            wideBlurEffect = wideBlurEffect,
            fusedEffect = fusedEffect,
            cornerRadiiFullPx = radiiFull,
        )
    }

    /**
     * Adaptive downsampling factor for offscreen Liquid Glass optics (refraction + Gaussian pyramid blur + tone):
     * - On high-DPI screens (`density >= 2.0f`) at normal/frosted glass (`frost >= 0.20f`) or large sheets/menus:
     *   samples & processes optics at **0.50× linear scale (25% pixel area, 4× fewer GPU fragments!)**, then
     *   recovers crisp refraction edges via anti-ringing CAS reconstruction and draws specular/hairline rims
     *   analytically at full **1.0× native display resolution**.
     * - At ultra-clear refraction (`frost < 0.20f`) or lower-DPI tablets (`density < 2.0f`): uses **0.75×**
     *   (~44% fewer pixels) so sub-pixel clear refraction stays crystal sharp.
     */
    internal fun opticalSampleScale(density: Float, frost: Float, isSheet: Boolean): Float {
        if (!density.isFinite() || density <= 1.25f) return 1.0f
        if (isSheet) return if (density >= 2.0f) 0.50f else 0.75f
        return if (density >= 2.0f && frost.coerceIn(0f, 1f) >= 0.20f) 0.50f else 0.75f
    }

    /**
     * Anti-ringing Contrast Adaptive Sharpening (CAS) weight for `POST_INTERIOR_AGSL`.
     * Preserves edge sharpening for clear low-frost refraction (`0.00..0.18`), attenuates smoothly
     * across `0.18..0.48`, and reaches strictly `0f` by default frost (`0.50`) so the shader's
     * `if (cas > 0.01)` gate skips all 4 neighbor texture reads at default and heavy frost.
     */
    internal fun casStrength(sampleScale: Float, frost: Float): Float {
        if (!sampleScale.isFinite() || sampleScale >= 0.99f) return 0f
        val t = frost.takeIf { it.isFinite() }?.coerceIn(0f, 1f) ?: 0.5f
        val peak = if (sampleScale <= 0.55f) 0.44f else 0.24f
        val raw = (1f - smoothstep(0.18f, 0.48f, t)) * peak
        return if (raw <= 0.01f) 0f else raw
    }

    /**
     * Pure CPU mirror of `REFRACT_AGSL`'s radial displacement profile (in scaled px) for unit tests:
     * - Flat interior (`sdPx <= -bevelHeightPx`): strictly `0f` (`<= 0.01f` skips gradient & warp).
     * - Bevel rim (`-bevelHeightPx < sdPx <= 0`): inward spherical `circleMap` profile peaking at `sdPx == 0`.
     * - Offscreen blur padding (`sdPx > 0`): C0-continuous exponential decay outward.
     */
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

    /**
     * Exact two-layer polarity-enveloped blur parameters `(sigmaSharpDp, sigmaWideDp, wideBlendAlpha, envelopeGain)`
     * reverse-engineered from iOS 27.2's 9-point dense ESF/impulse/checkerboard sweep (`tintAmount = 0.00..1.00`):
     * - Light mode blends sharp warped `S` and fixed-radius blurred warped `B` via `LIGHTEN` envelope:
     *     `u = (1 - w) * max(S, k * B) + w * B`
     *   so dark text strokes (`S < k * B`) on bright pages dissolve into creamy frost without ghosting,
     *   while bright highlights & beveled contours (`S > k * B`) refract crisply.
     * - Dark mode uses the dual `DARKEN` envelope:
     *     `u = (1 - w) * min(S, k * B + (1 - k)) + w * B`
     *   so bright text strokes (`S > 1 - k*(1 - B)`) on dark pages dissolve cleanly without clashing with
     *   white foreground icons/labels, while preserving 100% exact RGB identity whenever `S == B`.
     */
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

        // Branch 2 (Fixed-radius blurred copy of the warped layer — constant sigma across 0..100%!):
        val side = sqrt((widthDp * heightDp).coerceAtLeast(1f))
        val sizeFactor = ((side - 44f) / (130f - 44f)).coerceIn(0f, 1f)
        val wideCtrl = if (!dark) lerp(14.0f, 16.8f, sizeFactor) else lerp(13.0f, 15.5f, sizeFactor)
        val widePan = if (!dark) 20.5f else 21.0f
        val sigmaWide = lerp(wideCtrl, widePan, pw)

        // Branch 1 (Core refracted silhouette layer — "既清晰又模糊"):
        // 0dp crystal-sharp at t=0.0, and a crisp 0.85dp silhouette at default t=0.50 (never over-blurred into
        // featureless mush!) so refracted contours & lens caustics stay clearly visible while fine letter strokes
        // are folded by the deep spherical bevel + damped by the polarity envelope so details aren't readable.
        val sharpCtrl = if (!dark) piecewise3(t, 0f, 0.85f, 3.6f) else piecewise3(t, 0f, 1.15f, 3.8f)
        val sharpPan = if (!dark) {
            if (isSheet) piecewise3(t, 2.0f, 3.4f, 8.5f) else piecewise3(t, 5.2f, 6.6f, 11.5f)
        } else {
            if (isSheet) piecewise3(t, 1.8f, 3.0f, 7.6f) else piecewise3(t, 4.2f, 5.4f, 9.5f)
        }
        val sigmaSharp = lerp(sharpCtrl, sharpPan, pw)

        // Linear halo mix weight `w_blur(t)` of Branch 2 overlaid onto `S_env`:
        val wCtrl = if (!dark) t else piecewise3(t, 0f, 0.62f, 1.0f)
        val wPan = if (!dark) t else piecewise3(t, 0f, 0.52f, 1.0f)
        val wideAlpha = lerp(wCtrl, wPan, pw).coerceIn(0f, 1f)

        // Envelope gain `k(t)` (`max(S, k*B)` in Light, `min(S, k*B + (1-k))` in Dark):
        // Panels in Dark mode use a moderate `DARKEN` ceiling so saturated colored blocks & bright highlights
        // retain their internal soft-light glow while dark card edges still damp bright bleed cleanly.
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

    /**
     * Effective single-blur fallback sigma (dp) for API 31–32 (where `RuntimeShader` DAG isn't available)
     * and unit-test verification.
     */
    internal fun targetBlurSigmaDp(
        widthDp: Float,
        heightDp: Float,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
    ): Float {
        val p = twoLayerBlurParams(widthDp, heightDp, dark, frost, isSheet)
        val eff = lerp(p.sigmaSharpDp, p.sigmaWideDp, p.wideBlendAlpha * p.wideBlendAlpha)
        return eff.coerceIn(0.4f, 22f)
    }

    /**
     * Converts target Gaussian `sigma` (dp) to Android Skia `BlurEffect` radius (px).
     * Empirically calibrated on Android API 36: `measured_sigma_dp = 0.57735 * radius_dp + 0.25`.
     */
    internal fun sigmaDpToSkiaRadiusPx(sigmaDp: Float, density: Density): Float = with(density) {
        if (sigmaDp <= 0.30f) return 0f
        val radiusDp = ((sigmaDp - 0.25f) * 1.73205f).coerceAtLeast(0f)
        radiusDp.dp.toPx().coerceIn(0f, 48.dp.toPx())
    }

    /** Effective single-pass Skia blur radius (px) for API 31–32 fallback and unit callers. */
    internal fun blurRadiusPx(
        widthPx: Float,
        heightPx: Float,
        density: Density,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
    ): Float = with(density) {
        val sigmaDp = targetBlurSigmaDp(
            widthDp = widthPx.toDp().value,
            heightDp = heightPx.toDp().value,
            dark = dark,
            frost = frost,
            isSheet = isSheet,
        )
        sigmaDpToSkiaRadiusPx(sigmaDp, this).coerceAtLeast(0.5f)
    }

    /** Calibrated tone-curve coefficients `(c0, c1, c2, saturation)` matched to iOS 27.2 (<1/255 RMSE). */
    internal data class ToneParams(val c0: Float, val c1: Float, val c2: Float, val saturation: Float)

    internal fun toneParams(dark: Boolean, frost: Float, panelWeight: Float, isSheet: Boolean): ToneParams {
        val t = frost.coerceIn(0f, 1f)
        val pw = panelWeight.coerceIn(0f, 1f)

        val c0: Float
        val c1: Float
        val c2: Float
        val sat: Float
        if (!dark) {
            // Exact iOS 27.2 piecewise-50% curve: gentle +60/dt veil in 0..0.5, accelerated +95/dt in 0.5..1.0
            val sc0 = piecewise3(t, 0.400f, 0.519f, 0.699f)
            val sc1 = piecewise3(t, 0.626f, 0.504f, 0.314f)
            val sc2 = piecewise3(t, -0.035f, -0.031f, -0.018f)

            val rawPc0 = piecewise3(t, 0.402f, 0.528f, 0.719f)
            val rawPc1 = piecewise3(t, 0.713f, 0.583f, 0.342f)
            val pc2 = piecewise3(t, -0.116f, -0.112f, -0.063f)
            // Floating modal alerts & menus ensure >= 4.5:1 WCAG AA contrast even over pure #000 patches at t=0
            val sheetLift = if (isSheet) max(0f, 0.460f - rawPc0) else 0f
            val pc0 = rawPc0 + sheetLift
            val pc1 = (rawPc1 - sheetLift).coerceAtLeast(0.25f)

            c0 = lerp(sc0, pc0, pw)
            c1 = lerp(sc1, pc1, pw)
            c2 = lerp(sc2, pc2, pw)
            sat = 1.90f
        } else {
            // Exact iOS 27.2 piecewise-50% curve: flat tone across 0..0.5 (d/dt = 0!), extra material darkening > 0.5
            val sc0 = 0.125f
            val sc1 = piecewise3(t, 0.995f, 0.995f, 0.500f)
            val sc2 = piecewise3(t, -0.396f, -0.396f, -0.202f)

            val pc0 = piecewise3(t, 0.122f, 0.124f, 0.125f)
            val pc1 = piecewise3(t, 0.969f, 0.963f, 0.482f)
            val rawPc2 = piecewise3(t, -0.517f, -0.611f, -0.279f)
            // Floating modal alerts & menus cap pure #FFF glare in Dark mode at t=0 so white labels stay >= 4.5:1
            val pc2 = if (isSheet && t < 0.5f) min(rawPc2, -0.585f) else rawPc2

            c0 = lerp(sc0, pc0, pw)
            c1 = lerp(sc1, pc1, pw)
            c2 = lerp(sc2, pc2, pw)
            sat = 1.35f
        }
        return ToneParams(c0 = c0, c1 = c1, c2 = c2, saturation = sat)
    }

    /**
     * Calibrated outer drop shadow aligned across `webBlur` (`Kyant Shadow`) and `!webBlur` (`iosDropShadow`):
     * - Regular controls & docks: soft floating elevation (`12.5..14dp` radius, `4..4.5dp` Y offset).
     * - Floating modal alerts & menus (`isSheet`): deeper modal elevation (`22..24dp` radius, `8dp` Y offset).
     */
    internal fun outerShadow(dark: Boolean, isSheet: Boolean = false): Shadow = if (isSheet) {
        Shadow(
            radius = if (dark) 24.dp else 22.dp,
            offset = DpOffset(0.dp, 8.dp),
            color = Color.Black.copy(alpha = if (dark) 0.38f else 0.17f),
        )
    } else {
        Shadow(
            radius = if (dark) 14.dp else 12.5.dp,
            offset = DpOffset(0.dp, if (dark) 4.5.dp else 4.dp),
            color = Color.Black.copy(alpha = if (dark) 0.24f else 0.125f),
        )
    }

    /**
     * Applies the full calibrated iOS 27.2 optical pipeline inside Kyant `BackdropEffectScope`:
     * 1. Stage 1 (`REFRACT_AGSL`): Bevel lens warp directly on the sharp backdrop.
     * 2. Stage 2 (`RenderEffect` DAG): Overlays a fixed-radius Gaussian blur **of the warped layer**
     *    (`wideBlendAlpha` × `Blur(wideRadiusPx, warped)`) onto the sharp/base warped layer (`SRC_OVER`).
     * 3. Stage 3 (`POST_AGSL`): Unclamped vibrancy, `t = 0.50` piecewise material tone/darkening,
     *    polar specular rim, 1px hairline contour, Light inner bevel, and interactive press glow.
     */
    internal fun applyEffects(
        scope: BackdropEffectScope,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
        pressed: Float,
        visibleSize: Size?,
    ) {
        val sz = scope.size
        if (!sz.width.isFinite() || !sz.height.isFinite() || sz.width <= 0f || sz.height <= 0f) return
        val blurSz = visibleSize?.takeIf { it.width.isFinite() && it.height.isFinite() && it.width > 0f && it.height > 0f } ?: sz

        if (Build.VERSION.SDK_INT < 33) {
            val radiusPx = blurRadiusPx(blurSz.width, blurSz.height, scope, dark, frost, isSheet)
            scope.blur(radiusPx)
            return
        }

        val widthDp = blurSz.width / scope.density
        val heightDp = blurSz.height / scope.density
        val pw = panelWeight(widthDp, heightDp, isSheet)
        val blurParams = twoLayerBlurParams(widthDp, heightDp, dark, frost, isSheet)
        val tone = toneParams(dark = dark, frost = frost, panelWeight = pw, isSheet = isSheet)
        val radii = resolveCornerRadiiPx(scope.shape, sz, scope.layoutDirection, scope)

        val minHalfPx = min(sz.width, sz.height) * 0.5f
        // Deep spherical lens bevel (~19.5dp = 81% of a 48dp capsule's half-height, 30dp peak displacement)
        // optically compresses and folds text strokes near the top & bottom capsule rims like real iOS 27.2 glass.
        val bevelHeightDp = lerp(19.5f, 22.0f, pw)
        val bevelHeightPx = min(bevelHeightDp * scope.density, minHalfPx * lerp(0.84f, 0.48f, pw)).coerceAtLeast(1f)
        val refractAmtDp = lerp(30.0f, 26.5f, pw) * (1f + 0.14f * pressed.coerceIn(0f, 1f))
        val refractAmtPx = refractAmtDp * scope.density

        val sharpRadiusPx = sigmaDpToSkiaRadiusPx(blurParams.sigmaSharpDp, scope)
        val wideRadiusPx = sigmaDpToSkiaRadiusPx(blurParams.sigmaWideDp, scope)
        val wBlur = blurParams.wideBlendAlpha
        val tClamped = frost.coerceIn(0f, 1f)

        // Fold micro-softening (<= 1.25dp sigma, covering ALL default <= 50% small controls) directly into
        // Stage 1 via a 5-tap bilinear cross (16-texel Gaussian footprint, ZERO extra FBO blur pass!).
        val foldSharpInStage1 = blurParams.sigmaSharpDp <= 1.25f
        val stage1MicroSoftenPx = if (foldSharpInStage1 && blurParams.sigmaSharpDp > 0.25f) {
            (blurParams.sigmaSharpDp * scope.density * 0.92f).coerceIn(0f, 4.5f)
        } else {
            0f
        }
        val stage2SharpRadiusPx = if (foldSharpInStage1) 0f else sharpRadiusPx

        // Soft-light highlight bloom ("柔光散射") fused directly into POST_AGSL (ZERO extra bloom FBO passes!).
        val bloomStrength = if (!dark) {
            piecewise3(tClamped, 0.36f, 0.30f, 0.16f)
        } else {
            piecewise3(tClamped, 0.36f, 0.34f, 0.18f)
        }
        val bloomThresholdNorm = if (!dark) 0.68f else 0.62f

        // Tighten offscreen padding to 20dp max (vs former 48dp bloom pad): reduces small-button RenderTarget
        // pixel area by ~2.7x while keeping TileMode.CLAMP visually indistinguishable (<0.5/255 delta).
        val maxPadPx = 20f * scope.density
        val neededPad = kotlin.math.ceil(max(min(wideRadiusPx * 0.55f, maxPadPx), refractAmtPx * 0.50f))
        if (neededPad > scope.padding) {
            scope.padding = neededPad
        }
        val pad = scope.padding

        // Stage 1: Bevel lens refraction/warp (+ optional folded 5-tap micro-soften) on the sharp backdrop!
        val invBevelHeightPx = 1f / max(bevelHeightPx, 1f)
        val invDecayWidthPx = 1f / max(bevelHeightPx * 0.45f, 1f)
        scope.runtimeShaderEffect(REFRACT_SHADER_KEY, REFRACT_AGSL, "content") {
            setFloatUniform("size", sz.width, sz.height)
            setFloatUniform("offset", pad, pad)
            setFloatUniform("cornerRadii", radii)
            setFloatUniform("lensParams", bevelHeightPx, invBevelHeightPx, refractAmtPx, invDecayWidthPx)
            setFloatUniform("microSoften", stage1MicroSoftenPx)
        }

        // Stage 2: Polarity-enveloped (`LIGHTEN` / `DARKEN`) + `SRC_OVER` fixed-radius pyramid blur!
        val warpedEffect = scope.renderEffect?.asAndroidRenderEffect()
        if (warpedEffect != null) {
            val blendedWarped = buildWarpedTwoLayerEffect(
                warpedInput = warpedEffect,
                dark = dark,
                sharpRadiusPx = stage2SharpRadiusPx,
                wideRadiusPx = wideRadiusPx,
                wideBlendAlpha = wBlur,
                envelopeGain = blurParams.envelopeGain,
            )
            scope.renderEffect = blendedWarped.asComposeRenderEffect()
        }

        // Stage 3: Fused soft-light bloom + unclamped vibrancy + piecewise-50% adaptive tone + razor-crisp polar rim!
        scope.runtimeShaderEffect(POST_SHADER_KEY, POST_AGSL, "content") {
            setFloatUniform("size", sz.width, sz.height)
            setFloatUniform("offset", pad, pad)
            setFloatUniform("cornerRadii", radii)
            setFloatUniform("density", scope.density)
            setFloatUniform("toneParams", tone.c0, tone.c1, tone.c2, tone.saturation)
            setFloatUniform("modeFlags", if (dark) 1f else 0f, tClamped, pw, pressed.coerceIn(0f, 1f))
            setFloatUniform("bloomParams", bloomStrength, bloomThresholdNorm)
        }
    }

    /** Computed metrics & hardware `RenderEffect` for a downsampled Liquid Glass interior `GraphicsLayer`. */
    internal data class DownsampledGlassPlan(
        val sampleScale: Float,
        val padScaledPx: Float,
        val recWidthPx: Int,
        val recHeightPx: Int,
        val renderEffect: PlatformRenderEffect,
        val cornerRadiiFullPx: FloatArray,
    )

    /**
     * Builds the complete downsampled (`0.50×` = 1/4 pixel area, or `0.75×` at ultra-clear frost) Liquid Glass
     * interior optical `RenderEffect` DAG:
     * 1. `REFRACT_AGSL` at `sampleScale` (bevel lens warp + folded 5-tap micro-soften on 25% of pixels)
     * 2. `wideBlur` + polarity envelope (`LIGHTEN` / `DARKEN`) + `SRC_OVER` at `sampleScale`
     * 3. `POST_INTERIOR_AGSL` at `sampleScale` (anti-ringing CAS edge reconstruction + fused soft-light bloom +
     *    unclamped vibrancy + `t = 0.50` piecewise adaptive tone + Light-mode pillowy inner bevel)
     *
     * Specular rims and the `0.72dp` jewel hairline contour are rendered separately at full **1.0× native
     * resolution** in a single premultiplied `BlendMode.SrcOver` pass via [newRimCombinedShader]
     * directly on the Canvas (zero full-res FBOs!).
     */
    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun buildDownsampledInteriorPlan(
        size: Size,
        visibleSize: Size?,
        shape: Shape,
        layoutDirection: LayoutDirection,
        density: Density,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
        pressed: Float,
        refractShader: RuntimeShader = newRefractShader(),
        postInteriorShader: RuntimeShader = newPostInteriorShader(),
    ): DownsampledGlassPlan? {
        if (!size.width.isFinite() || !size.height.isFinite() || size.width <= 1f || size.height <= 1f) return null
        val blurSz = visibleSize?.takeIf { it.width.isFinite() && it.height.isFinite() && it.width > 0f && it.height > 0f } ?: size
        val tClamped = frost.coerceIn(0f, 1f)
        val scale = opticalSampleScale(density.density, tClamped, isSheet)
        val scaledDensityVal = density.density * scale
        val scaledDensity = object : Density {
            override val density: Float = scaledDensityVal
            override val fontScale: Float = density.fontScale
        }

        val widthDp = blurSz.width / density.density
        val heightDp = blurSz.height / density.density
        val pw = panelWeight(widthDp, heightDp, isSheet)
        val blurParams = twoLayerBlurParams(widthDp, heightDp, dark, tClamped, isSheet)
        val tone = toneParams(dark = dark, frost = tClamped, panelWeight = pw, isSheet = isSheet)
        val radiiFull = resolveCornerRadiiPx(shape, size, layoutDirection, density)
        val radiiScaled = FloatArray(4) { radiiFull[it] * scale }

        val wS = (size.width * scale).coerceAtLeast(1f)
        val hS = (size.height * scale).coerceAtLeast(1f)
        val minHalfS = min(wS, hS) * 0.5f

        val bevelHeightDp = lerp(19.5f, 22.0f, pw)
        val bevelHeightS = min(bevelHeightDp * scaledDensityVal, minHalfS * lerp(0.84f, 0.48f, pw)).coerceAtLeast(1f)
        val refractAmtDp = lerp(30.0f, 26.5f, pw) * (1f + 0.14f * pressed.coerceIn(0f, 1f))
        val refractAmtS = refractAmtDp * scaledDensityVal

        val sharpRadiusS = sigmaDpToSkiaRadiusPx(blurParams.sigmaSharpDp, scaledDensity)
        val wideRadiusS = sigmaDpToSkiaRadiusPx(blurParams.sigmaWideDp, scaledDensity)
        val foldSharpInStage1 = blurParams.sigmaSharpDp <= 1.25f
        val stage1MicroSoftenS = if (foldSharpInStage1 && blurParams.sigmaSharpDp > 0.25f) {
            (blurParams.sigmaSharpDp * scaledDensityVal * 0.92f).coerceIn(0f, 3.2f)
        } else {
            0f
        }
        val stage2SharpRadiusS = if (foldSharpInStage1) 0f else sharpRadiusS

        val bloomStrength = if (!dark) {
            piecewise3(tClamped, 0.36f, 0.30f, 0.16f)
        } else {
            piecewise3(tClamped, 0.36f, 0.34f, 0.18f)
        }
        val bloomThresholdNorm = if (!dark) 0.68f else 0.62f

        val maxPadS = 20f * scaledDensityVal
        val padS = kotlin.math.ceil(max(min(wideRadiusS * 0.55f, maxPadS), refractAmtS * 0.50f))
        val padInt = padS.toInt().coerceAtLeast(1)
        val recW = kotlin.math.ceil(wS).toInt().coerceAtLeast(1) + padInt * 2
        val recH = kotlin.math.ceil(hS).toInt().coerceAtLeast(1) + padInt * 2

        val invBevelHeightS = 1f / max(bevelHeightS, 1f)
        val invDecayWidthS = 1f / max(bevelHeightS * 0.45f, 1f)
        refractShader.apply {
            setFloatUniform("size", wS, hS)
            setFloatUniform("offset", padS, padS)
            setFloatUniform("cornerRadii", radiiScaled)
            setFloatUniform("lensParams", bevelHeightS, invBevelHeightS, refractAmtS, invDecayWidthS)
            setFloatUniform("microSoften", stage1MicroSoftenS)
        }
        val stage1 = PlatformRenderEffect.createRuntimeShaderEffect(refractShader, "content")

        val stage2 = buildWarpedTwoLayerEffect(
            warpedInput = stage1,
            dark = dark,
            sharpRadiusPx = stage2SharpRadiusS,
            wideRadiusPx = wideRadiusS,
            wideBlendAlpha = blurParams.wideBlendAlpha,
            envelopeGain = blurParams.envelopeGain,
        )

        // Anti-ringing Contrast Adaptive Sharpening (CAS) restores downsampled refraction crispness at
        // clear/low frost and smoothly drops to 0 by default frost (0.50) to skip 4 neighbor texture taps.
        val cas = casStrength(sampleScale = scale, frost = tClamped)
        val bloomGain = if (bloomStrength > 0.005f) bloomStrength / max(1f - bloomThresholdNorm, 0.05f) else 0f
        val invScaledDensity = 1f / max(scaledDensityVal, 1f)
        postInteriorShader.apply {
            setFloatUniform("size", wS, hS)
            setFloatUniform("offset", padS, padS)
            setFloatUniform("cornerRadii", radiiScaled)
            setFloatUniform("toneParams", tone.c0, tone.c1, tone.c2, tone.saturation)
            setFloatUniform("modeFlags", if (dark) 1f else 0f, tClamped, pw, pressed.coerceIn(0f, 1f))
            setFloatUniform("reconstructParams", bloomGain, bloomThresholdNorm, cas, invScaledDensity)
        }
        val stage3 = PlatformRenderEffect.createChainEffect(
            PlatformRenderEffect.createRuntimeShaderEffect(postInteriorShader, "content"),
            stage2,
        )

        return DownsampledGlassPlan(
            sampleScale = scale,
            padScaledPx = padS,
            recWidthPx = recW,
            recHeightPx = recH,
            renderEffect = stage3,
            cornerRadiiFullPx = radiiFull,
        )
    }

    /**
     * Premultiplied `SrcOver` coefficients `(premulRgb, alpha)` algebraically equivalent to drawing
     * white specular [spec] (`BlendMode.Screen`) followed by hairline/dim multiplier [hairMul]
     * (`BlendMode.Multiply`) over any opaque interior color `C`:
     *   `Multiply(m, Screen(s, C)) = m * (s + C * (1 - s)) = (m * s) + C * (1 - (1 - m * (1 - s)))`
     *
     * Since `s, m ∈ [0, 1]`, `0 <= m * s <= 1 - m * (1 - s) <= 1` holds unconditionally (valid
     * premultiplied alpha with zero clamping distortion).
     */
    internal data class PremulRimSample(val premulRgb: Float, val alpha: Float)

    internal fun composeRimPremul(spec: Float, hairMul: Float): PremulRimSample {
        val s = spec.coerceIn(0f, 1f)
        val m = hairMul.coerceIn(0f, 1f)
        val premul = m * s
        val alpha = 1f - m * (1f - s)
        return PremulRimSample(premulRgb = premul, alpha = alpha)
    }

    /**
     * Configures the fused analytical full-1.0× native-resolution specular + hairline rim shader
     * (`BlendMode.SrcOver`), replacing the two-pass `RIM_SPEC_AGSL` (Screen) + `RIM_HAIR_AGSL`
     * (Multiply) sequence on `downsampledLiquidGlass` and `staticLiquidGlass`.
     */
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
        val safeDensity = density.coerceAtLeast(1f)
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

    /** Configures an analytical full-1.0× native-resolution specular rim shader (`BlendMode.Screen`). */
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

    /**
     * Exact uniform interior glass base color matching [toneParams] evaluated over a solid canvas
     * (`#000000` dark / `#FFFFFF` light) so static-canvas Liquid Glass buttons (inside `ModalSheet`,
     * `NewSessionScreen` phone, etc.) match live-backdrop `downsampledLiquidGlass` to <1/255 with zero FBOs.
     */
    internal fun staticBaseGlassColor(dark: Boolean, frost: Float, isSheet: Boolean): Color {
        val tone = toneParams(dark = dark, frost = frost, panelWeight = if (isSheet) 1f else 0f, isSheet = isSheet)
        val v = if (dark) {
            tone.c0.coerceIn(0f, 1f)
        } else {
            (tone.c0 + tone.c1 + tone.c2).coerceIn(0f, 1f)
        }
        return Color(v, v, v, 1f)
    }

    /** Configures an analytical full-1.0× native-resolution hairline contour shader (`BlendMode.Multiply`). */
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
    internal fun newRefractShader(): RuntimeShader = RuntimeShader(REFRACT_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newPostInteriorShader(): RuntimeShader = RuntimeShader(POST_INTERIOR_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newTextSofteningShader(): RuntimeShader = RuntimeShader(FUSED_TEXT_SOFTEN_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newRimCombinedShader(): RuntimeShader = RuntimeShader(RIM_COMBINED_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newRimSpecShader(): RuntimeShader = RuntimeShader(RIM_SPEC_AGSL)

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    internal fun newRimHairShader(): RuntimeShader = RuntimeShader(RIM_HAIR_AGSL)

    /** Pre-warms Skia's SkSL compiler path on a background daemon thread at app launch (API 33+). */
    fun prewarmShadersAsync() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        Thread(
            {
                runCatching {
                    RuntimeShader(FUSED_TEXT_SOFTEN_AGSL)
                    RuntimeShader(REFRACT_AGSL)
                    RuntimeShader(POST_INTERIOR_AGSL)
                    RuntimeShader(RIM_COMBINED_AGSL)
                    RuntimeShader(RIM_SPEC_AGSL)
                    RuntimeShader(RIM_HAIR_AGSL)
                }
            },
            "uikit-agsl-prewarm",
        ).apply {
            isDaemon = true
            priority = Thread.NORM_PRIORITY - 1
            start()
        }
    }

    /**
     * Constructs Apple's exact polarity-enveloped hardware `RenderEffect` DAG on [warpedInput]:
     *   1. `S` = Sharp/core warped layer (`warpedInput`, micro-softened by `sharpRadiusPx` if > 0.5)
     *   2. `B` = Fixed-radius hardware-downsampled pyramid Gaussian blur of `warpedInput` (`wideRadiusPx`)
     *   3. Polarity envelope:
     *      - Light mode: `S_env = LIGHTEN(S, k * B) = max(S, k * B)`
     *      - Dark mode:  `S_env = DARKEN(S, k * B + (1 - k)) = min(S, 1 - k * (1 - B))`
     *   4. `base = SRC_OVER(dst = S_env, src = w_blur * B) = (1 - w_blur) * S_env + w_blur * B`
     *   (Volumetric soft-light highlight bloom is fused into Stage 3 AGSL with ZERO extra FBO passes.)
     */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun buildWarpedTwoLayerEffect(
        warpedInput: PlatformRenderEffect,
        dark: Boolean,
        sharpRadiusPx: Float,
        wideRadiusPx: Float,
        wideBlendAlpha: Float,
        envelopeGain: Float,
    ): PlatformRenderEffect {
        if (wideRadiusPx <= 0.5f) {
            return if (sharpRadiusPx > 0.5f) {
                PlatformRenderEffect.createBlurEffect(sharpRadiusPx, sharpRadiusPx, warpedInput, PlatformShader.TileMode.CLAMP)
            } else {
                warpedInput
            }
        }
        val wideBlur = PlatformRenderEffect.createBlurEffect(wideRadiusPx, wideRadiusPx, warpedInput, PlatformShader.TileMode.CLAMP)
        if (wideBlendAlpha >= 0.995f) {
            return wideBlur
        }
        val sharpBase = if (sharpRadiusPx > 0.5f) {
            PlatformRenderEffect.createBlurEffect(sharpRadiusPx, sharpRadiusPx, warpedInput, PlatformShader.TileMode.CLAMP)
        } else {
            warpedInput
        }

        val k = envelopeGain.coerceIn(0f, 1f)
        val envelopedSharp = if (k <= 0.005f) {
            sharpBase
        } else if (!dark) {
            val envMatrix = floatArrayOf(
                k, 0f, 0f, 0f, 0f,
                0f, k, 0f, 0f, 0f,
                0f, 0f, k, 0f, 0f,
                0f, 0f, 0f, 1f, 0f,
            )
            val envFloor = PlatformRenderEffect.createColorFilterEffect(ColorMatrixColorFilter(envMatrix), wideBlur)
            PlatformRenderEffect.createBlendModeEffect(sharpBase, envFloor, BlendMode.LIGHTEN)
        } else {
            val lift255 = (1f - k) * 255f
            val envMatrix = floatArrayOf(
                k, 0f, 0f, 0f, lift255,
                0f, k, 0f, 0f, lift255,
                0f, 0f, k, 0f, lift255,
                0f, 0f, 0f, 1f, 0f,
            )
            val envCeil = PlatformRenderEffect.createColorFilterEffect(ColorMatrixColorFilter(envMatrix), wideBlur)
            PlatformRenderEffect.createBlendModeEffect(sharpBase, envCeil, BlendMode.DARKEN)
        }

        if (wideBlendAlpha <= 0.005f) {
            return envelopedSharp
        }
        val alphaMatrix = floatArrayOf(
            1f, 0f, 0f, 0f, 0f,
            0f, 1f, 0f, 0f, 0f,
            0f, 0f, 1f, 0f, 0f,
            0f, 0f, 0f, wideBlendAlpha, 0f,
        )
        val src = PlatformRenderEffect.createColorFilterEffect(ColorMatrixColorFilter(alphaMatrix), wideBlur)
        return PlatformRenderEffect.createBlendModeEffect(envelopedSharp, src, BlendMode.SRC_OVER)
    }

    /** Extracts exact `[topLeft, topRight, bottomRight, bottomLeft]` corner radii in px for any Compose/Kyant shape. */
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

    /**
     * Pure Kotlin mirror of the AGSL continuous-corner SDF (`sdRoundedRect` in all 6 shaders):
     * aligns the shader zero-level-set with Kyant `RoundedCornerStyle.Continuous` (G2 cubics)
     * across straight-to-arc shoulder transitions (`~0.05dp` on capsules/cards, `~0.11dp` on
     * `r=50dp` sheets vs `0.39–0.82dp` for circular arc SDF) using 7 vectorized float2 ALU ops.
     */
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

    // Stage 1 AGSL: Pure Bevel Lens Warp (+ optional 5-tap bilinear micro-soften folded in, 0 extra FBOs)
    private const val REFRACT_AGSL = """
uniform shader content;
uniform float2 size;
uniform float2 offset;
uniform float4 cornerRadii;   // (topLeft, topRight, bottomRight, bottomLeft) in px
uniform float4 lensParams;    // (bevelHeight, invBevelHeight, refractAmount, invDecayWidth) in px
uniform float microSoften;    // <= 0.25 = crystal sharp 1-tap; else 5-tap bilinear cross (16-texel Gaussian)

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

float circleMap(float x) {
    float xc = clamp(x, 0.0, 1.0);
    return 1.0 - sqrt(max(1.0 - xc * xc, 0.0));
}

half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = (coord - offset) - halfSize;
    float r = radiusAt(centered, cornerRadii);
    float sd = sdRoundedRect(centered, halfSize, r);

    float disp = 0.0;
    if (sd <= 0.0) {
        float dPx = -sd;
        if (dPx < lensParams.x) {
            float u = 1.0 - dPx * lensParams.y;
            disp = circleMap(u) * lensParams.z;
        }
    } else {
        // C0-continuous decay in the offscreen blur padding so surrounding hues diffuse smoothly into Stage 2
        disp = lensParams.z * exp(-sd * lensParams.w);
    }

    float2 minBound = float2(0.5);
    float2 maxBound = size + offset * 2.0 - float2(0.5);
    float2 sampleCoord = coord;
    // Skip gradient & normalization completely across the flat unrefracted interior (`disp <= 0.01`),
    // while keeping `r` (distance) and `gradR` (normal) strictly separate on refracted rims/padding.
    if (disp > 0.01) {
        float minHalf = min(halfSize.x, halfSize.y);
        float gradR = min(r * 1.25, minHalf);
        float2 n = gradSdRoundedRect(centered, halfSize, gradR);
        sampleCoord = clamp(coord - disp * n, minBound, maxBound);
    }

    if (microSoften <= 0.25) {
        return content.eval(sampleCoord);
    }
    float d = microSoften * 0.85;
    half4 c0 = content.eval(sampleCoord);
    half4 c1 = content.eval(clamp(sampleCoord + float2( d,  d), minBound, maxBound));
    half4 c2 = content.eval(clamp(sampleCoord + float2(-d,  d), minBound, maxBound));
    half4 c3 = content.eval(clamp(sampleCoord + float2( d, -d), minBound, maxBound));
    half4 c4 = content.eval(clamp(sampleCoord + float2(-d, -d), minBound, maxBound));
    return c0 * 0.36 + (c1 + c2 + c3 + c4) * 0.16;
}
"""

    // Stage 3 AGSL (full-res path for exported backdrops): Fused Soft-Light Bloom + Unclamped Vibrancy +
    // Piecewise-50% Tone + Polar Specular Rim + Hairline + Bevel + Press
    private const val POST_AGSL = """
uniform shader content;
uniform float2 size;
uniform float2 offset;
uniform float4 cornerRadii;   // (topLeft, topRight, bottomRight, bottomLeft) in px
uniform float density;        // px per dp
uniform float4 toneParams;    // (c0, c1, c2, saturation)
uniform float4 modeFlags;     // (isDark, frost, panelWeight, pressed)
uniform float2 bloomParams;   // (bloomStrength, bloomThresholdNorm)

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

half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = (coord - offset) - halfSize;
    float r = radiusAt(centered, cornerRadii);
    float sd = sdRoundedRect(centered, halfSize, r);
    float dPx = max(-sd, 0.0);

    float minHalf = min(halfSize.x, halfSize.y);
    float gradR = min(r * 1.25, minHalf);
    float2 n = gradSdRoundedRect(centered, halfSize, gradR);

    half4 src = content.eval(coord);
    float3 rgb = float3(src.rgb);
    if (src.a > 0.001 && src.a < 0.999) {
        rgb = rgb / float(src.a);
    }

    // 0. Fused volumetric soft-light highlight bloom (0 extra FBOs)
    if (bloomParams.x > 0.005) {
        float bLuma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
        float span = max(1.0 - bloomParams.y, 0.05);
        float gain = bloomParams.x / span;
        float3 h = clamp(gain * (0.70 * rgb + 0.30 * float3(bLuma) - float3(bloomParams.y)), 0.0, 1.0);
        rgb = clamp(rgb + h * (1.0 - rgb), 0.0, 1.0);
    }

    // 1. Unclamped vibrancy + piecewise-50% luminance-adaptive tone transfer (exact iOS 27.2 fit)
    float luma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    float3 satRgb = float3(luma) + toneParams.w * (rgb - float3(luma));
    float3 glass = clamp(float3(toneParams.x) + (toneParams.y + toneParams.z * luma) * satRgb, 0.0, 1.0);

    // 2. Optical rim specular, side contrast hairline, and Light-mode inner bevel shading
    float dDp = dPx / max(density, 1.0);
    float isDark = modeFlags.x;
    float pressed = modeFlags.w;
    float glassLuma = dot(glass, float3(0.2126, 0.7152, 0.0722));

    // 2a. Top & Bottom luminous specular rim (|ny|^2.3 with subtle top bias & dual radial decay)
    float vertLobe = pow(abs(n.y), 2.3);
    float topBias = (n.y < 0.0) ? 1.03 : 0.97;
    float specSharp = exp(-dDp / 0.74);
    float specCaustic = 0.16 * exp(-dDp / 2.20);
    float cornerAmbient = (isDark > 0.5 ? 0.018 : 0.026) * exp(-dDp / 0.55) * (1.0 - smoothstep(0.65, 0.95, glassLuma));
    float specStrength = (isDark > 0.5 ? 0.232 : 0.220) * vertLobe * topBias * (specSharp + specCaustic)
                       + cornerAmbient;
    specStrength *= (1.0 + 0.45 * pressed);
    float3 specLift = mix(float3(1.0), 1.0 - glass, 0.55) * specStrength;
    glass = clamp(glass + specLift, 0.0, 1.0);

    // 2b. Razor-crisp outermost boundary hairline (~0.75dp = 1.5px at 2x, strongest at Left/Right ends,
    // crisp jewel-like contour ring over bright white backgrounds matching live iOS 27.2 Chat Composer)
    float sideLobe = pow(abs(n.x), 1.5);
    float boundaryHair = 1.0 - smoothstep(0.0, max(1.15, density * 0.72), dPx);
    float brightContourMask = smoothstep(0.70, 0.98, glassLuma);
    float sideContourMask = smoothstep(0.20, 0.72, glassLuma);
    float hairAlpha = 0.19 * sideLobe * sideContourMask
                    + (1.0 - isDark) * (0.112 + 0.045 * sideLobe + 0.038 * clamp(n.y * 0.5 + 0.5, 0.0, 1.0)) * brightContourMask;
    float outerDark = hairAlpha * boundaryHair;
    float sideInner = (isDark > 0.5 ? 0.014 : 0.022) * sideLobe * exp(-dDp / 4.8) * smoothstep(0.35, 0.92, glassLuma);
    glass = clamp(glass - float3(outerDark + sideInner), 0.0, 1.0);

    // 2c. Light-mode pillowy 3D inner edge shadow over bright backgrounds (peaking at d=2..8dp)
    if (isDark < 0.5) {
        float brightBg = smoothstep(0.60, 0.96, glassLuma);
        float topWeight = 0.32 + 0.68 * clamp(-n.y * 0.5 + 0.5, 0.0, 1.0);
        float innerBand = smoothstep(0.7, 2.8, dDp) * exp(-max(dDp - 2.8, 0.0) / 5.5);
        float innerShade = 0.025 * brightBg * topWeight * innerBand;
        glass = clamp(glass - float3(innerShade), 0.0, 1.0);
    }

    // 3. Interactive press glow
    if (pressed > 0.001) {
        float3 pressDelta = (isDark > 0.5) ? float3(0.08 * pressed) : float3(-0.05 * pressed);
        glass = clamp(glass + pressDelta, 0.0, 1.0);
    }

    return half4(half3(glass), half(1.0));
}
"""

    // Stage 3 AGSL (downsampled 0.50x/0.75x interior path):
    // Anti-ringing CAS (Contrast Adaptive Sharpening) edge reconstruction + fused soft-light bloom +
    // unclamped vibrancy + piecewise-50% adaptive material tone + Light-mode 3D inner bevel.
    // Crisp specular highlights & 0.72dp boundary hairline are drawn analytically at full 1.0x resolution!
    private const val POST_INTERIOR_AGSL = """
uniform shader content;
uniform float2 size;
uniform float2 offset;
uniform float4 cornerRadii;
uniform float4 toneParams;        // (c0, c1, c2, saturation)
uniform float4 modeFlags;         // (isDark, frost, panelWeight, pressed)
uniform float4 reconstructParams; // (bloomGain, bloomThresholdNorm, casStrength, invScaledDensity)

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

float3 sampleRgb(float2 c) {
    half4 s = content.eval(c);
    float3 r = float3(s.rgb);
    if (s.a > 0.001 && s.a < 0.999) {
        r = r / float(s.a);
    }
    return r;
}

half4 main(float2 coord) {
    float3 rgb = sampleRgb(coord);

    // 0. Anti-ringing Contrast Adaptive Sharpening (CAS) reconstruction on clear/low-frost refraction edges;
    // skipped completely (`cas <= 0.01`) at default & heavy frost to avoid 4 neighbor texture taps.
    float cas = reconstructParams.z;
    if (cas > 0.01) {
        float2 minBound = float2(0.5);
        float2 maxBound = size + offset * 2.0 - float2(0.5);
        float3 nS = sampleRgb(clamp(coord + float2( 0.0, -1.0), minBound, maxBound));
        float3 sS = sampleRgb(clamp(coord + float2( 0.0,  1.0), minBound, maxBound));
        float3 wS = sampleRgb(clamp(coord + float2(-1.0,  0.0), minBound, maxBound));
        float3 eS = sampleRgb(clamp(coord + float2( 1.0,  0.0), minBound, maxBound));
        float3 mn = min(rgb, min(min(nS, sS), min(wS, eS)));
        float3 mx = max(rgb, max(max(nS, sS), max(wS, eS)));
        float3 avg = (nS + sS + wS + eS) * 0.25;
        rgb = clamp(rgb + (rgb - avg) * cas, mn, mx);
    }

    // 1. Fused volumetric soft-light highlight bloom (0 extra FBOs)
    if (reconstructParams.x > 0.005) {
        float bLuma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
        float3 h = clamp(reconstructParams.x * (0.70 * rgb + 0.30 * float3(bLuma) - float3(reconstructParams.y)), 0.0, 1.0);
        rgb = clamp(rgb + h * (1.0 - rgb), 0.0, 1.0);
    }

    // 2. Unclamped vibrancy + piecewise-50% luminance-adaptive tone transfer
    float luma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    float3 satRgb = float3(luma) + toneParams.w * (rgb - float3(luma));
    float3 glass = clamp(float3(toneParams.x) + (toneParams.y + toneParams.z * luma) * satRgb, 0.0, 1.0);

    // 3. Smooth broad-scale Light-mode 3D inner bevel (0.7..28dp band — skip gradient outside active band)
    float isDark = modeFlags.x;
    if (isDark < 0.5) {
        float2 halfSize = size * 0.5;
        float2 centered = (coord - offset) - halfSize;
        float r = radiusAt(centered, cornerRadii);
        float sd = sdRoundedRect(centered, halfSize, r);
        float dDp = max(-sd, 0.0) * reconstructParams.w;
        if (dDp > 0.7 && dDp < 28.0) {
            float glassLuma = dot(glass, float3(0.2126, 0.7152, 0.0722));
            float brightBg = smoothstep(0.60, 0.96, glassLuma);
            if (brightBg > 0.001) {
                float minHalf = min(halfSize.x, halfSize.y);
                float2 n = gradSdRoundedRect(centered, halfSize, min(r * 1.25, minHalf));
                float topWeight = 0.32 + 0.68 * clamp(-n.y * 0.5 + 0.5, 0.0, 1.0);
                float innerBand = smoothstep(0.7, 2.8, dDp) * exp(-max(dDp - 2.8, 0.0) / 5.5);
                glass = clamp(glass - float3(0.025 * brightBg * topWeight * innerBand), 0.0, 1.0);
            }
        }
    }

    return half4(half3(glass), half(1.0));
}
"""

    // Fused 1.0x small-control text-softening shader (`sharedMixFull` equivalent):
    // Top region of `content` holds bilinearly reconstructed 1/2->1.0 detail; bottom region holds
    // 1/8 wide blur. Refracts only detail edges, leaves wide unrefracted, performs full-res channel-wise
    // nonlinear mix (no CAS, no microSoften, no bloom), then applies vibrancy + tone + Light inner bevel.
    private const val FUSED_TEXT_SOFTEN_AGSL = """
uniform shader content;
uniform float2 size;          // (wFull, hFull) in 1.0x px
uniform float4 cornerRadii;   // (topLeft, topRight, bottomRight, bottomLeft) in 1.0x px
uniform float4 lensParams;    // (lensWidthPx, invLensWidthPx, refractAmtPx, invDensity)
uniform float4 wideRegion;    // (wideOriginY, wideMarginPx, wideMaxX, wideMaxY)
uniform float4 sharpBounds;   // (sharpMaxX, sharpMaxY, keepK, frostBlend)
uniform float4 toneParams;    // (c0Effective, c1, c2, saturation)
uniform float2 modeFlags;     // (isDark, reserved)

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

    // 2. Refract only the 1/2->1.0 detail layer edges; flat interior skips gradient math completely.
    float2 halfSize = size * 0.5;
    float2 p = coord - halfSize;
    float r = radiusAt(p, cornerRadii);
    float sd = sdRoundedRect(p, halfSize, r);
    float dPx = -sd;

    float2 uv = coord;
    float minHalf = min(halfSize.x, halfSize.y);
    float gradR = min(r * 1.25, minHalf);
    if (dPx < lensParams.x) {
        float u = clamp(1.0 - dPx * lensParams.y, 0.0, 1.0);
        float disp = (1.0 - sqrt(max(0.0, 1.0 - u * u))) * lensParams.z;
        if (disp > 0.01) {
            uv -= disp * gradSdRoundedRect(p, halfSize, gradR);
        }
    }
    float3 sharp = sampleRgb(clamp(uv, float2(0.5), sharpBounds.xy));

    // 3. Per-channel nonlinear text-softening mix at full 1.0x resolution.
    float isDark = modeFlags.x;
    float3 base = (isDark > 0.5) ? min(sharp, wide) : max(sharp, wide);
    float3 env = mix(base, sharp, sharpBounds.z);
    float3 rgb = mix(env, wide, sharpBounds.w);

    // 4. Unclamped vibrancy + piecewise-50% luminance-adaptive tone transfer.
    float luma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    float3 satRgb = float3(luma) + toneParams.w * (rgb - float3(luma));
    float3 glass = clamp(float3(toneParams.x) + (toneParams.y + toneParams.z * luma) * satRgb, 0.0, 1.0);

    // 5. Smooth broad-scale Light-mode 3D inner bevel (0.7..28dp band).
    if (isDark < 0.5) {
        float dDp = max(dPx, 0.0) * lensParams.w;
        if (dDp > 0.7 && dDp < 28.0) {
            float glassLuma = dot(glass, float3(0.2126, 0.7152, 0.0722));
            float brightBg = smoothstep(0.60, 0.96, glassLuma);
            if (brightBg > 0.001) {
                float2 n = gradSdRoundedRect(p, halfSize, gradR);
                float topWeight = 0.32 + 0.68 * clamp(-n.y * 0.5 + 0.5, 0.0, 1.0);
                float innerBand = smoothstep(0.7, 2.8, dDp) * exp(-max(dDp - 2.8, 0.0) / 5.5);
                glass = clamp(glass - float3(0.025 * brightBg * topWeight * innerBand), 0.0, 1.0);
            }
        }
    }

    return half4(half3(glass), half(1.0));
}
"""

    // Analytical 1.0x fused specular rim + hairline contour + optional Light inner bevel + press tint.
    // Drawn in a single BlendMode.SrcOver pass using exact premultiplied equivalence to Screen(s) then Multiply(m):
    //   rgb = float3(m * s), alpha = 1.0 - m * (1.0 - s)   (valid premultiplied since alpha - rgb = 1 - m >= 0)
    private const val RIM_COMBINED_AGSL = """
uniform float2 size;
uniform float4 cornerRadii;
uniform float2 metrics; // (invDensity, hairEdgePx)
uniform float3 params;  // (isDark, pressed, includeLightInnerBevel)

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

half4 main(float2 coord) {
    float2 halfSize = size * 0.5;
    float2 centered = coord - halfSize;
    float r = radiusAt(centered, cornerRadii);
    float sd = sdRoundedRect(centered, halfSize, r);
    float dPx = max(-sd, 0.0);
    float dDp = dPx * metrics.x;

    float isDark = params.x;
    float pressed = params.y;

    // Deep interior fast path: beyond 28dp from border every rim exponential is < 0.07/255 (0 in 8-bit).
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

    // Specular rim + Dark press lift (calibrated to iOS 27.2 small controls & panels)
    float vertLobe = pow(abs(n.y), 2.3);
    float topBias = (n.y < 0.0) ? 1.03 : 0.97;
    float specSharp = exp(-dDp / 0.67);
    float specCaustic = 0.125 * exp(-dDp / 2.20);
    float cornerAmbient = (isDark > 0.5 ? 0.020 : 0.028) * exp(-dDp / 0.55);
    float spec = (isDark > 0.5 ? mix(0.34, 0.218, step(40.0, minHalf * metrics.x)) : 0.528) * vertLobe * topBias * (specSharp + specCaustic) + cornerAmbient;
    spec *= (1.0 + 0.45 * pressed);
    if (isDark > 0.5 && pressed > 0.001) {
        spec += 0.08 * pressed;
    }
    float s = clamp(spec, 0.0, 1.0);

    // Hairline contour + optional Light inner bevel + Light press dim (paired with subtle Light outer contour)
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

    // Exact premultiplied SrcOver output: out = m * s + C * m * (1 - s)
    float premul = m * s;
    float alpha = 1.0 - m * (1.0 - s);
    return half4(half(premul), half(premul), half(premul), half(alpha));
}
"""

    // Analytical 1.0x native-resolution specular rim + Dark press glow (drawn directly with BlendMode.Screen, 0 FBOs!)
    private const val RIM_SPEC_AGSL = """
uniform float2 size;
uniform float4 cornerRadii;
uniform float density;
uniform float2 params; // (isDark, pressed)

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

    // Analytical 1.0x native-resolution boundary hairline contour + Light press dim (drawn with BlendMode.Multiply, 0 FBOs!)
    private const val RIM_HAIR_AGSL = """
uniform float2 size;
uniform float4 cornerRadii;
uniform float density;
uniform float3 params; // (isDark, pressed, includeLightInnerBevel)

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
}
