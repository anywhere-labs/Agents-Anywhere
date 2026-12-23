package dev.anywherelabs.uikit

import android.graphics.RenderEffect as PlatformRenderEffect
import android.graphics.RuntimeShader
import android.graphics.Shader as PlatformShader
import android.os.Build
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.layer.CompositingStrategy
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.node.CompositionLocalConsumerModifierNode
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.node.GlobalPositionAwareModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.currentValueOf
import androidx.compose.ui.node.invalidateDraw
import androidx.compose.ui.node.requireDensity
import androidx.compose.ui.node.requireGraphicsContext
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.cos

/**
 * Empirically calibrated iOS 27.2 `.scrollEdgeEffectStyle(.soft)` optical model.
 * Retains exact dual-scale progressive blur (`σ_core = 2.5dp`, `σ_halo = 30.0dp`), cosine S-curve
 * fade, safe-area plateau, and gentle legibility scrim.
 */
internal object IOSSoftEdge {
    const val SKIRT_DP: Float = 40f
    // Sample Core from SharedBackdropPyramid.quarterLayer (1/4x) with single-pass 9-tap AGSL Gaussian
    // and Halo from SharedBackdropPyramid.wideLayer (1/8x, pre-blurred ~14.5dp) with single-pass 13-tap
    // isotropic diffusion (residual sigma = sqrt(30^2 - 14.5^2) = 26.2dp -> full 30dp wide haze):
    // ZERO Skia createBlurEffect scratch RenderTargets across all TopEdge / BottomEdge strips!
    const val CORE_SCALE: Float = 0.25f
    const val HALO_SCALE: Float = 0.125f
    const val CORE_SIGMA_DP: Float = 2.5f
    const val HALO_SIGMA_DP: Float = 30.0f
    const val HALO_RESIDUAL_SIGMA_DP: Float = 26.2f // sqrt(30^2 - 14.5^2) on top of wideLayer's 14.5dp blur
    // Context margin around a SoftEdge strip in the shared band pyramid, covering the full 13-tap
    // outer Halo ring (r2 = 1.75 * spread <= 61dp across 1x..4x densities) with zero border bleed.
    const val BAND_PAD_DP: Float = 64.0f
    const val CORE_MAX_ALPHA: Float = 1.00f
    const val HALO_MAX_ALPHA_LIGHT: Float = 0.66f
    const val HALO_MAX_ALPHA_DARK: Float = 0.52f
    const val SCRIM_MAX_ALPHA_LIGHT: Float = 0.45f
    const val SCRIM_MAX_ALPHA_DARK: Float = 0.56f
    const val MASK_STOP_COUNT: Int = 20

    fun normalizedTransitionU(
        yPx: Float,
        heightPx: Float,
        safeInsetPx: Float,
        fromBottom: Boolean,
    ): Float {
        if (heightPx <= 0f) return 1f
        val distFromOuterEdge = if (fromBottom) (heightPx - yPx) else yPx
        val clampedSafe = safeInsetPx.coerceIn(0f, heightPx * 0.85f)
        val transitionSpan = (heightPx - clampedSafe).coerceAtLeast(1f)
        return ((distFromOuterEdge - clampedSafe) / transitionSpan).coerceIn(0f, 1f)
    }

    fun cosineEase(u: Float): Float {
        val c = u.coerceIn(0f, 1f)
        return (0.5 + 0.5 * cos(PI * c)).toFloat()
    }

    fun coreMaskAlpha(u: Float): Float = CORE_MAX_ALPHA * cosineEase(u)

    fun haloMaskAlpha(u: Float, dark: Boolean): Float =
        (if (dark) HALO_MAX_ALPHA_DARK else HALO_MAX_ALPHA_LIGHT) * cosineEase(u)

    fun scrimAlpha(u: Float, dark: Boolean): Float =
        (if (dark) SCRIM_MAX_ALPHA_DARK else SCRIM_MAX_ALPHA_LIGHT) * cosineEase(u)

    fun sigmaToSkiaRadiusPx(sigmaDp: Float, density: Float, bufferScale: Float): Float {
        val scaledSigmaPx = sigmaDp * density * bufferScale
        return ((scaledSigmaPx - 0.25f * bufferScale) * 1.73205f).coerceAtLeast(0.5f)
    }
}

/**
 * Mutually exclusive height specification for [SoftEdge.Custom]:
 * callers can never pass both an extension skirt and a fixed height at the same time.
 */
@Immutable
sealed interface EdgeSpan {
    /** Automatically measures the adjacent `topBar` / `bottomBar` and appends [extension] skirt (default `40.dp`). */
    @Immutable
    data class BarPlusExtension(val extension: Dp = IOSSoftEdge.SKIRT_DP.dp) : EdgeSpan

    /** Uses a fixed total blur height independent of bar measurement (e.g. Sidebar's clearance above Row 1). */
    @Immutable
    data class Fixed(val height: Dp) : EdgeSpan
}

/**
 * Lazy Draw-phase activation policy for [SoftEdge.Custom]:
 * evaluated strictly during drawing (zero recompositions per scroll pixel).
 */
@Immutable
sealed interface EdgeActivation {
    /** Always visible at full configured intensity. */
    data object Always : EdgeActivation

    /** Fades smoothly `0 -> 1` across the first [distance] of scroll offset. */
    @Immutable
    data class OnScroll(
        val scrollOffsetPx: () -> Float,
        val distance: Dp = 12.dp,
    ) : EdgeActivation {
        companion object {
            fun from(state: ScrollState, distance: Dp = 12.dp): OnScroll =
                OnScroll(scrollOffsetPx = { state.value.toFloat() }, distance = distance)

            fun from(state: LazyListState, distance: Dp = 12.dp): OnScroll =
                OnScroll(
                    scrollOffsetPx = {
                        if (state.firstVisibleItemIndex > 0) Float.MAX_VALUE
                        else state.firstVisibleItemScrollOffset.toFloat()
                    },
                    distance = distance,
                )
        }
    }

    /** Custom Draw-phase progress lambda (`0f..1f`). */
    @Immutable
    data class Custom(val progress: () -> Float) : EdgeActivation
}

/**
 * Declarative iOS 27 `.scrollEdgeEffectStyle(.soft)` edge configuration for [GlassStage] & [NavigationPage].
 * Separates geometry ([EdgeSpan]), intensity, and lazy scroll activation ([EdgeActivation]) while
 * reusing the single-pass `Core -> Halo -> Scrim` shared-pyramid pipeline.
 */
@Immutable
sealed interface SoftEdge {
    /** Tracks measured bar height + 40dp skirt with system safe inset and Always activation. */
    data object Automatic : SoftEdge

    /** No soft edge blur or scrim. */
    data object Disabled : SoftEdge

    /** Customizable soft edge with mutually exclusive [span] and Draw-phase [activation]. */
    @Immutable
    data class Custom(
        val span: EdgeSpan = EdgeSpan.BarPlusExtension(),
        val safeInset: Dp? = null,
        val intensity: Float = 1f,
        val tintColor: Color? = null,
        val activation: EdgeActivation = EdgeActivation.Always,
    ) : SoftEdge
}

internal object SoftEdgeActivationMath {
    fun evaluate(activation: EdgeActivation, density: Float, intensity: Float): Float {
        val clampedIntensity = if (intensity.isFinite()) intensity.coerceIn(0f, 1f) else 1f
        if (clampedIntensity <= 0.001f) return 0f
        val raw = when (activation) {
            EdgeActivation.Always -> 1f
            is EdgeActivation.OnScroll -> {
                val offset = activation.scrollOffsetPx()
                if (!offset.isFinite() || offset <= 0f) {
                    0f
                } else {
                    val rampPx = (activation.distance.value * density.coerceAtLeast(1f)).coerceAtLeast(1f)
                    (offset / rampPx).coerceIn(0f, 1f)
                }
            }
            is EdgeActivation.Custom -> {
                val p = activation.progress()
                if (p.isFinite()) p.coerceIn(0f, 1f) else 0f
            }
        }
        return (raw * clampedIntensity).coerceIn(0f, 1f)
    }
}

/**
 * Pure geometry & scroll-activation policy for the sidebar's top `.soft` edge (1:1 iOS `527fa2d42`):
 * - Soft blur finishes strictly above row 1 (`+ 新对话` / `← 返回工作台`) so row 1 stays razor sharp at `scrollY = 0`.
 * - Activates smoothly `0 -> 1` in the Draw phase across the first `12dp` of scroll.
 */
object SidebarEdgePolicy {
    const val WORDMARK_ROW_TOP_DP: Float = 4f
    const val WORDMARK_ROW_HEIGHT_DP: Float = 44f
    const val FIRST_ROW_TOP_GAP_DP: Float = 16f
    const val TOP_EDGE_CLEARANCE_ABOVE_FIRST_ROW_DP: Float = 2f
    const val SCROLL_RAMP_DP: Float = 12f

    fun topHeaderHeightDp(statusTopDp: Float): Float =
        statusTopDp.coerceAtLeast(0f) + WORDMARK_ROW_TOP_DP + WORDMARK_ROW_HEIGHT_DP + FIRST_ROW_TOP_GAP_DP

    fun topSoftEdgeHeightDp(statusTopDp: Float): Float =
        (topHeaderHeightDp(statusTopDp) - TOP_EDGE_CLEARANCE_ABOVE_FIRST_ROW_DP)
            .coerceAtLeast(statusTopDp.coerceAtLeast(0f) + WORDMARK_ROW_TOP_DP + WORDMARK_ROW_HEIGHT_DP)

    fun topSoftEdgeSafeInsetDp(statusTopDp: Float): Float =
        statusTopDp.coerceAtLeast(0f) + WORDMARK_ROW_TOP_DP + 34f

    fun scrollActivationAlpha(
        firstVisibleItemIndex: Int,
        firstVisibleItemScrollOffsetPx: Int,
        density: Float,
    ): Float {
        if (firstVisibleItemIndex > 0) return 1f
        if (firstVisibleItemScrollOffsetPx <= 0) return 0f
        val rampPx = (SCROLL_RAMP_DP * density.coerceAtLeast(1f)).coerceAtLeast(1f)
        return (firstVisibleItemScrollOffsetPx / rampPx).coerceIn(0f, 1f)
    }

    fun blendedScrollActivationAlpha(
        homeAlpha: Float,
        drillAlpha: Float,
        drillProgress: Float,
    ): Float {
        val p = drillProgress.coerceIn(0f, 1f)
        return (homeAlpha.coerceIn(0f, 1f) * (1f - p) + drillAlpha.coerceIn(0f, 1f) * p).coerceIn(0f, 1f)
    }
}

/** Cosine-eased monochrome legibility scrim matching iOS 27.2's `.soft` edge gradient. */
fun softEdgeScrimBrush(
    color: Color,
    dark: Boolean,
    safeFraction: Float = 0f,
    fromBottom: Boolean = false,
    maxAlphaOverride: Float? = null,
): Brush {
    val maxA = maxAlphaOverride ?: if (dark) IOSSoftEdge.SCRIM_MAX_ALPHA_DARK else IOSSoftEdge.SCRIM_MAX_ALPHA_LIGHT
    val stops = buildSoftEdgeColorStops(
        color = color,
        maxAlpha = maxA,
        safeFraction = safeFraction,
        fromBottom = fromBottom,
    )
    return Brush.verticalGradient(colorStops = stops)
}

private fun buildSoftEdgeColorStops(
    color: Color,
    maxAlpha: Float,
    safeFraction: Float,
    fromBottom: Boolean,
): Array<Pair<Float, Color>> {
    val safe = safeFraction.coerceIn(0f, 0.85f)
    val n = IOSSoftEdge.MASK_STOP_COUNT
    val list = ArrayList<Pair<Float, Color>>(n + 2)
    if (!fromBottom) {
        list.add(0f to color.copy(alpha = maxAlpha))
        for (i in 0..n) {
            val u = i.toFloat() / n
            val frac = safe + (1f - safe) * u
            val a = maxAlpha * IOSSoftEdge.cosineEase(u)
            if (frac > 0.0001f || list.isEmpty()) {
                list.add(frac.coerceIn(0f, 1f) to color.copy(alpha = a))
            }
        }
    } else {
        for (i in 0..n) {
            val u = 1f - i.toFloat() / n
            val frac = (1f - safe) * (i.toFloat() / n)
            val a = maxAlpha * IOSSoftEdge.cosineEase(u)
            list.add(frac.coerceIn(0f, 1f) to color.copy(alpha = a))
        }
        if (safe > 0.0001f) {
            list.add(1f to color.copy(alpha = maxAlpha))
        }
    }
    return list.toTypedArray()
}

/**
 * Progressive iOS 27 `.scrollEdgeEffectStyle(.soft)` top edge backed by [GlassStage]'s shared pyramid.
 * Falls back cleanly to a pure cosine legibility scrim when outside a live [GlassStage], below API 31,
 * or when `LocalGlassSoftEdge` / `GlassMode` is off.
 */
@Composable
fun TopEdge(
    start: Dp,
    modifier: Modifier = Modifier,
    safeInset: Dp = 0.dp,
    tintColor: Color? = null,
    visibilityAlpha: (() -> Float)? = null,
) {
    StageSoftEdge(
        height = start,
        safeInset = safeInset,
        fromBottom = false,
        tintColor = tintColor ?: UIKit.colors.background,
        visibilityAlpha = visibilityAlpha,
        edgeBand = LocalGlassStageEnv.current?.topEdge,
        modifier = modifier,
    )
}

/** Progressive iOS 27 `.scrollEdgeEffectStyle(.soft)` bottom edge backed by [GlassStage]'s shared pyramid. */
@Composable
fun BottomEdge(
    height: Dp,
    modifier: Modifier = Modifier,
    safeInset: Dp = 0.dp,
    tintColor: Color? = null,
    visibilityAlpha: (() -> Float)? = null,
) {
    StageSoftEdge(
        height = height,
        safeInset = safeInset,
        fromBottom = true,
        tintColor = tintColor ?: UIKit.colors.background,
        visibilityAlpha = visibilityAlpha,
        edgeBand = LocalGlassStageEnv.current?.bottomEdge,
        modifier = modifier,
    )
}

@Composable
internal fun StageSoftEdge(
    height: Dp,
    safeInset: Dp,
    fromBottom: Boolean,
    tintColor: Color,
    visibilityAlpha: (() -> Float)?,
    edgeBand: EdgeOverlayBand?,
    modifier: Modifier = Modifier,
) {
    val dark = LocalDark.current
    val glassMode = LocalGlassMode.current
    val softEdgeEnabled = LocalGlassSoftEdge.current
    val stageEnv = LocalGlassStageEnv.current

    if (height <= 0.dp) {
        DisposableEffect(edgeBand) {
            edgeBand?.clear()
            onDispose {}
        }
        return
    }

    val safeFrac = remember(height, safeInset) {
        if (height > 0.dp) (safeInset / height).coerceIn(0f, 0.85f) else 0f
    }

    val canBlur = softEdgeEnabled &&
        glassMode == GlassMode.Blur &&
        stageEnv != null &&
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S

    if (!canBlur) {
        DisposableEffect(edgeBand) {
            edgeBand?.clear()
            onDispose {}
        }
        val fallbackBrush = remember(tintColor, dark, safeFrac, fromBottom, softEdgeEnabled) {
            softEdgeScrimBrush(
                color = tintColor,
                dark = dark,
                safeFraction = safeFrac,
                fromBottom = fromBottom,
                maxAlphaOverride = if (!softEdgeEnabled) 0.92f else if (dark) 0.88f else 0.90f,
            )
        }
        Box(
            modifier
                .fillMaxWidth()
                .height(height)
                .then(
                    if (visibilityAlpha != null) Modifier.graphicsLayer { alpha = visibilityAlpha().coerceIn(0f, 1f) }
                    else Modifier,
                )
                .background(fallbackBrush),
        )
        return
    }

    val scrimBrush = remember(tintColor, dark, safeFrac, fromBottom) {
        softEdgeScrimBrush(
            color = tintColor,
            dark = dark,
            safeFraction = safeFrac,
            fromBottom = fromBottom,
        )
    }

    Box(
        modifier
            .fillMaxWidth()
            .height(height)
            .then(
                StageSoftEdgeElement(
                    safeInset = safeInset,
                    fromBottom = fromBottom,
                    dark = dark,
                    scrimBrush = scrimBrush,
                    visibilityAlpha = visibilityAlpha,
                    edgeBand = edgeBand,
                ),
            ),
    )
}

private data class StageSoftEdgeElement(
    val safeInset: Dp,
    val fromBottom: Boolean,
    val dark: Boolean,
    val scrimBrush: Brush,
    val visibilityAlpha: (() -> Float)?,
    val edgeBand: EdgeOverlayBand?,
) : ModifierNodeElement<StageSoftEdgeNode>() {
    override fun create(): StageSoftEdgeNode = StageSoftEdgeNode(
        safeInset = safeInset,
        fromBottom = fromBottom,
        dark = dark,
        scrimBrush = scrimBrush,
        visibilityAlpha = visibilityAlpha,
        edgeBand = edgeBand,
    )

    override fun update(node: StageSoftEdgeNode) {
        node.update(safeInset, fromBottom, dark, scrimBrush, visibilityAlpha, edgeBand)
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "stageSoftEdge"
    }
}

/**
 * Pyramid-backed `Modifier.Node` SoftEdge renderer:
 * - Slices directly from [SharedBackdropPyramid.halfLayer] (`0.50×`) and [SharedBackdropPyramid.quarterLayer] (`0.25×`)
 *   with ZERO redundant full-screen capture or downsampling.
 * - On API 33+, chains `SOFT_EDGE_MASK_AGSL` directly after `createBlurEffect` on each strip layer,
 *   eliminating both `coreSrcLayer`/`haloSrcLayer` AND `CompositingStrategy.Offscreen` `saveLayer`s!
 * - On API 31–32, falls back to 2-layer `DstIn` masking safely without `RuntimeShader`.
 * - Publishes the strip layers into [edgeBand] so `topBar`/`bottomBar` glass controls composite
 *   over the softened scroll edge instead of punching through to raw content.
 */
private class StageSoftEdgeNode(
    private var safeInset: Dp,
    private var fromBottom: Boolean,
    private var dark: Boolean,
    private var scrimBrush: Brush,
    private var visibilityAlpha: (() -> Float)?,
    private var edgeBand: EdgeOverlayBand?,
) : Modifier.Node(),
    DrawModifierNode,
    GlobalPositionAwareModifierNode,
    CompositionLocalConsumerModifierNode,
    BackdropDrawObserver {

    private var registeredSurface: BackdropSurface? = null
    private var regionHandle: BackdropRegionHandle? = null
    private var nodeCoords: LayoutCoordinates? = null
    private var posInStage: Offset = Offset.Zero

    private var coreLayer: GraphicsLayer? = null
    private var haloLayer: GraphicsLayer? = null
    // API 31-32 only fallback source layers (null on API 33+)
    private var legacyCoreSrc: GraphicsLayer? = null
    private var legacyHaloSrc: GraphicsLayer? = null

    private var coreMaskShader: RuntimeShader? = null
    private var haloMaskShader: RuntimeShader? = null

    private var recordedBand: PyramidBand? = null
    private var recordedBandGeneration: Long = -1L
    private var recordedBandVersion: Long = -1L
    private var recordedBandOriginX: Int = 0
    private var recordedBandOriginY: Int = 0
    private var recordedW: Float = 0f
    private var recordedH: Float = 0f
    private var recordedSafePx: Float = -1f
    private var recordedPosX: Float = Float.NaN
    private var recordedPosY: Float = Float.NaN
    private var recordedDark: Boolean = false
    private var recordedFromBottom: Boolean = false
    private var recordedDensity: Float = 0f
    private var cachedCorePadTopHalfPx: Float = 0f
    private var cachedHaloPadTopQuarterPx: Float = 0f
    private var legacyCoreMaskBrush: Brush? = null
    private var legacyHaloMaskBrush: Brush? = null

    fun update(
        newSafeInset: Dp,
        newFromBottom: Boolean,
        newDark: Boolean,
        newScrim: Brush,
        newVisAlpha: (() -> Float)?,
        newBand: EdgeOverlayBand?,
    ) {
        if (edgeBand !== newBand) {
            edgeBand?.clear()
            edgeBand = newBand
        }
        val changed = safeInset != newSafeInset ||
            fromBottom != newFromBottom ||
            dark != newDark ||
            scrimBrush !== newScrim ||
            visibilityAlpha !== newVisAlpha
        safeInset = newSafeInset
        fromBottom = newFromBottom
        dark = newDark
        scrimBrush = newScrim
        visibilityAlpha = newVisAlpha
        if (changed) {
            // Proactively sync active region during composition update (before Layer 0 draw) so a
            // SoftEdge recovering from alpha=0 -> 1 wakes BackdropCaptureNode on the very same frame.
            if (isAttached) syncStagePosition()
            invalidateDraw()
        }
    }

    override fun onBackdropInvalidated() {
        if (isAttached) invalidateDraw()
    }

    override fun onStageCoordsChanged() {
        if (isAttached) syncStagePosition()
    }

    override fun onGloballyPositioned(coordinates: LayoutCoordinates) {
        nodeCoords = if (coordinates.isAttached) coordinates else null
        syncStagePosition()
    }

    private fun ensureSurfaceBinding(surface: BackdropSurface) {
        if (registeredSurface === surface && regionHandle != null) return
        regionHandle?.release()
        registeredSurface?.removeObserver(this)
        registeredSurface = surface
        surface.addObserver(this)
        regionHandle = surface.regions.register()
    }

    private fun syncStagePosition(explicitAlpha: Float? = null, explicitDensity: Float? = null) {
        val coords = nodeCoords ?: return
        val surface = currentValueOf(LocalGlassStageEnv)?.surface ?: return
        ensureSurfaceBinding(surface)
        val stageCoords = surface.stageCoords ?: return
        if (!coords.isAttached || !stageCoords.isAttached) return
        val next = stageCoords.localPositionOf(coords, Offset.Zero)
        if (abs(next.x - posInStage.x) >= 0.5f || abs(next.y - posInStage.y) >= 0.5f) {
            posInStage = next
            invalidateDraw()
        }
        val w = coords.size.width.toFloat()
        val h = coords.size.height.toFloat()
        val alpha = (explicitAlpha ?: visibilityAlpha?.invoke() ?: 1f).coerceIn(0f, 1f)
        val d = explicitDensity ?: requireDensity().density
        regionHandle?.update(
            active = alpha > 0.001f && w > 1f && h > 1f,
            leftPx = posInStage.x,
            topPx = posInStage.y,
            rightPx = posInStage.x + w,
            bottomPx = posInStage.y + h,
            padPx = IOSSoftEdge.BAND_PAD_DP * d,
        )
    }

    override fun onDetach() {
        regionHandle?.release()
        regionHandle = null
        registeredSurface?.removeObserver(this)
        registeredSurface = null
        edgeBand?.clear()
        val ctx = requireGraphicsContext()
        coreLayer?.let { ctx.releaseGraphicsLayer(it) }; coreLayer = null
        haloLayer?.let { ctx.releaseGraphicsLayer(it) }; haloLayer = null
        legacyCoreSrc?.let { ctx.releaseGraphicsLayer(it) }; legacyCoreSrc = null
        legacyHaloSrc?.let { ctx.releaseGraphicsLayer(it) }; legacyHaloSrc = null
        recordedBand = null
        recordedBandGeneration = -1L
        recordedBandVersion = -1L
    }

    override fun ContentDrawScope.draw() {
        val alpha = (visibilityAlpha?.invoke() ?: 1f).coerceIn(0f, 1f)
        if (alpha <= 0.001f || size.width <= 1f || size.height <= 1f) {
            regionHandle?.deactivate()
            edgeBand?.clear()
            return
        }

        val stageEnv = currentValueOf(LocalGlassStageEnv) ?: return
        val surface = stageEnv.surface
        ensureSurfaceBinding(surface)
        syncStagePosition(explicitAlpha = alpha, explicitDensity = density)
        regionHandle?.update(
            active = true,
            leftPx = posInStage.x,
            topPx = posInStage.y,
            rightPx = posInStage.x + size.width,
            bottomPx = posInStage.y + size.height,
            padPx = IOSSoftEdge.BAND_PAD_DP * density,
        )

        val surfaceState = currentValueOf(LocalSurfaceState)
        val graphicsContext = requireGraphicsContext()
        val pyramidReady = stageEnv.pyramid.ensureUpToDate(
            surface = surface,
            surfaceState = surfaceState,
            dark = dark,
            density = this,
            layoutDirection = layoutDirection,
            graphicsContext = graphicsContext,
        )
        val band = if (pyramidReady) {
            stageEnv.pyramid.findBandFor(
                posInStage.x,
                posInStage.y,
                posInStage.x + size.width,
                posInStage.y + size.height,
            )
        } else {
            null
        }
        val quarterSrc = band?.quarterLayer
        val wideSrc = band?.wideLayer
        if (!pyramidReady || band == null || quarterSrc == null || wideSrc == null) {
            drawRect(brush = scrimBrush, alpha = alpha)
            return
        }

        val bandOriginX = band.rect.originX
        val bandOriginY = band.rect.originY
        val bandGen = band.resourceGeneration
        val safePx = safeInset.toPx().coerceIn(0f, size.height * 0.85f)
        // Resource generation MUST match even while frozen so a SoftEdge recovering after a
        // zero-consumer release never draws stale layers referencing destroyed GPU textures.
        val hasCache = coreLayer != null && haloLayer != null &&
            band.isReady &&
            recordedBand === band &&
            recordedBandGeneration == bandGen &&
            recordedBandVersion > 0L &&
            abs(recordedW - size.width) < 0.5f &&
            abs(recordedH - size.height) < 0.5f
        val paramsChanged = !hasCache ||
            abs(recordedSafePx - safePx) >= 0.5f ||
            recordedDark != dark ||
            recordedFromBottom != fromBottom ||
            abs(recordedDensity - density) >= 0.001f
        val needReRecord = if (
            hasCache &&
            surfaceState.isFrozen &&
            recordedBandOriginX == bandOriginX &&
            recordedBandOriginY == bandOriginY
        ) {
            false
        } else {
            paramsChanged ||
                recordedBandVersion != band.version ||
                recordedBandOriginX != bandOriginX ||
                recordedBandOriginY != bandOriginY ||
                abs(recordedPosX - posInStage.x) >= 0.5f ||
                abs(recordedPosY - posInStage.y) >= 0.5f
        }

        if (needReRecord) {
            // Pin core & halo to Offscreen at their downsampled sizes (1/2x and 1/8x) so Skia runs
            // the RenderEffect at strip resolution instead of scaling the RenderEffect up 2x/8x into
            // full-screen 1080px scratch RenderTargets when drawn with `scale(2f)` / `scale(8f)`!
            val core = coreLayer ?: graphicsContext.createGraphicsLayer().also {
                it.compositingStrategy = CompositingStrategy.Offscreen
                coreLayer = it
            }
            val halo = haloLayer ?: graphicsContext.createGraphicsLayer().also {
                it.compositingStrategy = CompositingStrategy.Offscreen
                haloLayer = it
            }

            val coreBlurR = IOSSoftEdge.sigmaToSkiaRadiusPx(IOSSoftEdge.CORE_SIGMA_DP, density, IOSSoftEdge.CORE_SCALE)
            val haloBlurR = IOSSoftEdge.sigmaToSkiaRadiusPx(IOSSoftEdge.HALO_RESIDUAL_SIGMA_DP, density, IOSSoftEdge.HALO_SCALE)
            val coreStepPx = (IOSSoftEdge.CORE_SIGMA_DP * density * IOSSoftEdge.CORE_SCALE * 0.85f).coerceIn(1.0f, 3.0f)
            // 13-tap kernel has std_x = 0.786 * spread -> spread = sigma2Texels / 0.786 = 1.272 * sigma2Texels
            val haloSpreadPx = (IOSSoftEdge.HALO_RESIDUAL_SIGMA_DP * density * IOSSoftEdge.HALO_SCALE * 1.272f).coerceIn(2.0f, 16.0f)
            val corePadPx = ceil((coreStepPx * 2f).toDouble()).toInt().coerceAtLeast(3)
            val haloPadPx = ceil((haloSpreadPx * 1.75f).toDouble()).toInt().coerceAtLeast(6)

            val coreEdgeW = ceil((size.width * IOSSoftEdge.CORE_SCALE).toDouble()).toInt().coerceAtLeast(1)
            val coreEdgeH = ceil((size.height * IOSSoftEdge.CORE_SCALE).toDouble()).toInt().coerceAtLeast(1)
            val haloEdgeW = ceil((size.width * IOSSoftEdge.HALO_SCALE).toDouble()).toInt().coerceAtLeast(1)
            val haloEdgeH = ceil((size.height * IOSSoftEdge.HALO_SCALE).toDouble()).toInt().coerceAtLeast(1)

            val corePadTop = if (fromBottom) corePadPx else 0
            val corePadBottom = if (fromBottom) 0 else corePadPx
            val haloPadTop = if (fromBottom) haloPadPx else 0
            val haloPadBottom = if (fromBottom) 0 else haloPadPx
            cachedCorePadTopHalfPx = corePadTop.toFloat()
            cachedHaloPadTopQuarterPx = haloPadTop.toFloat()

            val coreTotalH = coreEdgeH + corePadTop + corePadBottom
            val haloTotalH = haloEdgeH + haloPadTop + haloPadBottom

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                if (paramsChanged) {
                    // Single-pass 9-tap Gaussian + cosine alpha mask directly on 1/4x quarterLayer:
                    // ZERO createBlurEffect calls -> eliminates ~20 Skia blur scratch RenderTargets!
                    val cShader = coreMaskShader ?: IOSLiquidGlass.newSoftEdgeCoreBlurMaskShader().also { coreMaskShader = it }
                    cShader.setFloatUniform(
                        "layoutParams",
                        corePadTop.toFloat(),
                        if (fromBottom) 1f else 0f,
                        coreStepPx,
                        (coreEdgeW - 1).coerceAtLeast(0).toFloat(),
                    )
                    cShader.setFloatUniform(
                        "curveParams",
                        coreEdgeH.toFloat(),
                        safePx * IOSSoftEdge.CORE_SCALE,
                        IOSSoftEdge.CORE_MAX_ALPHA,
                        (coreTotalH - 1).coerceAtLeast(0).toFloat(),
                    )
                    core.renderEffect = PlatformRenderEffect.createRuntimeShaderEffect(cShader, "content").asComposeRenderEffect()

                    // Single-pass 13-tap isotropic diffusion + cosine mask on 1/8x wideLayer:
                    // restores full calibrated 30dp wide haze with ZERO createBlurEffect calls!
                    val hShader = haloMaskShader ?: IOSLiquidGlass.newSoftEdgeHaloBlurMaskShader().also { haloMaskShader = it }
                    hShader.setFloatUniform(
                        "layoutParams",
                        haloPadTop.toFloat(),
                        if (fromBottom) 1f else 0f,
                        haloSpreadPx,
                        (haloEdgeW - 1).coerceAtLeast(0).toFloat(),
                    )
                    hShader.setFloatUniform(
                        "curveParams",
                        haloEdgeH.toFloat(),
                        safePx * IOSSoftEdge.HALO_SCALE,
                        if (dark) IOSSoftEdge.HALO_MAX_ALPHA_DARK else IOSSoftEdge.HALO_MAX_ALPHA_LIGHT,
                        (haloTotalH - 1).coerceAtLeast(0).toFloat(),
                    )
                    halo.renderEffect = PlatformRenderEffect.createRuntimeShaderEffect(hShader, "content").asComposeRenderEffect()
                }

                // 1:1 texel slice from band-scoped shared pyramid (0 full-screen re-captures, 0 Offscreen saveLayers!)
                val relX = posInStage.x - bandOriginX
                val relY = posInStage.y - bandOriginY
                val srcXQuarter = -relX * IOSSoftEdge.CORE_SCALE
                val srcYQuarter = corePadTop - relY * IOSSoftEdge.CORE_SCALE
                core.record(IntSize(coreEdgeW, coreTotalH)) {
                    drawRect(surface.backgroundColor)
                    translate(srcXQuarter, srcYQuarter) {
                        drawLayer(quarterSrc)
                    }
                }

                val srcXWide = -relX * IOSSoftEdge.HALO_SCALE
                val srcYWide = haloPadTop - relY * IOSSoftEdge.HALO_SCALE
                halo.record(IntSize(haloEdgeW, haloTotalH)) {
                    drawRect(surface.backgroundColor)
                    translate(srcXWide, srcYWide) {
                        drawLayer(wideSrc)
                    }
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val cSrc = legacyCoreSrc ?: graphicsContext.createGraphicsLayer().also { legacyCoreSrc = it }
                val hSrc = legacyHaloSrc ?: graphicsContext.createGraphicsLayer().also { legacyHaloSrc = it }
                if (paramsChanged) {
                    cSrc.renderEffect = PlatformRenderEffect.createBlurEffect(coreBlurR, coreBlurR, PlatformShader.TileMode.CLAMP).asComposeRenderEffect()
                    hSrc.renderEffect = PlatformRenderEffect.createBlurEffect(haloBlurR, haloBlurR, PlatformShader.TileMode.CLAMP).asComposeRenderEffect()
                    core.compositingStrategy = CompositingStrategy.Offscreen
                    halo.compositingStrategy = CompositingStrategy.Offscreen
                    val safeFrac = (safePx / size.height.coerceAtLeast(1f)).coerceIn(0f, 0.85f)
                    legacyCoreMaskBrush = Brush.verticalGradient(
                        colorStops = buildSoftEdgeColorStops(Color.White, IOSSoftEdge.CORE_MAX_ALPHA, safeFrac, fromBottom),
                    )
                    legacyHaloMaskBrush = Brush.verticalGradient(
                        colorStops = buildSoftEdgeColorStops(
                            Color.White,
                            if (dark) IOSSoftEdge.HALO_MAX_ALPHA_DARK else IOSSoftEdge.HALO_MAX_ALPHA_LIGHT,
                            safeFrac,
                            fromBottom,
                        ),
                    )
                }
                val relX = posInStage.x - bandOriginX
                val relY = posInStage.y - bandOriginY
                cSrc.record(IntSize(coreEdgeW, coreTotalH)) {
                    drawRect(surface.backgroundColor)
                    translate(-relX * IOSSoftEdge.CORE_SCALE, corePadTop - relY * IOSSoftEdge.CORE_SCALE) {
                        drawLayer(quarterSrc)
                    }
                }
                core.record(IntSize(coreEdgeW, coreEdgeH)) {
                    translate(0f, -corePadTop.toFloat()) { drawLayer(cSrc) }
                    legacyCoreMaskBrush?.let { drawRect(brush = it, blendMode = BlendMode.DstIn) }
                }
                hSrc.record(IntSize(haloEdgeW, haloTotalH)) {
                    drawRect(surface.backgroundColor)
                    translate(-relX * IOSSoftEdge.HALO_SCALE, haloPadTop - relY * IOSSoftEdge.HALO_SCALE) {
                        drawLayer(wideSrc)
                    }
                }
                halo.record(IntSize(haloEdgeW, haloEdgeH)) {
                    translate(0f, -haloPadTop.toFloat()) { drawLayer(hSrc) }
                    legacyHaloMaskBrush?.let { drawRect(brush = it, blendMode = BlendMode.DstIn) }
                }
                cachedCorePadTopHalfPx = 0f
                cachedHaloPadTopQuarterPx = 0f
            }

            recordedBand = band
            recordedBandGeneration = bandGen
            recordedBandVersion = band.version
            recordedBandOriginX = bandOriginX
            recordedBandOriginY = bandOriginY
            recordedW = size.width
            recordedH = size.height
            recordedSafePx = safePx
            recordedPosX = posInStage.x
            recordedPosY = posInStage.y
            recordedDark = dark
            recordedFromBottom = fromBottom
            recordedDensity = density
            GlassPipelineMetrics.softEdgeReRecords.incrementAndGet()
        }

        val core = coreLayer
        val halo = haloLayer
        // Calibrated iOS 27 SoftEdge composite order: Core (maxAlpha = 1.0) -> Halo (30dp wide haze) -> Scrim.
        // Drawing Halo above Core ensures the 30dp wide blur softens text strokes across the outer plateau.
        if (core != null) {
            core.alpha = alpha
            translate(0f, -cachedCorePadTopHalfPx / IOSSoftEdge.CORE_SCALE) {
                scale(1f / IOSSoftEdge.CORE_SCALE, 1f / IOSSoftEdge.CORE_SCALE, pivot = Offset.Zero) {
                    drawLayer(core)
                }
            }
        }
        if (halo != null) {
            halo.alpha = alpha
            translate(0f, -cachedHaloPadTopQuarterPx / IOSSoftEdge.HALO_SCALE) {
                scale(1f / IOSSoftEdge.HALO_SCALE, 1f / IOSSoftEdge.HALO_SCALE, pivot = Offset.Zero) {
                    drawLayer(halo)
                }
            }
        }
        drawRect(brush = scrimBrush, alpha = alpha)

        edgeBand?.update(
            coreLayer = core,
            haloLayer = halo,
            corePadTopHalfPx = cachedCorePadTopHalfPx,
            haloPadTopQuarterPx = cachedHaloPadTopQuarterPx,
            scrimBrush = scrimBrush,
            edgeLeftInStagePx = posInStage.x,
            edgeTopInStagePx = posInStage.y,
            edgeWidthPx = size.width,
            edgeHeightPx = size.height,
            visibilityAlpha = alpha,
        )
    }
}
