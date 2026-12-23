package dev.anywherelabs.uikit

import android.graphics.RenderEffect as PlatformRenderEffect
import android.graphics.Shader as PlatformShader
import android.os.Build
import android.view.Choreographer
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.GraphicsContext
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.scale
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
import androidx.compose.ui.node.requireGraphicsContext
import androidx.compose.ui.platform.InspectorInfo
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.ceil

/**
 * Lightweight handle supplied by [GlassStage] via [LocalBackdropInvalidator] so non-Compose
 * native hosts (such as `WebViewContainerFrameLayout.dispatchDraw`) notify the shared backdrop
 * pyramid whenever native content scrolls or repaints — 0 ticks when idle, 120Hz synced on scroll.
 */
fun interface BackdropInvalidator {
    fun invalidateContent()
}

val LocalBackdropInvalidator = staticCompositionLocalOf<BackdropInvalidator?> { null }

/**
 * Measured top & bottom bar clearance exposed by [GlassStage] to `floatingOverlay` and child slots.
 */
val LocalGlassStageBarInsets = compositionLocalOf { PaddingValues(0.dp) }

/**
 * Read-only snapshot of `:ui-kit` v2 Liquid Glass pipeline counters for profiling & debug harnesses.
 */
data class GlassRenderMetricsSnapshot(
    val pyramidRebuilds: Long,
    val opticalLayerReRecords: Long,
    val softEdgeReRecords: Long,
    val glassNodeDraws: Long,
)

/**
 * Read-only access to `:ui-kit` v2 pipeline counters (mutation remains strictly `internal`).
 */
object GlassRenderMetrics {
    fun snapshot(): GlassRenderMetricsSnapshot = GlassRenderMetricsSnapshot(
        pyramidRebuilds = GlassPipelineMetrics.pyramidRebuilds.get(),
        opticalLayerReRecords = GlassPipelineMetrics.opticalLayerReRecords.get(),
        softEdgeReRecords = GlassPipelineMetrics.softEdgeReRecords.get(),
        glassNodeDraws = GlassPipelineMetrics.glassNodeDraws.get(),
    )
}

/**
 * Lightweight counters for unit tests and AVD profiling verifying zero pyramid/opticalLayer
 * re-records during continuous press animations or whole-stage translations.
 */
internal object GlassPipelineMetrics {
    val pyramidRebuilds = AtomicLong(0L)
    val opticalLayerReRecords = AtomicLong(0L)
    val softEdgeReRecords = AtomicLong(0L)
    val glassNodeDraws = AtomicLong(0L)

    fun reset() {
        pyramidRebuilds.set(0L)
        opticalLayerReRecords.set(0L)
        softEdgeReRecords.set(0L)
        glassNodeDraws.set(0L)
    }
}

/**
 * Pure JVM-testable dirty-tracking & cache-invalidation policy shared by [SharedBackdropPyramid]
 * and [GlassNode]. Explicitly decoupled from transient press progress/position so holding or
 * releasing any glass button triggers 0 pyramid rebuilds and 0 `opticalLayer` re-records.
 */
internal object BackdropDirtyTracker {
    data class PyramidSnapshot(
        val version: Long = -1L,
        val stageW: Int = 0,
        val stageH: Int = 0,
        val dark: Boolean = false,
        val density: Float = 0f,
    )

    data class ControlSnapshot(
        val pyramidVersion: Long = -1L,
        val posX: Float = Float.NaN,
        val posY: Float = Float.NaN,
        val widthPx: Float = 0f,
        val heightPx: Float = 0f,
        val shape: Shape? = null,
        val layoutDirection: LayoutDirection = LayoutDirection.Ltr,
        val dark: Boolean = false,
        val frost: Float = Float.NaN,
        val density: Float = 0f,
        val isSheet: Boolean = false,
        val surfaceIdentity: Int = 0,
        val edgeRevision: Long = 0L,
        val edgeAlpha: Float = 0f,
    )

    /**
     * Derives the unscaled top-left stage coordinate from a control's center in stage space.
     * Center-pivoted GPU press scaling (`TransformOrigin.Center`) leaves [centerInStage] invariant,
     * keeping `posInStage` strictly constant during button press/release (0 opticalLayer re-records),
     * while tracking every real layout move, scroll, IME shift, or size change.
     */
    fun unscaledOriginFromCenter(
        centerInStage: Offset,
        widthPx: Float,
        heightPx: Float,
    ): Offset = Offset(centerInStage.x - widthPx * 0.5f, centerInStage.y - heightPx * 0.5f)

    fun shouldRebuildPyramid(
        last: PyramidSnapshot,
        contentVersion: Long,
        stageW: Int,
        stageH: Int,
        dark: Boolean,
        density: Float,
        frozen: Boolean,
    ): Boolean {
        if (stageW <= 0 || stageH <= 0) return false
        val hasValidCache = last.version >= 0L && last.stageW == stageW && last.stageH == stageH
        if (hasValidCache && frozen) return false
        if (hasValidCache &&
            last.version == contentVersion &&
            last.dark == dark &&
            abs(last.density - density) < 0.001f
        ) {
            return false
        }
        return true
    }

    fun shouldReRecordControl(
        last: ControlSnapshot,
        pyramidVersion: Long,
        posInStage: Offset,
        widthPx: Float,
        heightPx: Float,
        shape: Shape,
        dark: Boolean,
        frost: Float,
        density: Float,
        isSheet: Boolean,
        edgeRevision: Long,
        edgeAlpha: Float,
        frozen: Boolean,
        layoutDirection: LayoutDirection = LayoutDirection.Ltr,
        surfaceIdentity: Int = 0,
    ): Boolean {
        if (widthPx <= 1f || heightPx <= 1f) return false
        val geometryMatches = abs(last.widthPx - widthPx) < 0.5f &&
            abs(last.heightPx - heightPx) < 0.5f &&
            last.shape == shape &&
            last.layoutDirection == layoutDirection &&
            abs(last.density - density) < 0.001f
        val hasValidCache = last.pyramidVersion >= 0L && geometryMatches && last.surfaceIdentity == surfaceIdentity
        if (hasValidCache && frozen) return false
        if (hasValidCache &&
            last.pyramidVersion == pyramidVersion &&
            abs(last.posX - posInStage.x) < 0.5f &&
            abs(last.posY - posInStage.y) < 0.5f &&
            last.dark == dark &&
            abs(last.frost - frost) < 0.001f &&
            last.isSheet == isSheet &&
            last.edgeRevision == edgeRevision &&
            abs(last.edgeAlpha - edgeAlpha) < 0.005f
        ) {
            return false
        }
        return true
    }

    /** Computes power-of-two aligned shared pyramid dimensions (`half = 2*quarter = 4*wide`). */
    fun alignedPyramidSizes(stageW: Int, stageH: Int): PyramidDimensions {
        val wideW = ((stageW + 7) / 8).coerceAtLeast(1)
        val wideH = ((stageH + 7) / 8).coerceAtLeast(1)
        return PyramidDimensions(
            halfW = wideW * 4,
            halfH = wideH * 4,
            quarterW = wideW * 2,
            quarterH = wideH * 2,
            wideW = wideW,
            wideH = wideH,
        )
    }
}

internal data class PyramidDimensions(
    val halfW: Int,
    val halfH: Int,
    val quarterW: Int,
    val quarterH: Int,
    val wideW: Int,
    val wideH: Int,
)

internal interface BackdropDrawObserver {
    fun onBackdropInvalidated()
}

/**
 * Native Compose `GraphicsLayer` backdrop recorder owned by a single [GlassStage].
 * Completely replaces `io.github.kyant0:backdrop`'s `LayerBackdrop` while adding:
 * - Monotonic [contentVersion] dirty tracking (0 work when static or pressed)
 * - Stage-local coordinate origin [stageCoords] (0 invalidation on whole-stage slide)
 * - External native-view invalidation hook ([BackdropInvalidator] for WebView `dispatchDraw`)
 */
@Stable
internal class BackdropSurface : BackdropInvalidator {
    var contentLayer: GraphicsLayer? = null
        internal set
    var stageCoords: LayoutCoordinates? = null
        internal set
    var widthPx: Int = 0
        internal set
    var heightPx: Int = 0
        internal set
    var backgroundColor: Color = Color.Black
        internal set
    var contentVersion: Long = 0L
        internal set

    @Volatile
    internal var isRecording: Boolean = false

    internal var captureNode: BackdropCaptureNode? = null
    private val observers = LinkedHashSet<BackdropDrawObserver>()
    private var frameNotifyScheduled = false
    private val frameCallback = Choreographer.FrameCallback {
        frameNotifyScheduled = false
        captureNode?.invalidateIfAttached()
        notifyObservers()
    }

    fun addObserver(observer: BackdropDrawObserver) {
        observers.add(observer)
    }

    fun removeObserver(observer: BackdropDrawObserver) {
        observers.remove(observer)
    }

    internal fun notifyObservers() {
        if (observers.isEmpty()) return
        // Copy-free fast iteration; observers never mutate set during invalidateDraw().
        for (obs in observers) {
            obs.onBackdropInvalidated()
        }
    }

    override fun invalidateContent() {
        if (isRecording) return
        contentVersion++
        if (!frameNotifyScheduled) {
            frameNotifyScheduled = true
            runCatching {
                Choreographer.getInstance().postFrameCallback(frameCallback)
            }.onFailure {
                // Pure JVM unit test environment without Android Looper/Choreographer.
                frameNotifyScheduled = false
                captureNode?.invalidateIfAttached()
                notifyObservers()
            }
        }
    }

    fun clearTransientState() {
        frameNotifyScheduled = false
        runCatching { Choreographer.getInstance().removeFrameCallback(frameCallback) }
        stageCoords = null
        widthPx = 0
        heightPx = 0
        contentVersion++
    }
}

internal fun Modifier.backdropCapture(
    surface: BackdropSurface,
    backgroundColor: Color,
    fillBackground: Boolean = true,
): Modifier = this then BackdropCaptureElement(surface, backgroundColor, fillBackground)

private data class BackdropCaptureElement(
    val surface: BackdropSurface,
    val backgroundColor: Color,
    val fillBackground: Boolean,
) : ModifierNodeElement<BackdropCaptureNode>() {
    override fun create(): BackdropCaptureNode =
        BackdropCaptureNode(surface, backgroundColor, fillBackground)

    override fun update(node: BackdropCaptureNode) {
        node.update(surface, backgroundColor, fillBackground)
    }

    override fun InspectorInfo.inspectableProperties() {
        name = "backdropCapture"
    }
}

internal class BackdropCaptureNode(
    private var surface: BackdropSurface,
    private var backgroundColor: Color,
    private var fillBackground: Boolean,
) : Modifier.Node(),
    DrawModifierNode,
    GlobalPositionAwareModifierNode,
    CompositionLocalConsumerModifierNode {

    private var ownedLayer: GraphicsLayer? = null

    fun update(newSurface: BackdropSurface, newBg: Color, newFill: Boolean) {
        val surfaceChanged = surface !== newSurface
        if (surfaceChanged) {
            if (surface.captureNode === this) surface.captureNode = null
            if (surface.contentLayer === ownedLayer) surface.contentLayer = null
            surface = newSurface
            surface.captureNode = this
            surface.contentLayer = ownedLayer
        }
        val visualChanged = backgroundColor != newBg || fillBackground != newFill
        backgroundColor = newBg
        fillBackground = newFill
        surface.backgroundColor = newBg
        if (surfaceChanged || visualChanged) {
            invalidateDraw()
        }
    }

    override fun onAttach() {
        surface.captureNode = this
        surface.backgroundColor = backgroundColor
    }

    override fun onDetach() {
        if (surface.captureNode === this) surface.captureNode = null
        ownedLayer?.let { layer ->
            if (surface.contentLayer === layer) surface.contentLayer = null
            requireGraphicsContext().releaseGraphicsLayer(layer)
        }
        ownedLayer = null
        surface.clearTransientState()
    }

    fun invalidateIfAttached() {
        if (isAttached) invalidateDraw()
    }

    override fun onGloballyPositioned(coordinates: LayoutCoordinates) {
        surface.stageCoords = if (coordinates.isAttached) coordinates else null
    }

    override fun ContentDrawScope.draw() {
        val w = ceil(size.width.toDouble()).toInt()
        val h = ceil(size.height.toDouble()).toInt()
        if (w <= 0 || h <= 0) {
            drawContent()
            return
        }
        val layer = ownedLayer ?: requireGraphicsContext().createGraphicsLayer().also {
            ownedLayer = it
            surface.contentLayer = it
        }
        surface.widthPx = w
        surface.heightPx = h
        surface.backgroundColor = backgroundColor

        surface.isRecording = true
        try {
            layer.record(IntSize(w, h)) {
                if (fillBackground) {
                    drawRect(backgroundColor)
                }
                this@draw.drawContent()
            }
        } finally {
            surface.isRecording = false
        }
        drawLayer(layer)

        surface.contentVersion++
        val surfaceState = currentValueOf(LocalSurfaceState)
        if (!surfaceState.isFrozen) {
            surface.notifyObservers()
        }
    }
}

/**
 * Single stage-level progressive 3-level Gaussian pyramid (`1/2 -> 1/4 -> 1/8 + wide blur`)
 * shared across ALL [SoftEdge] strips and ALL [Modifier.glass] controls inside a [GlassStage].
 *
 * Eliminates per-widget 4-layer pyramids (e.g., 101 Scratch RenderTargets / 38.7 MB -> ~10-15 / <10 MB).
 */
@Stable
internal class SharedBackdropPyramid {
    var halfLayer: GraphicsLayer? = null
        private set
    var quarterLayer: GraphicsLayer? = null
        private set
    var wideLayer: GraphicsLayer? = null
        private set

    var halfW: Int = 0; private set
    var halfH: Int = 0; private set
    var quarterW: Int = 0; private set
    var quarterH: Int = 0; private set
    var wideW: Int = 0; private set
    var wideH: Int = 0; private set

    private var ownerContext: GraphicsContext? = null
    private var snapshot = BackdropDirtyTracker.PyramidSnapshot()
    private var lastBlurRadiusPx: Float = -1f

    val version: Long get() = snapshot.version
    val hasValidContent: Boolean get() = halfLayer != null && wideLayer != null && snapshot.version >= 0L

    /**
     * Updates the shared 3-level pyramid ONLY when [BackdropSurface.contentVersion], size, theme,
     * or density changed AND [surfaceState] is not frozen. Returns `true` when layers are ready.
     */
    fun ensureUpToDate(
        surface: BackdropSurface,
        surfaceState: SurfaceState,
        dark: Boolean,
        density: Density,
        layoutDirection: LayoutDirection,
        graphicsContext: GraphicsContext,
    ): Boolean {
        val src = surface.contentLayer ?: return false
        val stageW = surface.widthPx
        val stageH = surface.heightPx
        if (stageW <= 0 || stageH <= 0) return false
        val densityVal = density.density

        val needRebuild = BackdropDirtyTracker.shouldRebuildPyramid(
            last = snapshot,
            contentVersion = surface.contentVersion,
            stageW = stageW,
            stageH = stageH,
            dark = dark,
            density = densityVal,
            frozen = surfaceState.isFrozen,
        )
        if (!needRebuild && halfLayer != null && quarterLayer != null && wideLayer != null) {
            return true
        }

        if (ownerContext != null && ownerContext !== graphicsContext) {
            release()
        }
        ownerContext = graphicsContext

        val dims = BackdropDirtyTracker.alignedPyramidSizes(stageW, stageH)
        // Pin pyramid levels to cached GPU textures (`CompositingStrategy.Offscreen`) so HWUI rasterizes
        // half (1/2) -> quarter (1/4) -> wide (1/8 + blur) ONCE per dirty `contentVersion`, and all
        // SoftEdge / Glass controls sample those cached textures without replaying `contentLayer` or
        // re-running BlurEffect per widget!
        val half = halfLayer ?: graphicsContext.createGraphicsLayer().also {
            it.compositingStrategy = CompositingStrategy.Offscreen
            halfLayer = it
        }
        val quarter = quarterLayer ?: graphicsContext.createGraphicsLayer().also {
            it.compositingStrategy = CompositingStrategy.Offscreen
            quarterLayer = it
        }
        val wide = wideLayer ?: graphicsContext.createGraphicsLayer().also {
            it.compositingStrategy = CompositingStrategy.Offscreen
            wideLayer = it
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val blurRadius = IOSLiquidGlass.pyramidWideBlurRadiusPx(dark = dark, density = densityVal)
            if (abs(blurRadius - lastBlurRadiusPx) > 0.02f) {
                wide.renderEffect = PlatformRenderEffect.createBlurEffect(
                    blurRadius,
                    blurRadius,
                    PlatformShader.TileMode.CLAMP,
                ).asComposeRenderEffect()
                lastBlurRadiusPx = blurRadius
            }
        }

        val bg = surface.backgroundColor
        half.record(density, layoutDirection, IntSize(dims.halfW, dims.halfH)) {
            drawRect(bg)
            scale(0.5f, 0.5f, pivot = Offset.Zero) {
                drawLayer(src)
            }
        }
        quarter.record(density, layoutDirection, IntSize(dims.quarterW, dims.quarterH)) {
            scale(0.5f, 0.5f, pivot = Offset.Zero) {
                drawLayer(half)
            }
        }
        wide.record(density, layoutDirection, IntSize(dims.wideW, dims.wideH)) {
            scale(0.5f, 0.5f, pivot = Offset.Zero) {
                drawLayer(quarter)
            }
        }

        halfW = dims.halfW
        halfH = dims.halfH
        quarterW = dims.quarterW
        quarterH = dims.quarterH
        wideW = dims.wideW
        wideH = dims.wideH
        snapshot = BackdropDirtyTracker.PyramidSnapshot(
            version = surface.contentVersion,
            stageW = stageW,
            stageH = stageH,
            dark = dark,
            density = densityVal,
        )
        GlassPipelineMetrics.pyramidRebuilds.incrementAndGet()
        return true
    }

    fun release() {
        val ctx = ownerContext
        if (ctx != null) {
            halfLayer?.let { ctx.releaseGraphicsLayer(it) }
            quarterLayer?.let { ctx.releaseGraphicsLayer(it) }
            wideLayer?.let { ctx.releaseGraphicsLayer(it) }
        }
        halfLayer = null
        quarterLayer = null
        wideLayer = null
        ownerContext = null
        halfW = 0
        halfH = 0
        quarterW = 0
        quarterH = 0
        wideW = 0
        wideH = 0
        lastBlurRadiusPx = -1f
        snapshot = BackdropDirtyTracker.PyramidSnapshot()
    }
}

/**
 * Published state of an active [TopEdge] or [BottomEdge] band inside a [GlassStage].
 * Toolbar glass controls composite directly over these pre-blurred strip layers + scrim so
 * Liquid Glass refracts the softened scroll edge instead of x-raying straight to raw text,
 * with zero redundant full-screen captures.
 */
@Stable
internal class EdgeOverlayBand {
    var active: Boolean = false
        private set
    var coreLayer: GraphicsLayer? = null
        private set
    var haloLayer: GraphicsLayer? = null
        private set
    var corePadTopHalfPx: Float = 0f
        private set
    var haloPadTopQuarterPx: Float = 0f
        private set
    var scrimBrush: Brush? = null
        private set
    var edgeLeftInStagePx: Float = 0f
        private set
    var edgeTopInStagePx: Float = 0f
        private set
    var edgeWidthPx: Float = 0f
        private set
    var edgeHeightPx: Float = 0f
        private set
    var visibilityAlpha: Float = 0f
        private set
    var revision: Long = 0L
        private set

    fun update(
        coreLayer: GraphicsLayer?,
        haloLayer: GraphicsLayer?,
        corePadTopHalfPx: Float,
        haloPadTopQuarterPx: Float,
        scrimBrush: Brush?,
        edgeLeftInStagePx: Float,
        edgeTopInStagePx: Float,
        edgeWidthPx: Float,
        edgeHeightPx: Float,
        visibilityAlpha: Float,
    ) {
        val clampedAlpha = visibilityAlpha.coerceIn(0f, 1f)
        val structuralChanged = !active ||
            this.coreLayer !== coreLayer ||
            this.haloLayer !== haloLayer ||
            abs(this.corePadTopHalfPx - corePadTopHalfPx) >= 0.5f ||
            abs(this.haloPadTopQuarterPx - haloPadTopQuarterPx) >= 0.5f ||
            this.scrimBrush !== scrimBrush ||
            abs(this.edgeLeftInStagePx - edgeLeftInStagePx) >= 0.5f ||
            abs(this.edgeTopInStagePx - edgeTopInStagePx) >= 0.5f ||
            abs(this.edgeWidthPx - edgeWidthPx) >= 0.5f ||
            abs(this.edgeHeightPx - edgeHeightPx) >= 0.5f

        this.active = true
        this.coreLayer = coreLayer
        this.haloLayer = haloLayer
        this.corePadTopHalfPx = corePadTopHalfPx
        this.haloPadTopQuarterPx = haloPadTopQuarterPx
        this.scrimBrush = scrimBrush
        this.edgeLeftInStagePx = edgeLeftInStagePx
        this.edgeTopInStagePx = edgeTopInStagePx
        this.edgeWidthPx = edgeWidthPx
        this.edgeHeightPx = edgeHeightPx
        this.visibilityAlpha = clampedAlpha
        if (structuralChanged) {
            revision++
        }
    }

    fun clear() {
        if (!active) return
        active = false
        coreLayer = null
        haloLayer = null
        scrimBrush = null
        visibilityAlpha = 0f
        revision++
    }
}

@Stable
internal class GlassStageEnvironment {
    val surface = BackdropSurface()
    val pyramid = SharedBackdropPyramid()
    val topEdge = EdgeOverlayBand()
    val bottomEdge = EdgeOverlayBand()

    fun resetCacheState() {
        topEdge.clear()
        bottomEdge.clear()
        pyramid.release()
        surface.clearTransientState()
    }
}

internal val LocalGlassStageEnv = compositionLocalOf<GlassStageEnvironment?> { null }
internal val LocalActiveEdgeBand = compositionLocalOf<EdgeOverlayBand?> { null }
