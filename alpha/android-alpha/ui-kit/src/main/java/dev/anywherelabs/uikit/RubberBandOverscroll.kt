package dev.anywherelabs.uikit

import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.OverscrollEffect
import androidx.compose.foundation.OverscrollFactory
import androidx.compose.foundation.overscroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.node.DelegatableNode
import androidx.compose.ui.node.LayoutModifierNode
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Velocity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.sign

/**
 * Pure iOS-calibrated rubber-band overscroll math (all lengths in consistent units: px or dp/pt).
 *
 * Matches empirical iOS 27.2 scroll bounce measurements:
 * - Forward resistance: `B = 0.55 * d * H / (H + 0.55 * d)` (`H=640, d=270 → B≈120.7`).
 * - Exact inverse on mid-bounce re-grab: `d = H * B / (0.55 * max(1, H - B))` for C0 continuity.
 * - Analytical slope `dB/dd = 0.55 * (H / (H + 0.55 * |d|))²` for C1 velocity handoff on release.
 * - Overdamped bounce spring (`response = 0.278s, dampingRatio = 1.40`) settles `120.7 → 1pt` in
 *   `~526ms` without crossing into opposite-side overscroll.
 */
object RubberBandPhysics {
    const val DEFAULT_COEFF: Float = 0.55f

    /** Impulse peak-to-velocity ratio for [UIKitMotion.overscrollBounceSpring] (response=0.278, zeta=1.40). */
    internal const val IMPULSE_PEAK_PER_VELOCITY: Float = 0.01282f

    /** Soft upper bound on fling-induced overscroll peak as a fraction of viewport dimension (~179pt @ H=640). */
    internal const val MAX_FLING_PEAK_FRACTION: Float = 0.28f

    /** Forward rubber-band displacement `B` for effective boundary gesture distance `d` and viewport `H`. */
    fun offset(distance: Float, dimension: Float, coeff: Float = DEFAULT_COEFF): Float {
        if (!distance.isFinite() || !dimension.isFinite() || dimension <= 0f || distance == 0f || coeff <= 0f) {
            return 0f
        }
        val d = abs(distance)
        val b = (coeff * d * dimension) / (dimension + coeff * d)
        return if (distance >= 0f) b else -b
    }

    /** Exact inverse of [offset] used when re-grabbing mid-bounce so visual position never jumps. */
    fun inverseDistance(offset: Float, dimension: Float, coeff: Float = DEFAULT_COEFF): Float {
        if (!offset.isFinite() || !dimension.isFinite() || dimension <= 0f || offset == 0f || coeff <= 0f) {
            return 0f
        }
        val b = abs(offset).coerceAtMost(dimension - 1f)
        val denom = (dimension - b).coerceAtLeast(1f)
        val d = (dimension * b) / (coeff * denom)
        return if (offset >= 0f) d else -d
    }

    /** Instantaneous tangent `dB/dd` at effective gesture distance `d`, used for C1 velocity handoff. */
    fun slope(distance: Float, dimension: Float, coeff: Float = DEFAULT_COEFF): Float {
        if (!distance.isFinite() || !dimension.isFinite() || dimension <= 0f || coeff <= 0f) return 0f
        val ratio = dimension / (dimension + coeff * abs(distance))
        return coeff * ratio * ratio
    }

    /**
     * Converts unconsumed edge-impact fling velocity (`px/s`) into a bounded initial velocity for
     * [UIKitMotion.overscrollBounceSpring] so fast flings smoothly overshoot up to ~28% of viewport
     * height (~165–179pt @ H=640) and glide monotonically back to zero.
     */
    fun clampedFlingVelocity(velocityPxPerSec: Float, dimensionPx: Float): Float {
        if (!velocityPxPerSec.isFinite() || !dimensionPx.isFinite() || dimensionPx <= 0f) return 0f
        val absV = abs(velocityPxPerSec)
        if (absV < 40f) return 0f
        // Transfer 1.5x of residual edge velocity into the overdamped spring, soft-capped via rubber-band.
        val desiredPeak = absV * 1.5f * IMPULSE_PEAK_PER_VELOCITY
        val maxPeak = dimensionPx * MAX_FLING_PEAK_FRACTION
        val boundedPeak = (desiredPeak * maxPeak) / (maxPeak + desiredPeak)
        val boundedV = boundedPeak / IMPULSE_PEAK_PER_VELOCITY
        return if (velocityPxPerSec >= 0f) boundedV else -boundedV
    }

    /**
     * Pure single-axis pull-back step executed BEFORE dispatching scroll to the list:
     * when the list is already stretched (`dragDistance != 0`) and the user drags back in the
     * opposite direction, the rubber band unwinds first before inner content begins scrolling.
     * Returns `(consumedDelta, newDragDistance)`.
     */
    internal fun consumePullBack(dragDistance: Float, delta: Float): Pair<Float, Float> {
        if (dragDistance == 0f || delta == 0f || sign(dragDistance) == sign(delta)) {
            return 0f to dragDistance
        }
        return if (dragDistance > 0f) {
            // Pulled past top (`+`), dragging upward (`-`).
            val consumed = maxOf(delta, -dragDistance)
            val next = (dragDistance + consumed).let { if (abs(it) < 1e-3f) 0f else it }
            consumed to next
        } else {
            // Pulled past bottom (`-`), dragging downward (`+`).
            val consumed = minOf(delta, -dragDistance)
            val next = (dragDistance + consumed).let { if (abs(it) < 1e-3f) 0f else it }
            consumed to next
        }
    }
}

/**
 * Opt-in Compose Foundation [OverscrollFactory] implementing iOS-style rubber-band boundary
 * resistance via pure GPU `translationX`/`translationY` (zero relayouts, zero text stretch).
 *
 * Compatible with ancestor [androidx.compose.ui.input.nestedscroll.NestedScrollConnection] (such as
 * [ModalSheet] swipe-to-dismiss): only consumes boundary remainder left unconsumed after the list
 * and its ancestor nested-scroll consumers have had their turn.
 */
data class UIKitRubberBandOverscrollFactory(
    val coeff: Float = RubberBandPhysics.DEFAULT_COEFF,
) : OverscrollFactory {
    override fun createOverscrollEffect(): OverscrollEffect =
        UIKitRubberBandOverscrollEffect(coeff = coeff)
}

/** Remembers a reusable [UIKitRubberBandOverscrollFactory] (or `null` when disabled). */
@Composable
fun rememberUIKitRubberBandOverscrollFactory(
    enabled: Boolean = true,
    coeff: Float = RubberBandPhysics.DEFAULT_COEFF,
): OverscrollFactory? = remember(enabled, coeff) {
    if (enabled) UIKitRubberBandOverscrollFactory(coeff = coeff) else null
}

/**
 * Self-contained vertical iOS rubber-band overscroll modifier that intercepts boundary scroll
 * remainder BEFORE ancestor [NestedScrollConnection]s (such as [ModalSheet] swipe-to-dismiss) can
 * hijack the drag. Pair with `overscrollEffect = null` on the inner scrollable so GPU `translationY`
 * is applied exactly once.
 */
fun Modifier.isolatedRubberBandOverscroll(
    enabled: Boolean = true,
    coeff: Float = RubberBandPhysics.DEFAULT_COEFF,
): Modifier = composed {
    if (!enabled) return@composed this
    val effect = remember(coeff) { UIKitRubberBandOverscrollEffect(coeff = coeff) }
    val scope = rememberCoroutineScope()
    val connection = remember(effect, scope) {
        effect.asIsolatedVerticalNestedScroll(scope)
    }
    this
        .overscroll(effect)
        .nestedScroll(connection)
}

internal class UIKitRubberBandOverscrollEffect(
    private val coeff: Float = RubberBandPhysics.DEFAULT_COEFF,
) : OverscrollEffect {

    private var viewportWidthPx: Float = 1f
    private var viewportHeightPx: Float = 1f

    private var dragDistX: Float = 0f
    private var dragDistY: Float = 0f

    private var offsetX by mutableFloatStateOf(0f)
    private var offsetY by mutableFloatStateOf(0f)

    private var bounceJob: Job? = null

    private val bounceSpec = iosSpring<Float>(
        response = UIKitMotion.overscrollBounceSpring.response,
        dampingRatio = UIKitMotion.overscrollBounceSpring.dampingRatio,
        visibilityThreshold = 0.5f,
    )

    override val isInProgress: Boolean
        get() = abs(offsetX) > 0.5f || abs(offsetY) > 0.5f

    private val layoutNode = object : Modifier.Node(), LayoutModifierNode {
        override fun MeasureScope.measure(
            measurable: Measurable,
            constraints: Constraints,
        ): MeasureResult {
            val placeable = measurable.measure(constraints)
            viewportWidthPx = placeable.width.toFloat().coerceAtLeast(1f)
            viewportHeightPx = placeable.height.toFloat().coerceAtLeast(1f)
            return layout(placeable.width, placeable.height) {
                placeable.placeWithLayer(0, 0) {
                    val tx = offsetX
                    val ty = offsetY
                    if (tx != 0f || ty != 0f) {
                        translationX = tx
                        translationY = ty
                    }
                }
            }
        }

        override fun onDetach() {
            cancelBounce()
            dragDistX = 0f
            dragDistY = 0f
            offsetX = 0f
            offsetY = 0f
        }
    }

    override val node: DelegatableNode
        get() = layoutNode

    private fun cancelBounce() {
        bounceJob?.cancel()
        bounceJob = null
    }

    /** Re-grabbing mid-bounce reconstructs the exact inverse gesture distance for C0 continuity. */
    private fun syncDragDistanceFromLiveOffsetIfBouncing() {
        if (bounceJob != null) {
            cancelBounce()
            dragDistX = RubberBandPhysics.inverseDistance(offsetX, viewportWidthPx, coeff)
            dragDistY = RubberBandPhysics.inverseDistance(offsetY, viewportHeightPx, coeff)
        }
    }

    override fun applyToScroll(
        delta: Offset,
        source: NestedScrollSource,
        performScroll: (Offset) -> Offset,
    ): Offset {
        if (source == NestedScrollSource.UserInput) {
            syncDragDistanceFromLiveOffsetIfBouncing()
        }

        // 1. Unwind any existing rubber-band pull before letting the inner list scroll back.
        val (pullBackX, nextDragX) = if (source == NestedScrollSource.UserInput) {
            RubberBandPhysics.consumePullBack(dragDistX, delta.x)
        } else {
            0f to dragDistX
        }
        val (pullBackY, nextDragY) = if (source == NestedScrollSource.UserInput) {
            RubberBandPhysics.consumePullBack(dragDistY, delta.y)
        } else {
            0f to dragDistY
        }
        if (pullBackX != 0f) {
            dragDistX = nextDragX
            offsetX = RubberBandPhysics.offset(dragDistX, viewportWidthPx, coeff)
        }
        if (pullBackY != 0f) {
            dragDistY = nextDragY
            offsetY = RubberBandPhysics.offset(dragDistY, viewportHeightPx, coeff)
        }

        // 2. Dispatch remaining delta to scroll container + ancestor NestedScrollConnection (e.g. ModalSheet).
        val remainingForScroll = Offset(delta.x - pullBackX, delta.y - pullBackY)
        val consumedByScroll = performScroll(remainingForScroll)

        // 3. Consume strictly the unconsumed boundary remainder on active user drags.
        val leftoverX = remainingForScroll.x - consumedByScroll.x
        val leftoverY = remainingForScroll.y - consumedByScroll.y
        var overscrollConsumedX = 0f
        var overscrollConsumedY = 0f
        if (source == NestedScrollSource.UserInput) {
            if (abs(leftoverX) > 1e-3f) {
                dragDistX += leftoverX
                offsetX = RubberBandPhysics.offset(dragDistX, viewportWidthPx, coeff)
                overscrollConsumedX = leftoverX
            }
            if (abs(leftoverY) > 1e-3f) {
                dragDistY += leftoverY
                offsetY = RubberBandPhysics.offset(dragDistY, viewportHeightPx, coeff)
                overscrollConsumedY = leftoverY
            }
        }

        return Offset(
            x = pullBackX + consumedByScroll.x + overscrollConsumedX,
            y = pullBackY + consumedByScroll.y + overscrollConsumedY,
        )
    }

    override suspend fun applyToFling(
        velocity: Velocity,
        performFling: suspend (Velocity) -> Velocity,
    ) {
        cancelBounce()

        val stretchedX = abs(offsetX) > 0.5f
        val stretchedY = abs(offsetY) > 0.5f

        if (stretchedX || stretchedY) {
            // Released while already stretched past a boundary: hand off exact tangent velocity
            // to the overdamped bounce spring and absorb the fling so inner content doesn't jump.
            val vx = if (stretchedX) {
                val raw = velocity.x * RubberBandPhysics.slope(dragDistX, viewportWidthPx, coeff)
                // If user flicked strongly back toward rest, cap opposing velocity so the bounce never
                // crosses zero into opposite-side overscroll.
                if (sign(raw) != sign(offsetX)) raw.coerceIn(-abs(offsetX) * 4f, abs(offsetX) * 4f) else raw
            } else {
                0f
            }
            val vy = if (stretchedY) {
                val raw = velocity.y * RubberBandPhysics.slope(dragDistY, viewportHeightPx, coeff)
                if (sign(raw) != sign(offsetY)) raw.coerceIn(-abs(offsetY) * 4f, abs(offsetY) * 4f) else raw
            } else {
                0f
            }
            runBounce(initialVelocityX = vx, initialVelocityY = vy)
            return
        }

        // Normal fling inside the list: let list + ancestor NestedScroll consume first, then catch
        // any residual edge-impact velocity smoothly into the rubber band.
        val consumed = performFling(velocity)
        val leftover = velocity - consumed
        val impactVx = RubberBandPhysics.clampedFlingVelocity(leftover.x, viewportWidthPx)
        val impactVy = RubberBandPhysics.clampedFlingVelocity(leftover.y, viewportHeightPx)
        if (abs(impactVx) > 1f || abs(impactVy) > 1f) {
            runBounce(initialVelocityX = impactVx, initialVelocityY = impactVy)
        }
    }

    internal val isStretchedY: Boolean
        get() = abs(offsetY) > 0.5f

    internal fun setViewportHeightForTest(heightPx: Float) {
        viewportHeightPx = heightPx.coerceAtLeast(1f)
    }

    internal fun asIsolatedVerticalNestedScroll(scope: CoroutineScope): NestedScrollConnection =
        object : NestedScrollConnection {
            override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                if (source != NestedScrollSource.UserInput || abs(available.y) <= 1e-3f) {
                    return Offset.Zero
                }
                syncDragDistanceFromLiveOffsetIfBouncing()
                val (pullBackY, nextDragY) = RubberBandPhysics.consumePullBack(dragDistY, available.y)
                if (pullBackY == 0f) return Offset.Zero
                dragDistY = nextDragY
                offsetY = RubberBandPhysics.offset(dragDistY, viewportHeightPx, coeff)
                return Offset(0f, pullBackY)
            }

            override fun onPostScroll(
                consumed: Offset,
                available: Offset,
                source: NestedScrollSource,
            ): Offset {
                if (source != NestedScrollSource.UserInput || abs(available.y) <= 1e-3f) {
                    return Offset.Zero
                }
                syncDragDistanceFromLiveOffsetIfBouncing()
                dragDistY += available.y
                offsetY = RubberBandPhysics.offset(dragDistY, viewportHeightPx, coeff)
                return Offset(0f, available.y)
            }

            override suspend fun onPreFling(available: Velocity): Velocity {
                if (!isStretchedY) return Velocity.Zero
                cancelBounce()
                val raw = available.y * RubberBandPhysics.slope(dragDistY, viewportHeightPx, coeff)
                val vy = if (sign(raw) != sign(offsetY)) raw.coerceIn(-abs(offsetY) * 4f, abs(offsetY) * 4f) else raw
                scope.launch { runBounce(initialVelocityX = 0f, initialVelocityY = vy) }
                return Velocity(0f, available.y)
            }

            override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity {
                val impactVy = RubberBandPhysics.clampedFlingVelocity(available.y, viewportHeightPx)
                if (abs(impactVy) > 1f) {
                    cancelBounce()
                    scope.launch { runBounce(initialVelocityX = 0f, initialVelocityY = impactVy) }
                }
                return Velocity(0f, available.y)
            }
        }

    private suspend fun runBounce(initialVelocityX: Float, initialVelocityY: Float) {
        coroutineScope {
            val job = launch {
                val animateX = abs(offsetX) > 0.5f || abs(initialVelocityX) > 1f
                val animateY = abs(offsetY) > 0.5f || abs(initialVelocityY) > 1f
                val jobs = mutableListOf<Job>()
                if (animateX) {
                    jobs += launch {
                        val anim = Animatable(offsetX)
                        anim.animateTo(0f, bounceSpec, initialVelocity = initialVelocityX) {
                            offsetX = value
                        }
                        offsetX = 0f
                        dragDistX = 0f
                    }
                }
                if (animateY) {
                    jobs += launch {
                        val anim = Animatable(offsetY)
                        anim.animateTo(0f, bounceSpec, initialVelocity = initialVelocityY) {
                            offsetY = value
                        }
                        offsetY = 0f
                        dragDistY = 0f
                    }
                }
                jobs.forEach { it.join() }
            }
            bounceJob = job
            try {
                job.join()
            } catch (e: CancellationException) {
                job.cancel()
                throw e
            } finally {
                if (bounceJob === job) {
                    bounceJob = null
                }
            }
        }
    }
}
