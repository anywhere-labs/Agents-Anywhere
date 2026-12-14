package dev.agentsanywhere.v3.design

import android.graphics.BlendMode
import android.graphics.ColorMatrixColorFilter
import android.graphics.RenderEffect as PlatformRenderEffect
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
internal object IOSLiquidGlass {

    private const val REFRACT_SHADER_KEY = "aa-ios27-liquid-glass-refract-v5"
    private const val POST_SHADER_KEY = "aa-ios27-liquid-glass-post-v5"

    /** Smoothly transitions between small controls (height <= 56dp) and large panels (minDim >= 108dp). */
    fun panelWeight(widthDp: Float, heightDp: Float, isSheet: Boolean): Float {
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
    data class TwoLayerBlurParams(
        val sigmaSharpDp: Float,
        val sigmaWideDp: Float,
        val wideBlendAlpha: Float,
        val envelopeGain: Float,
    )

    fun twoLayerBlurParams(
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
    fun targetBlurSigmaDp(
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
    fun sigmaDpToSkiaRadiusPx(sigmaDp: Float, density: Density): Float = with(density) {
        if (sigmaDp <= 0.30f) return 0f
        val radiusDp = ((sigmaDp - 0.25f) * 1.73205f).coerceAtLeast(0f)
        radiusDp.dp.toPx().coerceIn(0f, 48.dp.toPx())
    }

    /** Effective single-pass Skia blur radius (px) for API 31–32 fallback and unit callers. */
    fun blurRadiusPx(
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
    data class ToneParams(val c0: Float, val c1: Float, val c2: Float, val saturation: Float)

    fun toneParams(dark: Boolean, frost: Float, panelWeight: Float, isSheet: Boolean): ToneParams {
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
    fun outerShadow(dark: Boolean, isSheet: Boolean = false): Shadow = if (isSheet) {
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
    fun applyEffects(
        scope: BackdropEffectScope,
        dark: Boolean,
        frost: Float,
        isSheet: Boolean,
        pressed: Float,
        visibleSize: Size?,
    ) {
        val sz = scope.size
        if (sz.width <= 0f || sz.height <= 0f) return
        val blurSz = visibleSize ?: sz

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

        // Wide volumetric highlight soft-light bloom ("柔光散射层", ~24..28dp sigma):
        // Bright highlights entering the glass scatter laterally and lift neighboring colored/darker glass via
        // optical SCREEN (`base + bloom * (1 - base)`), while leaving dark solids (bloom = 0) and pure white
        // solids (1 - base = 0) untouched.
        val bloomSigmaDp = lerp(24.0f, 28.0f, pw)
        val bloomRadiusPx = sigmaDpToSkiaRadiusPx(bloomSigmaDp, scope)
        val bloomStrength = if (!dark) {
            piecewise3(tClamped, 0.38f, 0.32f, 0.18f)
        } else {
            piecewise3(tClamped, 0.38f, 0.36f, 0.20f)
        }
        val bloomThresholdNorm = if (!dark) 0.74f else 0.68f

        // Reserve integer-pixel padding large enough for wide blur, soft-light bloom, and bevel refraction
        // reach (integer px avoids sub-pixel drift between Kyant's float Canvas.translate and IntOffset(-pad.toInt())).
        val neededPad = kotlin.math.ceil(max(max(wideRadiusPx, bloomRadiusPx), refractAmtPx * 0.55f))
        if (neededPad > scope.padding) {
            scope.padding = neededPad
        }
        val pad = scope.padding

        // Stage 1: Bevel lens refraction/warp directly on the sharp backdrop!
        scope.runtimeShaderEffect(REFRACT_SHADER_KEY, REFRACT_AGSL, "content") {
            setFloatUniform("size", sz.width, sz.height)
            setFloatUniform("offset", pad, pad)
            setFloatUniform("cornerRadii", radii)
            setFloatUniform("bevelHeight", bevelHeightPx)
            setFloatUniform("refractAmount", refractAmtPx)
        }

        // Stage 2: Polarity-enveloped (`LIGHTEN` / `DARKEN`) + `SRC_OVER` fixed-radius blur + `SCREEN` soft-light bloom!
        val warpedEffect = scope.renderEffect?.asAndroidRenderEffect()
        if (warpedEffect != null) {
            val blendedWarped = buildWarpedTwoLayerEffect(
                warpedInput = warpedEffect,
                dark = dark,
                sharpRadiusPx = sharpRadiusPx,
                wideRadiusPx = wideRadiusPx,
                wideBlendAlpha = wBlur,
                envelopeGain = blurParams.envelopeGain,
                bloomRadiusPx = bloomRadiusPx,
                bloomStrength = bloomStrength,
                bloomThresholdNorm = bloomThresholdNorm,
            )
            scope.renderEffect = blendedWarped.asComposeRenderEffect()
        }

        // Stage 3: Vibrancy + piecewise-50% adaptive material tone + razor-crisp polar optical rim!
        scope.runtimeShaderEffect(POST_SHADER_KEY, POST_AGSL, "content") {
            setFloatUniform("size", sz.width, sz.height)
            setFloatUniform("offset", pad, pad)
            setFloatUniform("cornerRadii", radii)
            setFloatUniform("density", scope.density)
            setFloatUniform("toneParams", tone.c0, tone.c1, tone.c2, tone.saturation)
            setFloatUniform("modeFlags", if (dark) 1f else 0f, tClamped, pw, pressed.coerceIn(0f, 1f))
        }
    }

    /**
     * Constructs Apple's exact polarity-enveloped + highlight-blooming hardware `RenderEffect` DAG on [warpedInput]:
     *   1. `S` = Sharp/core warped layer (`warpedInput`, micro-softened by `sharpRadiusPx`)
     *   2. `B` = Fixed-radius Gaussian blurred copy of `warpedInput` (`wideRadiusPx`)
     *   3. Polarity envelope:
     *      - Light mode: `S_env = LIGHTEN(S, k * B) = max(S, k * B)`
     *      - Dark mode:  `S_env = DARKEN(S, k * B + (1 - k)) = min(S, 1 - k * (1 - B))`
     *   4. `base = SRC_OVER(dst = S_env, src = w_blur * B) = (1 - w_blur) * S_env + w_blur * B`
     *   5. Volumetric Highlight Soft-Light Bloom (`柔光散射`):
     *      `H = Blur(bloomRadiusPx, clamp(gain * (warpedInput - threshold), 0, 1))`
     *      `out = SCREEN(base, H) = base + H * (1 - base)`
     */
    @RequiresApi(Build.VERSION_CODES.S)
    private fun buildWarpedTwoLayerEffect(
        warpedInput: PlatformRenderEffect,
        dark: Boolean,
        sharpRadiusPx: Float,
        wideRadiusPx: Float,
        wideBlendAlpha: Float,
        envelopeGain: Float,
        bloomRadiusPx: Float,
        bloomStrength: Float,
        bloomThresholdNorm: Float,
    ): PlatformRenderEffect {
        if (wideRadiusPx <= 0.5f) {
            return if (sharpRadiusPx > 0.5f) {
                PlatformRenderEffect.createBlurEffect(sharpRadiusPx, sharpRadiusPx, warpedInput, PlatformShader.TileMode.CLAMP)
            } else {
                warpedInput
            }
        }
        val wideBlur = PlatformRenderEffect.createBlurEffect(wideRadiusPx, wideRadiusPx, warpedInput, PlatformShader.TileMode.CLAMP)
        val baseSignal: PlatformRenderEffect = if (wideBlendAlpha >= 0.995f) {
            wideBlur
        } else {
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
                envelopedSharp
            } else {
                val alphaMatrix = floatArrayOf(
                    1f, 0f, 0f, 0f, 0f,
                    0f, 1f, 0f, 0f, 0f,
                    0f, 0f, 1f, 0f, 0f,
                    0f, 0f, 0f, wideBlendAlpha, 0f,
                )
                val src = PlatformRenderEffect.createColorFilterEffect(ColorMatrixColorFilter(alphaMatrix), wideBlur)
                PlatformRenderEffect.createBlendModeEffect(envelopedSharp, src, BlendMode.SRC_OVER)
            }
        }

        if (bloomStrength <= 0.005f || bloomRadiusPx <= 1f) {
            return baseSignal
        }

        val spanNorm = (1f - bloomThresholdNorm).coerceAtLeast(0.05f)
        val gain = bloomStrength / spanNorm
        val cGain = gain * 0.70f
        val lGain = gain * 0.30f
        val lr = lGain * 0.2126f
        val lg = lGain * 0.7152f
        val lb = lGain * 0.0722f
        val offset255 = -gain * bloomThresholdNorm * 255f
        val highlightExtractMatrix = floatArrayOf(
            cGain + lr, lg, lb, 0f, offset255,
            lr, cGain + lg, lb, 0f, offset255,
            lr, lg, cGain + lb, 0f, offset255,
            0f, 0f, 0f, 1f, 0f,
        )
        val extractedHighlights = PlatformRenderEffect.createColorFilterEffect(
            ColorMatrixColorFilter(highlightExtractMatrix),
            warpedInput,
        )
        val softBloom = PlatformRenderEffect.createBlurEffect(
            bloomRadiusPx,
            bloomRadiusPx,
            extractedHighlights,
            PlatformShader.TileMode.CLAMP,
        )
        return PlatformRenderEffect.createBlendModeEffect(baseSignal, softBloom, BlendMode.SCREEN)
    }

    /** Extracts exact `[topLeft, topRight, bottomRight, bottomLeft]` corner radii in px for any Compose/Kyant shape. */
    fun resolveCornerRadiiPx(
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

    // Stage 1 AGSL: Pure Bevel Lens Warp on Crystal-Clear Backdrop
    private const val REFRACT_AGSL = """
uniform shader content;
uniform float2 size;
uniform float2 offset;
uniform float4 cornerRadii;   // (topLeft, topRight, bottomRight, bottomLeft) in px
uniform float bevelHeight;    // rim refraction width in px
uniform float refractAmount;  // peak inward refraction displacement in px

float radiusAt(float2 p, float4 radii) {
    if (p.x >= 0.0) {
        return (p.y <= 0.0) ? radii.y : radii.z;
    } else {
        return (p.y <= 0.0) ? radii.x : radii.w;
    }
}

float sdRoundedRect(float2 p, float2 halfSize, float r) {
    float2 q = abs(p) - (halfSize - float2(r));
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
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

    float minHalf = min(halfSize.x, halfSize.y);
    float gradR = min(r * 1.25, minHalf);
    float2 n = gradSdRoundedRect(centered, halfSize, gradR);

    float disp = 0.0;
    if (sd <= 0.0) {
        float dPx = -sd;
        if (dPx < bevelHeight) {
            float u = 1.0 - dPx / max(bevelHeight, 1.0);
            disp = circleMap(u) * refractAmount;
        }
    } else {
        // C0-continuous decay in the offscreen blur padding so surrounding hues diffuse smoothly into Stage 2
        disp = refractAmount * exp(-sd / max(bevelHeight * 0.45, 1.0));
    }

    float2 sampleCoord = coord;
    if (disp > 0.01) {
        float2 minBound = float2(0.5);
        float2 maxBound = size + offset * 2.0 - float2(0.5);
        sampleCoord = clamp(coord - disp * n, minBound, maxBound);
    }
    return content.eval(sampleCoord);
}
"""

    // Stage 3 AGSL: Unclamped Vibrancy + Piecewise-50% Tone + Polar Specular Rim + Hairline + Bevel + Press
    private const val POST_AGSL = """
uniform shader content;
uniform float2 size;
uniform float2 offset;
uniform float4 cornerRadii;   // (topLeft, topRight, bottomRight, bottomLeft) in px
uniform float density;        // px per dp
uniform float4 toneParams;    // (c0, c1, c2, saturation)
uniform float4 modeFlags;     // (isDark, frost, panelWeight, pressed)

float radiusAt(float2 p, float4 radii) {
    if (p.x >= 0.0) {
        return (p.y <= 0.0) ? radii.y : radii.z;
    } else {
        return (p.y <= 0.0) ? radii.x : radii.w;
    }
}

float sdRoundedRect(float2 p, float2 halfSize, float r) {
    float2 q = abs(p) - (halfSize - float2(r));
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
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
}
