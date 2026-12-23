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
import androidx.compose.ui.graphics.drawscope.translate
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
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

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
    val activePyramidStages: Int = 0,
    val activePyramidBands: Int = 0,
    val pyramidCoveragePercent: Int = 0,
    val stageCaptureSkips: Long = 0L,
)

/**
 * Read-only access to `:ui-kit` v2 pipeline counters (mutation remains strictly `internal`).
 */
object GlassRenderMetrics {
    fun snapshot(): GlassRenderMetricsSnapshot {
        val stats = GlassPipelineMetrics.stageStats.values
        var activeStages = 0
        var activeBands = 0
        var capturedArea = 0L
        var stageArea = 0L
        for (s in stats) {
            if (s.bandCount > 0) {
                activeStages++
                activeBands += s.bandCount
                capturedArea += s.capturedAreaPx
                stageArea += s.stageAreaPx
            }
        }
        val coverage = if (stageArea > 0L) {
            ((capturedArea * 100L) / stageArea).toInt().coerceIn(0, 100)
        } else {
            0
        }
        return GlassRenderMetricsSnapshot(
            pyramidRebuilds = GlassPipelineMetrics.pyramidRebuilds.get(),
            opticalLayerReRecords = GlassPipelineMetrics.opticalLayerReRecords.get(),
            softEdgeReRecords = GlassPipelineMetrics.softEdgeReRecords.get(),
            glassNodeDraws = GlassPipelineMetrics.glassNodeDraws.get(),
            activePyramidStages = activeStages,
            activePyramidBands = activeBands,
            pyramidCoveragePercent = coverage,
            stageCaptureSkips = GlassPipelineMetrics.stageCaptureSkips.get(),
        )
    }
}

/**
 * Lightweight counters for unit tests and AVD profiling verifying zero pyramid/opticalLayer
 * re-records during continuous press animations, whole-stage translations, and on-demand band coverage.
 */
internal object GlassPipelineMetrics {
    internal data class StagePyramidStats(
        val bandCount: Int,
        val capturedAreaPx: Long,
        val stageAreaPx: Long,
    )

    val pyramidRebuilds = AtomicLong(0L)
    val opticalLayerReRecords = AtomicLong(0L)
    val softEdgeReRecords = AtomicLong(0L)
    val glassNodeDraws = AtomicLong(0L)
    val stageCaptureSkips = AtomicLong(0L)
    val stageStats = ConcurrentHashMap<Int, StagePyramidStats>()

    fun reset() {
        pyramidRebuilds.set(0L)
        opticalLayerReRecords.set(0L)
        softEdgeReRecords.set(0L)
        glassNodeDraws.set(0L)
        stageCaptureSkips.set(0L)
        stageStats.clear()
    }
}

/**
 * Active consumer rectangle in stage-local full-resolution pixels, plus the optical blur/halo
 * context padding required around it so band-edge clamping never leaks into the glass interior.
 */
internal data class BackdropRegionRect(
    val leftPx: Float,
    val topPx: Float,
    val rightPx: Float,
    val bottomPx: Float,
    val padPx: Float,
) {
    val isValid: Boolean
        get() = leftPx.isFinite() &&
            topPx.isFinite() &&
            rightPx.isFinite() &&
            bottomPx.isFinite() &&
            padPx.isFinite() &&
            rightPx > leftPx + 0.5f &&
            bottomPx > topPx + 0.5f
}

/**
 * 8px-aligned full-resolution stage rectangle owned by one [PyramidBand].
 * Because every coordinate and dimension is a strict integer multiple of 8px, its `1/2`, `1/4`,
 * and `1/8` pyramid textures align with exact integer pixel origins and zero subpixel drift.
 */
internal data class PyramidBandRect(
    val originX: Int,
    val originY: Int,
    val widthPx: Int,
    val heightPx: Int,
) {
    val rightPx: Int get() = originX + widthPx
    val bottomPx: Int get() = originY + heightPx
    val areaPx: Long get() = widthPx.toLong() * heightPx.toLong()
    val halfW: Int get() = widthPx / 2
    val halfH: Int get() = heightPx / 2
    val quarterW: Int get() = widthPx / 4
    val quarterH: Int get() = heightPx / 4
    val wideW: Int get() = widthPx / 8
    val wideH: Int get() = heightPx / 8

    fun containsRegion(left: Float, top: Float, right: Float, bottom: Float): Boolean {
        val cLeft = left.coerceAtLeast(0f)
        val cTop = top.coerceAtLeast(0f)
        val cRight = right.coerceAtLeast(cLeft)
        val cBottom = bottom.coerceAtLeast(cTop)
        return originX <= cLeft + 0.5f &&
            originY <= cTop + 0.5f &&
            rightPx >= cRight - 0.5f &&
            bottomPx >= cBottom - 0.5f
    }

    fun overlapAreaPx(left: Float, top: Float, right: Float, bottom: Float): Float {
        val x0 = max(originX.toFloat(), left)
        val y0 = max(originY.toFloat(), top)
        val x1 = min(rightPx.toFloat(), right)
        val y1 = min(bottomPx.toFloat(), bottom)
        return if (x1 > x0 && y1 > y0) (x1 - x0) * (y1 - y0) else 0f
    }
}

/**
 * Pure JVM region clustering & quantization planner for on-demand band-scoped pyramid capture:
 * - **0 active consumers**: returns `emptyList()` -> 0 pyramid FBOs, 0 blur passes.
 * - **Sparse layouts (e.g. ConversationScreen top/bottom bars, Sidebar)**: merges padded regions
 *   into 1 or 2 disjoint 64px-quantized bands, skipping the empty middle ~55–85% of the screen.
 * - **Dense full-screen layouts (e.g. `stress` 14 widgets)**: collapses automatically to 1 full-stage
 *   band when combined coverage exceeds [FULL_STAGE_AREA_THRESHOLD] (`78%`).
 *
 * **Guarantee**: every valid input region (including its full `padPx` margin) is strictly contained
 * in at least one returned [PyramidBandRect], and every coordinate/size is an exact multiple of 8px.
 */
internal object BackdropRegionPlanner {
    /** Coarse quantization grid (64 full-res px = 8 wide-blur texels) to prevent FBO size thrashing. */
    const val BAND_GRID_PX: Int = 64
    /** Collapse 1 or 2 bands to full-stage when covered area exceeds this fraction of stage area. */
    const val FULL_STAGE_AREA_THRESHOLD: Float = 0.78f
    /** Only split into 2 bands when splitting saves at least 15% area vs 1 merged bounding band. */
    const val TWO_BAND_MAX_RATIO_OF_MERGED: Float = 0.85f

    private data class SpanBox(var minX: Int, var minY: Int, var maxX: Int, var maxY: Int) {
        fun toBandRect(): PyramidBandRect = PyramidBandRect(
            originX = minX,
            originY = minY,
            widthPx = (maxX - minX).coerceAtLeast(8),
            heightPx = (maxY - minY).coerceAtLeast(8),
        )
    }

    fun alignedStageSize(stageW: Int, stageH: Int): IntSize {
        val w = ((stageW + 7) / 8).coerceAtLeast(1) * 8
        val h = ((stageH + 7) / 8).coerceAtLeast(1) * 8
        return IntSize(w, h)
    }

    fun planBands(
        regions: List<BackdropRegionRect>,
        stageW: Int,
        stageH: Int,
    ): List<PyramidBandRect> {
        if (stageW <= 0 || stageH <= 0 || regions.isEmpty()) return emptyList()
        val aligned = alignedStageSize(stageW, stageH)
        val aw = aligned.width
        val ah = aligned.height
        val stageArea = aw.toLong() * ah.toLong()
        if (stageArea <= 0L) return emptyList()

        val quantized = ArrayList<SpanBox>(regions.size)
        for (r in regions) {
            if (!r.isValid) continue
            val pad = r.padPx.coerceAtLeast(0f)
            val l = (r.leftPx - pad).coerceIn(0f, aw.toFloat())
            val t = (r.topPx - pad).coerceIn(0f, ah.toFloat())
            val ri = (r.rightPx + pad).coerceIn(l, aw.toFloat())
            val b = (r.bottomPx + pad).coerceIn(t, ah.toFloat())
            if (ri - l <= 0.5f || b - t <= 0.5f) continue

            val ql = (floor(l / BAND_GRID_PX).toInt() * BAND_GRID_PX).coerceIn(0, (aw - 8).coerceAtLeast(0))
            val qt = (floor(t / BAND_GRID_PX).toInt() * BAND_GRID_PX).coerceIn(0, (ah - 8).coerceAtLeast(0))
            val qr = (ceil(ri / BAND_GRID_PX).toInt() * BAND_GRID_PX).coerceIn((ql + 8).coerceAtMost(aw), aw)
            val qb = (ceil(b / BAND_GRID_PX).toInt() * BAND_GRID_PX).coerceIn((qt + 8).coerceAtMost(ah), ah)
            quantized.add(SpanBox(ql, qt, qr, qb))
        }
        if (quantized.isEmpty()) return emptyList()

        quantized.sortBy { it.minY }
        val clusters = ArrayList<SpanBox>(quantized.size)
        for (box in quantized) {
            val prev = clusters.lastOrNull()
            if (prev != null && box.minY <= prev.maxY) {
                prev.minX = min(prev.minX, box.minX)
                prev.maxX = max(prev.maxX, box.maxX)
                prev.maxY = max(prev.maxY, box.maxY)
            } else {
                clusters.add(box)
            }
        }

        val fullBand = PyramidBandRect(0, 0, aw, ah)
        if (clusters.size == 1) {
            val single = clusters[0].toBandRect()
            return if (single.areaPx >= (stageArea * FULL_STAGE_AREA_THRESHOLD).toLong()) {
                listOf(fullBand)
            } else {
                listOf(single)
            }
        }

        // Partition clusters along the largest empty vertical gap into at most 2 disjoint bands.
        var bestSplit = 0
        var bestGap = -1
        for (i in 0 until clusters.lastIndex) {
            val gap = clusters[i + 1].minY - clusters[i].maxY
            if (gap > bestGap) {
                bestGap = gap
                bestSplit = i
            }
        }

        val bandA = unionClusters(clusters, 0, bestSplit)
        val bandB = unionClusters(clusters, bestSplit + 1, clusters.lastIndex)
        val merged = unionTwo(bandA, bandB)
        val twoArea = bandA.areaPx + bandB.areaPx

        if (twoArea >= (merged.areaPx * TWO_BAND_MAX_RATIO_OF_MERGED).toLong()) {
            return if (merged.areaPx >= (stageArea * FULL_STAGE_AREA_THRESHOLD).toLong()) {
                listOf(fullBand)
            } else {
                listOf(merged)
            }
        }
        if (twoArea >= (stageArea * FULL_STAGE_AREA_THRESHOLD).toLong()) {
            return listOf(fullBand)
        }
        return listOf(bandA, bandB)
    }

    private fun unionClusters(clusters: List<SpanBox>, from: Int, to: Int): PyramidBandRect {
        var minX = Int.MAX_VALUE
        var minY = Int.MAX_VALUE
        var maxX = Int.MIN_VALUE
        var maxY = Int.MIN_VALUE
        for (i in from..to) {
            val c = clusters[i]
            if (c.minX < minX) minX = c.minX
            if (c.minY < minY) minY = c.minY
            if (c.maxX > maxX) maxX = c.maxX
            if (c.maxY > maxY) maxY = c.maxY
        }
        return PyramidBandRect(
            originX = minX,
            originY = minY,
            widthPx = (maxX - minX).coerceAtLeast(8),
            heightPx = (maxY - minY).coerceAtLeast(8),
        )
    }

    private fun unionTwo(a: PyramidBandRect, b: PyramidBandRect): PyramidBandRect {
        val minX = min(a.originX, b.originX)
        val minY = min(a.originY, b.originY)
        val maxX = max(a.rightPx, b.rightPx)
        val maxY = max(a.bottomPx, b.bottomPx)
        return PyramidBandRect(minX, minY, (maxX - minX).coerceAtLeast(8), (maxY - minY).coerceAtLeast(8))
    }
}

/**
 * Per-consumer active-region handle registered with [BackdropRegionRegistry].
 * Updating with identical unscaled coordinates (e.g. during center-pivoted button press scaling)
 * is a strict no-op (0 regionVersion bumps, 0 pyramid rebuilds).
 */
internal class BackdropRegionHandle internal constructor(
    private val registry: BackdropRegionRegistry,
) {
    var active: Boolean = false
        private set
    var leftPx: Float = 0f
        private set
    var topPx: Float = 0f
        private set
    var rightPx: Float = 0f
        private set
    var bottomPx: Float = 0f
        private set
    var padPx: Float = 0f
        private set

    fun update(
        active: Boolean,
        leftPx: Float,
        topPx: Float,
        rightPx: Float,
        bottomPx: Float,
        padPx: Float,
    ): Boolean {
        val nextActive = active &&
            leftPx.isFinite() &&
            topPx.isFinite() &&
            rightPx.isFinite() &&
            bottomPx.isFinite() &&
            padPx.isFinite() &&
            rightPx > leftPx + 0.5f &&
            bottomPx > topPx + 0.5f
        val changed = this.active != nextActive ||
            (
                nextActive && (
                    abs(this.leftPx - leftPx) >= 0.5f ||
                        abs(this.topPx - topPx) >= 0.5f ||
                        abs(this.rightPx - rightPx) >= 0.5f ||
                        abs(this.bottomPx - bottomPx) >= 0.5f ||
                        abs(this.padPx - padPx) >= 0.5f
                    )
                )
        val wasActive = this.active
        this.active = nextActive
        if (nextActive) {
            this.leftPx = leftPx
            this.topPx = topPx
            this.rightPx = rightPx
            this.bottomPx = bottomPx
            this.padPx = padPx
        }
        if (changed) {
            registry.onHandleMutated(becameActive = !wasActive && nextActive)
        }
        return changed
    }

    fun deactivate(): Boolean {
        if (!active) return false
        active = false
        registry.onHandleMutated(becameActive = false)
        return true
    }

    fun release() {
        registry.unregister(this)
    }

    fun toRect(): BackdropRegionRect = BackdropRegionRect(leftPx, topPx, rightPx, bottomPx, padPx)
}

/**
 * Tracks all Live glass & SoftEdge sampling regions attached to a single [BackdropSurface].
 * Enables automatic zero-consumer bypass and band-scoped pyramid allocation with zero caller boilerplate.
 */
@Stable
internal class BackdropRegionRegistry(
    private val onActivationNeeded: () -> Unit,
    private val onRegionDeactivated: () -> Unit,
    private val onBecameEmpty: () -> Unit,
    private val onRegionsMutated: () -> Unit = {},
) {
    private val handles = LinkedHashSet<BackdropRegionHandle>()
    var regionVersion: Long = 0L
        private set

    val hasActiveRegions: Boolean
        get() {
            for (h in handles) {
                if (h.active) return true
            }
            return false
        }

    fun register(): BackdropRegionHandle {
        val handle = BackdropRegionHandle(this)
        handles.add(handle)
        return handle
    }

    fun unregister(handle: BackdropRegionHandle) {
        val wasActive = handle.active
        if (handles.remove(handle) && wasActive) {
            regionVersion++
            if (!hasActiveRegions) {
                onBecameEmpty()
            } else {
                onRegionDeactivated()
            }
            onRegionsMutated()
        }
    }

    internal fun onHandleMutated(becameActive: Boolean) {
        regionVersion++
        if (becameActive) {
            onActivationNeeded()
        } else if (!hasActiveRegions) {
            onBecameEmpty()
        } else {
            onRegionDeactivated()
        }
        onRegionsMutated()
    }

    fun computeBands(stageW: Int, stageH: Int): List<PyramidBandRect> {
        if (handles.isEmpty() || stageW <= 0 || stageH <= 0) return emptyList()
        val activeRects = ArrayList<BackdropRegionRect>(handles.size)
        for (h in handles) {
            if (h.active) {
                activeRects.add(h.toRect())
            }
        }
        if (activeRects.isEmpty()) return emptyList()
        return BackdropRegionPlanner.planBands(activeRects, stageW, stageH)
    }

    fun clear() {
        handles.clear()
        regionVersion++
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
        val regionVersion: Long = -1L,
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
        val bandGeneration: Long = 0L,
        val bandOriginX: Int = 0,
        val bandOriginY: Int = 0,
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
        regionVersion: Long = last.regionVersion,
    ): Boolean {
        if (stageW <= 0 || stageH <= 0) return false
        val hasValidCache = last.version >= 0L && last.stageW == stageW && last.stageH == stageH
        // Freeze content redraws during transitions, while still allowing band geometry changes
        // (regionVersion) so a control mounted mid-transition never samples outside existing bands.
        if (hasValidCache && frozen && last.regionVersion == regionVersion) return false
        if (hasValidCache &&
            last.version == contentVersion &&
            last.regionVersion == regionVersion &&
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
        bandGeneration: Long = 0L,
        bandOriginX: Int = 0,
        bandOriginY: Int = 0,
    ): Boolean {
        if (widthPx <= 1f || heightPx <= 1f) return false
        val geometryMatches = abs(last.widthPx - widthPx) < 0.5f &&
            abs(last.heightPx - heightPx) < 0.5f &&
            last.shape == shape &&
            last.layoutDirection == layoutDirection &&
            abs(last.density - density) < 0.001f
        // Resource generation & surface identity MUST always match even while frozen so a control
        // never draws an opticalLayer referencing released/reallocated GPU GraphicsLayers.
        val hasValidCache = last.pyramidVersion >= 0L &&
            geometryMatches &&
            last.surfaceIdentity == surfaceIdentity &&
            last.bandGeneration == bandGeneration
        // Even while frozen, a band-origin shift MUST re-record so stationary controls stay aligned
        // with the merged/resized shared band texture.
        if (hasValidCache && frozen && last.bandOriginX == bandOriginX && last.bandOriginY == bandOriginY) return false
        if (hasValidCache &&
            last.pyramidVersion == pyramidVersion &&
            last.bandOriginX == bandOriginX &&
            last.bandOriginY == bandOriginY &&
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
    fun onStageCoordsChanged() {}
}

/**
 * Native Compose `GraphicsLayer` backdrop recorder owned by a single [GlassStage].
 * Completely replaces `io.github.kyant0:backdrop`'s `LayerBackdrop` while adding:
 * - Automatic region registry ([regions]) driving on-demand band capture & zero-consumer bypass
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
    internal var onRegionsCleared: (() -> Unit)? = null
    internal var onRegionDeactivated: (() -> Unit)? = null
    private var lastPlannedBands: List<PyramidBandRect> = emptyList()
    private var bandNotifyScheduled = false
    private val bandNotifyCallback = Choreographer.FrameCallback {
        bandNotifyScheduled = false
        notifyObservers()
    }

    val regions: BackdropRegionRegistry = BackdropRegionRegistry(
        onActivationNeeded = {
            if (contentLayer == null) {
                captureNode?.invalidateIfAttached()
            }
        },
        onRegionDeactivated = {
            onRegionDeactivated?.invoke()
        },
        onBecameEmpty = {
            lastPlannedBands = emptyList()
            onRegionsCleared?.invoke()
            captureNode?.invalidateIfAttached()
        },
        onRegionsMutated = {
            if (widthPx > 0 && heightPx > 0) {
                val nextBands = regions.computeBands(widthPx, heightPx)
                if (nextBands != lastPlannedBands) {
                    val hadBands = lastPlannedBands.isNotEmpty()
                    lastPlannedBands = nextBands
                    // Whenever the quantized band layout changes (e.g. a sibling glass mounts/unmounts
                    // and shifts a shared band's origin), immediately invalidate all attached observers
                    // so stationary siblings re-sample against the new band origin on this very frame.
                    if (hadBands) {
                        notifyObservers()
                    }
                }
            }
        },
    )

    internal fun syncCommittedBands(bands: List<PyramidBandRect>) {
        lastPlannedBands = bands
    }

    internal fun scheduleObserversInvalidation() {
        if (observers.isEmpty() || bandNotifyScheduled) return
        bandNotifyScheduled = true
        runCatching {
            Choreographer.getInstance().postFrameCallback(bandNotifyCallback)
        }.onFailure {
            bandNotifyScheduled = false
            notifyObservers()
        }
    }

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
        for (obs in observers) {
            obs.onBackdropInvalidated()
        }
    }

    internal fun notifyStageCoordsChanged() {
        if (observers.isEmpty()) return
        for (obs in observers) {
            obs.onStageCoordsChanged()
        }
    }

    override fun invalidateContent() {
        if (isRecording) return
        contentVersion++
        if (!regions.hasActiveRegions) return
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
        bandNotifyScheduled = false
        lastPlannedBands = emptyList()
        runCatching { Choreographer.getInstance().removeFrameCallback(frameCallback) }
        runCatching { Choreographer.getInstance().removeFrameCallback(bandNotifyCallback) }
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
    private var hasBootstrapped: Boolean = false
    private var lastStageSize: IntSize = IntSize.Zero

    fun update(newSurface: BackdropSurface, newBg: Color, newFill: Boolean) {
        val surfaceChanged = surface !== newSurface
        if (surfaceChanged) {
            if (surface.captureNode === this) surface.captureNode = null
            if (surface.contentLayer === ownedLayer) surface.contentLayer = null
            surface = newSurface
            surface.captureNode = this
            surface.contentLayer = ownedLayer
            hasBootstrapped = false
            lastStageSize = IntSize.Zero
        }
        val visualChanged = backgroundColor != newBg || fillBackground != newFill
        backgroundColor = newBg
        fillBackground = newFill
        surface.backgroundColor = newBg
        if (surfaceChanged || visualChanged) {
            invalidateDraw()
        }
    }

    private fun releaseOwnedLayer() {
        ownedLayer?.let { layer ->
            if (surface.contentLayer === layer) surface.contentLayer = null
            if (isAttached) requireGraphicsContext().releaseGraphicsLayer(layer)
        }
        ownedLayer = null
    }

    override fun onAttach() {
        surface.captureNode = this
        surface.backgroundColor = backgroundColor
        hasBootstrapped = false
        lastStageSize = IntSize.Zero
    }

    override fun onDetach() {
        if (surface.captureNode === this) surface.captureNode = null
        releaseOwnedLayer()
        surface.clearTransientState()
    }

    fun invalidateIfAttached() {
        if (isAttached) invalidateDraw()
    }

    override fun onGloballyPositioned(coordinates: LayoutCoordinates) {
        val next = if (coordinates.isAttached) coordinates else null
        val becameAvailable = surface.stageCoords == null && next != null
        val nextSize = next?.size ?: IntSize.Zero
        val sizeChanged = next != null && nextSize != lastStageSize
        surface.stageCoords = next
        lastStageSize = nextSize
        if (becameAvailable || sizeChanged) {
            surface.notifyStageCoordsChanged()
        }
    }

    override fun ContentDrawScope.draw() {
        val w = ceil(size.width.toDouble()).toInt()
        val h = ceil(size.height.toDouble()).toInt()
        if (w <= 0 || h <= 0) {
            drawContent()
            return
        }
        surface.widthPx = w
        surface.heightPx = h
        surface.backgroundColor = backgroundColor

        // Zero-consumer bypass: once Frame 0 has given Layer 1 a chance to register active regions,
        // skip contentLayer DisplayList recording completely whenever 0 Live glass / SoftEdge regions
        // are active (0 capture overhead, 0 pyramid FBOs).
        if (hasBootstrapped && !surface.regions.hasActiveRegions) {
            releaseOwnedLayer()
            if (fillBackground) {
                drawRect(backgroundColor)
            }
            drawContent()
            GlassPipelineMetrics.stageCaptureSkips.incrementAndGet()
            return
        }

        val layer = ownedLayer ?: requireGraphicsContext().createGraphicsLayer().also {
            ownedLayer = it
            surface.contentLayer = it
        }
        hasBootstrapped = true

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
 * One quantized band slice (`half` 1/2× -> `quarter` 1/4× -> `wide` 1/8× + blur) owned by
 * [SharedBackdropPyramid]. Preserves its `GraphicsLayer` textures across frames whenever its
 * quantized [rect] matches, avoiding Skia scratch RenderTarget thrashing.
 */
internal class PyramidBand {
    var rect: PyramidBandRect = PyramidBandRect(0, 0, 0, 0)
        private set
    var halfLayer: GraphicsLayer? = null
        private set
    var quarterLayer: GraphicsLayer? = null
        private set
    var wideLayer: GraphicsLayer? = null
        private set

    /**
     * Strictly monotonic across the entire lifetime of this [PyramidBand] — NEVER reset by [release]
     * so reallocated GPU layers after a zero-consumer cycle can never collide with stale consumer caches.
     */
    var version: Long = 0L
        private set

    /**
     * Strictly monotonic resource allocation generation, incremented whenever underlying GPU
     * [GraphicsLayer]s are allocated or released. Checked unconditionally (even while frozen) so no
     * control or SoftEdge ever draws a cached layer referencing released textures.
     */
    var resourceGeneration: Long = 0L
        private set

    private var ownerContext: GraphicsContext? = null
    private var lastContentVersion: Long = -1L
    private var lastDark: Boolean = false
    private var lastDensity: Float = 0f
    private var lastBlurRadiusPx: Float = -1f

    val isReady: Boolean
        get() = halfLayer != null && quarterLayer != null && wideLayer != null && version > 0L

    /**
     * Re-records this band ONLY if its rect, [BackdropSurface.contentVersion], theme, or density
     * changed (and not [frozen]). Returns `true` if the band actually rebuilt on this call.
     */
    fun ensureUpToDate(
        targetRect: PyramidBandRect,
        surface: BackdropSurface,
        frozen: Boolean,
        dark: Boolean,
        density: Density,
        layoutDirection: LayoutDirection,
        graphicsContext: GraphicsContext,
    ): Boolean {
        val src = surface.contentLayer ?: return false
        val densityVal = density.density
        val sameRect = isReady && rect == targetRect
        if (sameRect && frozen) return false
        if (sameRect &&
            lastContentVersion == surface.contentVersion &&
            lastDark == dark &&
            abs(lastDensity - densityVal) < 0.001f
        ) {
            return false
        }

        if (ownerContext != null && ownerContext !== graphicsContext) {
            release()
        }
        ownerContext = graphicsContext

        // Pin pyramid levels to cached GPU textures (`CompositingStrategy.Offscreen`) so HWUI rasterizes
        // half (1/2) -> quarter (1/4) -> wide (1/8 + blur) ONCE per dirty `contentVersion`, and all
        // SoftEdge / Glass controls sample those cached textures without replaying `contentLayer` or
        // re-running BlurEffect per widget!
        var allocatedFreshLayers = false
        val half = halfLayer ?: graphicsContext.createGraphicsLayer().also {
            it.compositingStrategy = CompositingStrategy.Offscreen
            halfLayer = it
            allocatedFreshLayers = true
        }
        val quarter = quarterLayer ?: graphicsContext.createGraphicsLayer().also {
            it.compositingStrategy = CompositingStrategy.Offscreen
            quarterLayer = it
            allocatedFreshLayers = true
        }
        val wide = wideLayer ?: graphicsContext.createGraphicsLayer().also {
            it.compositingStrategy = CompositingStrategy.Offscreen
            wideLayer = it
            allocatedFreshLayers = true
        }
        if (allocatedFreshLayers) {
            resourceGeneration++
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val blurRadius = IOSLiquidGlass.pyramidWideBlurRadiusPx(dark = dark, density = densityVal)
            if (allocatedFreshLayers || abs(blurRadius - lastBlurRadiusPx) > 0.02f) {
                wide.renderEffect = PlatformRenderEffect.createBlurEffect(
                    blurRadius,
                    blurRadius,
                    PlatformShader.TileMode.CLAMP,
                ).asComposeRenderEffect()
                lastBlurRadiusPx = blurRadius
            }
        }

        val bg = surface.backgroundColor
        val ox = targetRect.originX.toFloat()
        val oy = targetRect.originY.toFloat()
        half.record(density, layoutDirection, IntSize(targetRect.halfW, targetRect.halfH)) {
            drawRect(bg)
            scale(0.5f, 0.5f, pivot = Offset.Zero) {
                translate(-ox, -oy) {
                    drawLayer(src)
                }
            }
        }
        quarter.record(density, layoutDirection, IntSize(targetRect.quarterW, targetRect.quarterH)) {
            scale(0.5f, 0.5f, pivot = Offset.Zero) {
                drawLayer(half)
            }
        }
        wide.record(density, layoutDirection, IntSize(targetRect.wideW, targetRect.wideH)) {
            scale(0.5f, 0.5f, pivot = Offset.Zero) {
                drawLayer(quarter)
            }
        }

        rect = targetRect
        lastContentVersion = surface.contentVersion
        lastDark = dark
        lastDensity = densityVal
        version++
        return true
    }

    fun release() {
        val hadLayers = halfLayer != null || quarterLayer != null || wideLayer != null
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
        rect = PyramidBandRect(0, 0, 0, 0)
        // Never reset `version` or `resourceGeneration` — bump `resourceGeneration` on release so any
        // cached consumer immediately sees its referenced textures are invalid.
        if (hadLayers) {
            resourceGeneration++
        }
        lastContentVersion = -1L
        lastDark = false
        lastDensity = 0f
        lastBlurRadiusPx = -1f
    }
}

/**
 * On-demand band-scoped progressive 3-level Gaussian pyramid (`1/2 -> 1/4 -> 1/8 + wide blur`)
 * shared across ALL [SoftEdge] strips and ALL [Modifier.glass] controls inside a [GlassStage].
 *
 * Automatically clusters registered active regions into 0..2 disjoint bands (e.g. TopBar + BottomBar
 * on ConversationScreen, skipping the middle ~55–65% empty area; 0 bands when no live glass/soft-edge
 * is active; collapsing cleanly to 1 full-stage band when controls cover >= 78% of the viewport).
 */
@Stable
internal class SharedBackdropPyramid {
    private val slotA = PyramidBand()
    private val slotB = PyramidBand()
    private val activeBands = ArrayList<PyramidBand>(2)
    private var snapshot = BackdropDirtyTracker.PyramidSnapshot()

    val version: Long get() = snapshot.version
    val activeBandCount: Int get() = activeBands.size
    val hasValidContent: Boolean get() = activeBands.isNotEmpty() && activeBands.all { it.isReady }

    /**
     * Updates only the active bands when [BackdropSurface.contentVersion], active region layout,
     * stage size, theme, or density changed AND [surfaceState] is not frozen.
     */
    fun ensureUpToDate(
        surface: BackdropSurface,
        surfaceState: SurfaceState,
        dark: Boolean,
        density: Density,
        layoutDirection: LayoutDirection,
        graphicsContext: GraphicsContext,
    ): Boolean {
        if (surface.contentLayer == null) return false
        val stageW = surface.widthPx
        val stageH = surface.heightPx
        if (stageW <= 0 || stageH <= 0) return false
        val densityVal = density.density
        val regVer = surface.regions.regionVersion

        val needRebuild = BackdropDirtyTracker.shouldRebuildPyramid(
            last = snapshot,
            contentVersion = surface.contentVersion,
            stageW = stageW,
            stageH = stageH,
            dark = dark,
            density = densityVal,
            frozen = surfaceState.isFrozen,
            regionVersion = regVer,
        )
        if (!needRebuild && hasValidContent) {
            return true
        }

        val prevHadBands = activeBands.isNotEmpty()
        val prevBandRect0 = activeBands.getOrNull(0)?.rect
        val prevBandRect1 = activeBands.getOrNull(1)?.rect
        val prevBandCount = activeBands.size
        val prevSlotA = if (slotA.isReady) slotA.rect else null
        val prevSlotB = if (slotB.isReady) slotB.rect else null

        val targetRects = surface.regions.computeBands(stageW, stageH)
        if (targetRects.isEmpty()) {
            release()
            return false
        }
        // When frozen and regionVersion bumped only from sub-grid movement (quantized bands unchanged),
        // avoid rebuilding anything during the transition.
        if (surfaceState.isFrozen &&
            hasValidContent &&
            activeBands.size == targetRects.size &&
            activeBands.indices.all { activeBands[it].rect == targetRects[it] }
        ) {
            snapshot = snapshot.copy(regionVersion = regVer)
            return true
        }

        // Preserve slot affinity by matching identical band rects first so adding/removing a
        // secondary band (e.g. Sidebar TopEdge activating on scroll) never swaps or resizes the
        // existing band's cached GPU textures.
        val assigned = arrayOfNulls<PyramidBand>(targetRects.size)
        var usedA = false
        var usedB = false
        for (i in targetRects.indices) {
            val r = targetRects[i]
            if (!usedA && slotA.isReady && slotA.rect == r) {
                assigned[i] = slotA
                usedA = true
            } else if (!usedB && slotB.isReady && slotB.rect == r) {
                assigned[i] = slotB
                usedB = true
            }
        }
        for (i in targetRects.indices) {
            if (assigned[i] != null) continue
            if (!usedA) {
                assigned[i] = slotA
                usedA = true
            } else if (!usedB) {
                assigned[i] = slotB
                usedB = true
            }
        }
        if (!usedA && slotA.isReady) slotA.release()
        if (!usedB && slotB.isReady) slotB.release()

        activeBands.clear()
        var anyRebuilt = false
        var capturedArea = 0L
        for (i in targetRects.indices) {
            val band = assigned[i] ?: continue
            val rebuilt = band.ensureUpToDate(
                targetRect = targetRects[i],
                surface = surface,
                frozen = surfaceState.isFrozen,
                dark = dark,
                density = density,
                layoutDirection = layoutDirection,
                graphicsContext = graphicsContext,
            )
            if (rebuilt) anyRebuilt = true
            if (band.isReady) {
                activeBands.add(band)
                capturedArea += band.rect.areaPx
            }
        }

        val alignedStage = BackdropRegionPlanner.alignedStageSize(stageW, stageH)
        val stageArea = alignedStage.width.toLong() * alignedStage.height.toLong()
        val key = System.identityHashCode(this)
        if (activeBands.isEmpty()) {
            GlassPipelineMetrics.stageStats.remove(key)
            return false
        }
        surface.syncCommittedBands(targetRects)
        GlassPipelineMetrics.stageStats[key] = GlassPipelineMetrics.StagePyramidStats(
            bandCount = activeBands.size,
            capturedAreaPx = capturedArea,
            stageAreaPx = stageArea,
        )

        snapshot = BackdropDirtyTracker.PyramidSnapshot(
            version = surface.contentVersion,
            regionVersion = regVer,
            stageW = stageW,
            stageH = stageH,
            dark = dark,
            density = densityVal,
        )
        if (anyRebuilt) {
            GlassPipelineMetrics.pyramidRebuilds.incrementAndGet()
        }
        // Safety net for draw-phase region activations/merges (e.g. a second sibling mounts or
        // a ScrollAware SoftEdge activates mid-draw and shifts an existing band's origin):
        // schedule a single coalesced observer invalidation so every stationary sibling re-samples
        // against the new band coordinates.
        val layoutChanged = prevHadBands && (
            prevBandCount != activeBands.size ||
                prevBandRect0 != activeBands.getOrNull(0)?.rect ||
                prevBandRect1 != activeBands.getOrNull(1)?.rect ||
                prevSlotA != (if (slotA.isReady) slotA.rect else null) ||
                prevSlotB != (if (slotB.isReady) slotB.rect else null)
            )
        if (layoutChanged) {
            surface.scheduleObserversInvalidation()
        }
        return true
    }

    /** Returns the active [PyramidBand] covering the consumer's stage-local rect, or `null` if uncovered. */
    fun findBandFor(leftPx: Float, topPx: Float, rightPx: Float, bottomPx: Float): PyramidBand? {
        if (activeBands.isEmpty()) return null
        for (b in activeBands) {
            if (b.rect.containsRegion(leftPx, topPx, rightPx, bottomPx)) return b
        }
        var best: PyramidBand? = null
        var bestOverlap = 0f
        for (candidate in activeBands) {
            val ov = candidate.rect.overlapAreaPx(leftPx, topPx, rightPx, bottomPx)
            if (ov > bestOverlap) {
                best = candidate
                bestOverlap = ov
            }
        }
        return best
    }

    /**
     * Immediately drops bands that are no longer needed when a consumer deactivates (e.g. Sidebar's
     * TopEdge fading back to `alpha = 0f` at scrollY = 0), freeing GPU VRAM even when the remaining
     * controls on the stage are idle and do not redraw.
     */
    fun pruneUnusedBands(surface: BackdropSurface) {
        if (activeBands.isEmpty()) return
        val stageW = surface.widthPx
        val stageH = surface.heightPx
        if (stageW <= 0 || stageH <= 0) {
            release()
            return
        }
        val targetRects = surface.regions.computeBands(stageW, stageH)
        if (targetRects.isEmpty()) {
            release()
            return
        }
        if (targetRects.size >= activeBands.size) return
        val kept = ArrayList<PyramidBand>(targetRects.size)
        for (band in activeBands) {
            if (targetRects.contains(band.rect)) {
                kept.add(band)
            } else {
                band.release()
            }
        }
        activeBands.clear()
        activeBands.addAll(kept)
        val key = System.identityHashCode(this)
        if (activeBands.isEmpty()) {
            GlassPipelineMetrics.stageStats.remove(key)
        } else {
            val alignedStage = BackdropRegionPlanner.alignedStageSize(stageW, stageH)
            val stageArea = alignedStage.width.toLong() * alignedStage.height.toLong()
            var captured = 0L
            for (b in activeBands) captured += b.rect.areaPx
            GlassPipelineMetrics.stageStats[key] = GlassPipelineMetrics.StagePyramidStats(
                bandCount = activeBands.size,
                capturedAreaPx = captured,
                stageAreaPx = stageArea,
            )
        }
    }

    fun release() {
        slotA.release()
        slotB.release()
        activeBands.clear()
        snapshot = BackdropDirtyTracker.PyramidSnapshot()
        GlassPipelineMetrics.stageStats.remove(System.identityHashCode(this))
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

    init {
        surface.onRegionsCleared = { pyramid.release() }
        surface.onRegionDeactivated = { pyramid.pruneUnusedBands(surface) }
    }

    fun resetCacheState() {
        topEdge.clear()
        bottomEdge.clear()
        pyramid.release()
        surface.clearTransientState()
    }
}

internal val LocalGlassStageEnv = compositionLocalOf<GlassStageEnvironment?> { null }
internal val LocalActiveEdgeBand = compositionLocalOf<EdgeOverlayBand?> { null }
