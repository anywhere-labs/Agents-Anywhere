package dev.anywherelabs.uikit

import android.os.SystemClock
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.requiredWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.systemGestureExclusion
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToInt

/** Surface palette for [Sidebar]: iOS `#202020`/`#F3F3F5` grey on tablets (expanded split layout), pure monochrome `#000000`/`#FFFFFF` on phone slide-over drawer. */
data class SidebarSurface(
    val background: Color,
    val selectionFill: Color,
    val isElevatedGrey: Boolean,
)

val LocalSidebarSurface = staticCompositionLocalOf<SidebarSurface?> { null }

/**
 * Pure fling/settle decision for the phone slide-over drawer (unit-tested in `:ui-kit:testDebugUnitTest`):
 * - Any brisk swipe exceeding [flingThresholdPxPerSec] commits immediately in the swipe direction
 *   even if the finger only travelled a short distance (never bounces back on fast flicks).
 * - Slow drags project momentum smoothly with gentle directional forgiveness (`38%` to open, `62%` to stay open).
 */
/**
 * Combines Compose `VelocityTracker`'s quadratic estimate with direct recent-window and short-flick
 * linear velocities so fast swipes (< 120ms, 2–4 samples, or duplicate zero-delta lift-off samples)
 * NEVER have their velocity zeroed out or sign-flipped into a bounce-back.
 */
internal fun computeEffectiveDrawerVelocity(
    trackerVelPxPerSec: Float,
    recentDxPx: Float,
    recentDtMs: Long,
    totalDxPx: Float,
    totalDtMs: Long,
): Float {
    val safeTracker = if (trackerVelPxPerSec.isFinite()) trackerVelPxPerSec else 0f
    val recentVel = if (recentDtMs > 0L) (recentDxPx / recentDtMs) * 1000f else 0f
    val totalVel = if (totalDtMs in 1L..220L) (totalDxPx / totalDtMs) * 1000f else 0f
    val linearVel = when {
        abs(recentVel) >= abs(totalVel) -> recentVel
        else -> totalVel
    }
    if (abs(linearVel) < 1f) return safeTracker
    // Respect intentional last-moment reversals when the user slows down and pulls back opposite `totalDx`
    val recentMatchesTotal = (recentDxPx == 0f) || (recentDxPx * totalDxPx > 0f)
    if (!recentMatchesTotal && abs(recentVel) > 60f) {
        return if (safeTracker * recentVel > 0f && abs(safeTracker) > abs(recentVel)) safeTracker else recentVel
    }
    // Same-direction monotonic flick: prevent LsQ2 under-reporting or sign-flip on sparse fast samples
    if (safeTracker * linearVel <= 0f || abs(safeTracker) < abs(linearVel) * 0.75f) {
        return linearVel
    }
    return safeTracker
}

internal fun resolveDrawerTarget(
    progress: Float,
    velocityPxPerSec: Float,
    revealPx: Float,
    flingThresholdPxPerSec: Float,
    wasOpen: Boolean,
    cancelled: Boolean,
): Boolean {
    val p = progress.coerceIn(0f, 1f)
    if (cancelled) return p >= 0.5f
    if (velocityPxPerSec >= flingThresholdPxPerSec) return true
    if (velocityPxPerSec <= -flingThresholdPxPerSec) return false
    val projected = p + (velocityPxPerSec * 0.22f) / revealPx.coerceAtLeast(1f)
    val threshold = if (wasOpen) 0.62f else 0.38f
    return projected >= threshold
}

internal const val DEFAULT_SIDEBAR_EXIT_ARM_MS: Long = 2_000L

internal enum class SidebarBackAction {
    OPEN_SIDEBAR,
    CLOSE_SIDEBAR_AND_ARM_EXIT,
    PASS_THROUGH,
}

internal data class SidebarBackDecision(
    val action: SidebarBackAction,
    val nextExitArmedUntilMs: Long,
    val showExitHint: Boolean,
)

internal data class SidebarSurfacePhases(
    val sidebarPhase: SurfacePhase,
    val contentPhase: SurfacePhase,
)

/**
 * Pure JVM-testable lifecycle transition rules for [AdaptiveSplitShell]'s sidebar and content
 * [SurfaceState]s across compact slide-over drawer and expanded split-pane layouts.
 */
internal object SidebarSurfacePhasePolicy {
    fun resolveCompactDrawerPhases(
        open: Boolean,
        dragging: Boolean,
        progress: Float,
    ): SidebarSurfacePhases {
        val visible = open || dragging || progress > 0.001f
        val sliding = dragging || (progress > 0.001f && progress < 0.999f)
        val sidebarPhase = when {
            !visible -> SurfacePhase.Hidden
            sliding || progress <= 0.98f -> SurfacePhase.Transitioning
            else -> SurfacePhase.Active
        }
        val contentPhase = if (sliding) SurfacePhase.Transitioning else SurfacePhase.Active
        return SidebarSurfacePhases(sidebarPhase = sidebarPhase, contentPhase = contentPhase)
    }

    fun resolveSplitPhases(
        open: Boolean,
        progress: Float,
    ): SidebarSurfacePhases {
        val visible = open || progress > 0.002f
        val sliding = progress > 0.002f && progress < 0.998f
        val sidebarPhase = when {
            !visible -> SurfacePhase.Hidden
            sliding || progress <= 0.998f -> SurfacePhase.Transitioning
            else -> SurfacePhase.Active
        }
        val contentPhase = if (sliding) SurfacePhase.Transitioning else SurfacePhase.Active
        return SidebarSurfacePhases(sidebarPhase = sidebarPhase, contentPhase = contentPhase)
    }
}

internal fun isSidebarExitArmed(nowMs: Long, exitArmedUntilMs: Long): Boolean =
    exitArmedUntilMs > 0L && nowMs < exitArmedUntilMs

/**
 * Pure Back-press policy for [AdaptiveSplitShell] (unit-tested in `:ui-kit:testDebugUnitTest`):
 * - When [openSidebarOnBack] is enabled:
 *   1. Sidebar closed & exit NOT armed -> open sidebar first.
 *   2. Sidebar open -> close sidebar, arm exit for [exitArmWindowMs], and prompt "press back again to exit".
 *   3. Sidebar closed & exit armed -> pass through to system Back so the app exits cleanly.
 * - When [openSidebarOnBack] is disabled (default for standalone ui-kit callers): closes an open
 *   sidebar on Back and otherwise passes through.
 */
internal fun shouldInterceptSidebarBack(
    sidebarOpen: Boolean,
    openSidebarOnBack: Boolean,
    backAllowed: Boolean,
    nowMs: Long,
    exitArmedUntilMs: Long,
): Boolean {
    if (sidebarOpen) return true
    if (!backAllowed || !openSidebarOnBack) return false
    return !isSidebarExitArmed(nowMs, exitArmedUntilMs)
}

internal fun resolveSidebarBackPress(
    sidebarOpen: Boolean,
    openSidebarOnBack: Boolean,
    nowMs: Long,
    exitArmedUntilMs: Long,
    exitArmWindowMs: Long = DEFAULT_SIDEBAR_EXIT_ARM_MS,
): SidebarBackDecision {
    if (!openSidebarOnBack) {
        return if (sidebarOpen) {
            SidebarBackDecision(SidebarBackAction.CLOSE_SIDEBAR_AND_ARM_EXIT, 0L, showExitHint = false)
        } else {
            SidebarBackDecision(SidebarBackAction.PASS_THROUGH, 0L, showExitHint = false)
        }
    }
    if (sidebarOpen) {
        val nextDeadline = nowMs + exitArmWindowMs.coerceAtLeast(1L)
        return SidebarBackDecision(
            action = SidebarBackAction.CLOSE_SIDEBAR_AND_ARM_EXIT,
            nextExitArmedUntilMs = nextDeadline,
            showExitHint = true,
        )
    }
    if (isSidebarExitArmed(nowMs, exitArmedUntilMs)) {
        return SidebarBackDecision(SidebarBackAction.PASS_THROUGH, 0L, showExitHint = false)
    }
    return SidebarBackDecision(SidebarBackAction.OPEN_SIDEBAR, 0L, showExitHint = false)
}

internal object SidebarDrawerGesturePolicy {
    /**
     * Left-edge activation zone for the compact phone slide-over drawer (`48dp`):
     * - Covers the `44dp` Android system-back exclusion thumb band and still leaves a comfortable
     *   `24dp` landing strip inside Android's `~24dp` system-back bezel at any screen height.
     * - Tightened from `72dp` to cut invasion into wide Markdown table Column 1 nearly in half
     *   (from `52dp` to `28dp`) while `chrome.gesture_lock` protects the remaining edge strip
     *   whenever a table or code block is scrolled right (`scrollLeft > 1`).
     */
    val compactEdgeWidth: Dp = 48.dp

    fun canStartEdgeOpen(
        gestureEnabled: Boolean,
        downX: Float,
        edgeWidthPx: Float,
    ): Boolean = gestureEnabled && downX <= edgeWidthPx

    fun shouldClaimEdgeOpenDrag(
        totalDx: Float,
        totalDy: Float,
        touchSlop: Float,
        horizontalScrollLocked: Boolean,
    ): Boolean {
        if (horizontalScrollLocked) return false
        return totalDx > touchSlop && abs(totalDx) > abs(totalDy) * 1.1f
    }
}

private enum class DrawerGestureMode {
    NONE,
    OPEN_EDGE,
    CLOSE_CARD,
    CLOSE_SIDEBAR,
}

/**
 * Capability-driven adaptive shell mirroring iOS `ShellViewController`:
 * - **Expanded / unfolded foldable** (`maxWidth >= 840.dp` or vertical `FoldingFeature` >= 600dp):
 *   collapsible 2-column split layout (`Sidebar` 312dp in iOS `#202020`/`#F3F3F5` grey, ZERO vertical
 *   divider line against `#000000`/`#FFFFFF` primary content), animated with zero per-frame recompositions.
 * - **Compact** (phones / folded outer screen): pure `#000000`/`#FFFFFF` sidebar underneath;
 *   opening slides the page card right via pure GPU `graphicsLayer { translationX }` (zero per-frame
 *   recompositions, zero per-frame layout passes, hardware RRect clip, and zero-allocation gradient edge shadow).
 *   - Unified stationary root-coordinate gesture tracker prevents moving-node velocity corruption so
 *     fast flicks ALWAYS commit smoothly without bouncing back.
 *   - Pauses sidebar spinners and offscreen `sidebarBackdrop` completely when closed.
 */
@Composable
fun AdaptiveSplitShell(
    open: Boolean,
    splitSidebarOpen: Boolean = true,
    gestureEnabled: Boolean = true,
    gestureAllowed: (() -> Boolean)? = null,
    isHorizontalScrollLocked: (downX: Float, downY: Float) -> Boolean = { _, _ -> false },
    isUnfoldedPosture: Boolean = false,
    openSidebarOnBack: Boolean = false,
    backAllowed: Boolean = true,
    backResetKey: Any? = null,
    onExitBackHint: (() -> Unit)? = null,
    onOpenChange: (Boolean) -> Unit,
    onSplitSidebarOpenChange: (Boolean) -> Unit = {},
    sidebar: @Composable () -> Unit,
    content: @Composable (isSplitLayout: Boolean) -> Unit,
) {
    val c = UIKit.colors
    val dark = LocalDark.current
    val currentIsHorizontalScrollLocked by rememberUpdatedState(isHorizontalScrollLocked)
    val currentGestureAllowed by rememberUpdatedState(gestureAllowed)
    val currentOnExitBackHint by rememberUpdatedState(onExitBackHint)
    val parentSurface = LocalSurfaceState.current
    var exitArmedUntilMs by remember { mutableLongStateOf(0L) }
    var exitArmed by remember { mutableStateOf(false) }

    // Monotonic re-arm loop so the exit confirmation window never expires early or stays stuck armed.
    LaunchedEffect(exitArmedUntilMs) {
        val deadline = exitArmedUntilMs
        if (deadline <= 0L) {
            exitArmed = false
            return@LaunchedEffect
        }
        exitArmed = true
        while (true) {
            val remaining = deadline - SystemClock.elapsedRealtime()
            if (remaining <= 0L) break
            delay(remaining)
        }
        if (exitArmedUntilMs == deadline) {
            exitArmedUntilMs = 0L
            exitArmed = false
        }
    }

    // Disarm exit confirmation whenever destination changes, overlays appear, or back handling disables.
    LaunchedEffect(backResetKey, openSidebarOnBack, backAllowed) {
        if (exitArmedUntilMs != 0L) {
            exitArmedUntilMs = 0L
            exitArmed = false
        }
    }
    LaunchedEffect(parentSurface) {
        snapshotFlow { parentSurface.isOccludedOrHidden }.collect { occluded ->
            if (occluded && exitArmedUntilMs != 0L) {
                exitArmedUntilMs = 0L
                exitArmed = false
            }
        }
    }

    BoxWithConstraints(Modifier.fillMaxSize()) {
        val isExpandedLayout = maxWidth >= 840.dp || (isUnfoldedPosture && maxWidth >= 600.dp)
        val density = LocalDensity.current
        val spring = remember {
            iosSpring<Float>(UIKitMotion.drawerSpring.response, UIKitMotion.drawerSpring.dampingRatio, 0.0005f)
        }

        val activeSidebarOpen = if (isExpandedLayout) splitSidebarOpen else open
        LaunchedEffect(activeSidebarOpen) {
            if (activeSidebarOpen && exitArmedUntilMs != 0L) {
                exitArmedUntilMs = 0L
                exitArmed = false
            }
        }

        val interceptBack = shouldInterceptSidebarBack(
            sidebarOpen = activeSidebarOpen,
            openSidebarOnBack = openSidebarOnBack,
            backAllowed = backAllowed,
            nowMs = if (exitArmed) 0L else 1L,
            exitArmedUntilMs = if (exitArmed) 1L else 0L,
        )
        // Registered BEFORE `sidebar()` and `content(...)` so inner BackHandlers (WebView history,
        // sidebar Pane-2 drill-down, sheets, dialogs, menus) always take higher LIFO priority.
        BackHandler(enabled = interceptBack) {
            val now = SystemClock.elapsedRealtime()
            val decision = resolveSidebarBackPress(
                sidebarOpen = activeSidebarOpen,
                openSidebarOnBack = openSidebarOnBack,
                nowMs = now,
                exitArmedUntilMs = exitArmedUntilMs,
            )
            when (decision.action) {
                SidebarBackAction.OPEN_SIDEBAR -> {
                    exitArmedUntilMs = 0L
                    exitArmed = false
                    if (isExpandedLayout) onSplitSidebarOpenChange(true) else onOpenChange(true)
                }
                SidebarBackAction.CLOSE_SIDEBAR_AND_ARM_EXIT -> {
                    exitArmedUntilMs = decision.nextExitArmedUntilMs
                    exitArmed = decision.nextExitArmedUntilMs > 0L
                    if (isExpandedLayout) onSplitSidebarOpenChange(false) else onOpenChange(false)
                    if (decision.showExitHint) {
                        currentOnExitBackHint?.invoke()
                    }
                }
                SidebarBackAction.PASS_THROUGH -> {
                    exitArmedUntilMs = 0L
                    exitArmed = false
                }
            }
        }

        if (isExpandedLayout) {
            val tabletSurface = remember(c.sidebarBackground, c.sidebarSelectionFill) {
                SidebarSurface(
                    background = c.sidebarBackground,
                    selectionFill = c.sidebarSelectionFill,
                    isElevatedGrey = true,
                )
            }
            val splitProgress = remember { Animatable(if (splitSidebarOpen) 1f else 0f) }
            val splitSidebarSurface = remember(parentSurface) {
                MutableSurfaceState(
                    initialOwnPhase = if (splitSidebarOpen) SurfacePhase.Active else SurfacePhase.Hidden,
                    parent = parentSurface,
                )
            }
            val splitContentSurface = remember(parentSurface) { MutableSurfaceState(parent = parentSurface) }
            LaunchedEffect(splitSidebarOpen) {
                val target = if (splitSidebarOpen) 1f else 0f
                if (abs(splitProgress.value - target) <= 0.001f) return@LaunchedEffect
                if (splitProgress.value <= 0.001f || splitProgress.value >= 0.999f) {
                    // Let sidebar mount / destination switch commit its first frame before launching spring.
                    withFrameNanos { }
                    withFrameNanos { }
                }
                splitProgress.animateTo(target, spring)
            }
            val sidebarWidth = 312.dp
            val sidebarWidthPx = with(density) { sidebarWidth.toPx() }
            val currentSplitSidebarOpen by rememberUpdatedState(splitSidebarOpen)
            val showSplitSidebar by remember {
                derivedStateOf { currentSplitSidebarOpen || splitProgress.value > 0.002f }
            }
            LaunchedEffect(splitSidebarSurface, splitContentSurface) {
                snapshotFlow { Pair(currentSplitSidebarOpen, splitProgress.value) }.collect { (isOpen, p) ->
                    val phases = SidebarSurfacePhasePolicy.resolveSplitPhases(
                        open = isOpen,
                        progress = p,
                    )
                    splitSidebarSurface.ownPhase = phases.sidebarPhase
                    splitContentSurface.ownPhase = phases.contentPhase
                }
            }

            val currentSplitEdgeGestureEnabled by rememberUpdatedState(
                gestureEnabled && !splitSidebarOpen && !showSplitSidebar,
            )
            val currentOnSplitSidebarOpenChange by rememberUpdatedState(onSplitSidebarOpenChange)
            val tabletEdgeWidthPx = with(density) { UIKitMetrics.sidebarEdgeActivationWidth.toPx() }
            val tabletSlop = LocalViewConfiguration.current.touchSlop

            Box(
                Modifier
                    .fillMaxSize()
                    .pointerInput(tabletEdgeWidthPx, tabletSlop) {
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                            val allowSplit = currentSplitEdgeGestureEnabled && (currentGestureAllowed?.invoke() ?: true)
                            if (!SidebarDrawerGesturePolicy.canStartEdgeOpen(
                                    gestureEnabled = allowSplit,
                                    downX = down.position.x,
                                    edgeWidthPx = tabletEdgeWidthPx,
                                )
                            ) {
                                return@awaitEachGesture
                            }
                            val openSlop = tabletSlop * 1.5f
                            while (true) {
                                val event = awaitPointerEvent(PointerEventPass.Initial)
                                val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                val released = !change.pressed
                                if (change.isConsumed) return@awaitEachGesture
                                val totalDx = change.position.x - down.position.x
                                val totalDy = change.position.y - down.position.y
                                if (abs(totalDx) > openSlop && abs(totalDx) > abs(totalDy) * 1.1f) {
                                    if (SidebarDrawerGesturePolicy.shouldClaimEdgeOpenDrag(
                                            totalDx = totalDx,
                                            totalDy = totalDy,
                                            touchSlop = openSlop,
                                            horizontalScrollLocked = currentIsHorizontalScrollLocked(down.position.x, down.position.y),
                                        )
                                    ) {
                                        change.consume()
                                        currentOnSplitSidebarOpenChange(true)
                                    }
                                    return@awaitEachGesture
                                } else if (!released && (abs(totalDy) > tabletSlop || (totalDx < -tabletSlop && abs(totalDx) > abs(totalDy) * 1.1f))) {
                                    return@awaitEachGesture
                                }
                                if (released) break
                            }
                        }
                    },
            ) {
                Row(Modifier.fillMaxSize()) {
                    if (showSplitSidebar) {
                        CompositionLocalProvider(
                            LocalSidebarSurface provides tabletSurface,
                            LocalSurfaceState provides splitSidebarSurface,
                        ) {
                            // Measure width dynamically in the layout phase so `splitProgress` NEVER
                            // recomposes `SidebarDrawer`, `sidebar()`, or `content(true)` per frame.
                            Box(
                                Modifier
                                    .fillMaxHeight()
                                    .layout { measurable, constraints ->
                                        val w = (sidebarWidthPx * splitProgress.value.coerceIn(0f, 1f))
                                            .roundToInt()
                                            .coerceIn(0, constraints.maxWidth)
                                        val placeable = measurable.measure(
                                            constraints.copy(minWidth = w, maxWidth = w),
                                        )
                                        layout(w, placeable.height) {
                                            placeable.place(0, 0)
                                        }
                                    }
                                    .clipToBounds()
                                    .background(c.sidebarBackground),
                            ) {
                                Box(
                                    Modifier
                                        .requiredWidth(sidebarWidth)
                                        .fillMaxHeight()
                                        .graphicsLayer {
                                            translationX = -sidebarWidthPx * (1f - splitProgress.value.coerceIn(0f, 1f))
                                        },
                                ) {
                                    sidebar()
                                }
                            }
                        }
                    }
                    Box(Modifier.weight(1f).fillMaxHeight()) {
                        CompositionLocalProvider(LocalSurfaceState provides splitContentSurface) {
                            content(true)
                        }
                    }
                }
                // Pure pass-through system-back exclusion band (no `.pointerInput`) so touches in
                // the 44dp left edge still reach MainWV and trigger `chrome.gesture_lock` on wide
                // tables before the parent `PointerEventPass.Initial` detector evaluates right-swipes.
                if (gestureEnabled && !splitSidebarOpen && !showSplitSidebar) {
                    Box(
                        Modifier
                            .align(Alignment.CenterStart)
                            .offset(y = 60.dp)
                            .width(UIKitMetrics.sidebarEdgeActivationWidth)
                            .height(200.dp)
                            .systemGestureExclusion(),
                    )
                }
            }
            return@BoxWithConstraints
        }

        // ── Compact Phone / Folded Slide-Over Drawer (120Hz zero-recomposition GPU slide) ──
        val progress = remember { Animatable(if (open) 1f else 0f) }
        var dragging by remember { mutableStateOf(false) }
        var animJob by remember { mutableStateOf<Job?>(null) }
        var gestureSettlingTarget by remember { mutableStateOf<Boolean?>(null) }
        val sidebarSurfaceState = remember(parentSurface) {
            MutableSurfaceState(
                initialOwnPhase = if (open) SurfacePhase.Active else SurfacePhase.Hidden,
                parent = parentSurface,
            )
        }
        val contentSurfaceState = remember(parentSurface) { MutableSurfaceState(parent = parentSurface) }
        val scope = rememberCoroutineScope()
        val haptics = LocalHapticFeedback.current
        val currentOpen by rememberUpdatedState(open)
        val currentGestureEnabled by rememberUpdatedState(gestureEnabled)
        val currentOnOpenChange by rememberUpdatedState(onOpenChange)

        val revealDp = minOf(maxWidth * UIKitMetrics.sidebarRevealFraction, 340.dp)
        val revealPx = with(density) { revealDp.toPx() }
        val edgeWidthPx = with(density) { SidebarDrawerGesturePolicy.compactEdgeWidth.toPx() }
        val flingThresholdPxPerSec = with(density) { 360.dp.toPx() }
        val shadowWidthDp = 34.dp
        val shadowWidthPx = with(density) { shadowWidthDp.toPx() }
        val slop = LocalViewConfiguration.current.touchSlop
        val screenCornerRadii = rememberDisplayCornerRadii()
        val screenCorners = remember(screenCornerRadii) { screenCornerRadii.toShape() }
        val shadowMaxCornerDp = maxOf(screenCornerRadii.topStart, screenCornerRadii.bottomStart)

        // Discrete visibility state — ZERO per-frame recompositions during drag or spring settle!
        // Always read `currentOpen` (from `rememberUpdatedState`) rather than the initial `open` param
        // so closing a drawer that started open deterministically transitions to `SurfacePhase.Hidden`.
        val drawerVisible by remember {
            derivedStateOf { currentOpen || dragging || progress.value > 0.001f }
        }
        LaunchedEffect(sidebarSurfaceState, contentSurfaceState) {
            snapshotFlow { Triple(currentOpen, dragging, progress.value) }.collect { (isOpen, isDragging, p) ->
                val phases = SidebarSurfacePhasePolicy.resolveCompactDrawerPhases(
                    open = isOpen,
                    dragging = isDragging,
                    progress = p,
                )
                sidebarSurfaceState.ownPhase = phases.sidebarPhase
                contentSurfaceState.ownPhase = phases.contentPhase
            }
        }

        // Programmatic open/close (hamburger button, Back key, selecting a chat):
        // never interrupts an in-flight gesture settle spring that is already heading to `open`.
        LaunchedEffect(open) {
            if (dragging) return@LaunchedEffect
            if (gestureSettlingTarget == open) return@LaunchedEffect
            gestureSettlingTarget = null
            animJob?.cancel()
            val target = if (open) 1f else 0f
            val needsSlide = abs(progress.value - target) > 0.001f
            val startingFromRest = progress.value <= 0.001f || progress.value >= 0.999f
            if (needsSlide) {
                sidebarSurfaceState.ownPhase = SurfacePhase.Transitioning
                contentSurfaceState.ownPhase = SurfacePhase.Transitioning
            }
            animJob = scope.launch {
                if (needsSlide && startingFromRest) {
                    // Let freshly revealed sidebar / destination page switch finish its first layout &
                    // RenderNode upload before starting the drawer spring clock.
                    withFrameNanos { }
                    withFrameNanos { }
                }
                progress.animateTo(target, spring)
            }
        }
        val phoneSurface = remember(c.background, dark) {
            SidebarSurface(
                background = c.background,
                selectionFill = if (dark) Color(0xFF191919) else Color(0xFFE6E6E6),
                isElevatedGrey = false,
            )
        }

        fun settle(targetOpen: Boolean, fromProgress: Float, velocityX: Float) {
            val target = if (targetOpen) 1f else 0f
            val remaining = target - fromProgress
            val initialVel = if (abs(remaining) > 0.001f) {
                (velocityX / revealPx.coerceAtLeast(1f)).coerceIn(-18f, 18f)
            } else {
                0f
            }
            if (targetOpen != currentOpen) {
                haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
            }
            gestureSettlingTarget = targetOpen
            currentOnOpenChange(targetOpen)
            sidebarSurfaceState.ownPhase = SurfacePhase.Transitioning
            contentSurfaceState.ownPhase = SurfacePhase.Transitioning
            animJob?.cancel()
            animJob = scope.launch {
                try {
                    progress.animateTo(target, spring, initialVel)
                } finally {
                    dragging = false
                    if (gestureSettlingTarget == targetOpen) {
                        gestureSettlingTarget = null
                    }
                }
            }
        }

        // Single stationary root gesture detector: coordinates NEVER shift with translationX/scaleX,
        // eliminating local-coord velocity cancellation and fast-flick bounce-back completely.
        val rootGestureModifier = Modifier.pointerInput(revealPx, edgeWidthPx, flingThresholdPxPerSec) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                val startP = progress.value.coerceIn(0f, 1f)
                val isOpenNow = currentOpen
                val allowGesture = currentGestureEnabled && (currentGestureAllowed?.invoke() ?: true)
                val splitX = revealPx * startP

                val mode = when {
                    !isOpenNow && startP < 0.5f -> {
                        if (SidebarDrawerGesturePolicy.canStartEdgeOpen(allowGesture, down.position.x, edgeWidthPx)) {
                            DrawerGestureMode.OPEN_EDGE
                        } else {
                            DrawerGestureMode.NONE
                        }
                    }
                    down.position.x >= splitX -> DrawerGestureMode.CLOSE_CARD
                    else -> DrawerGestureMode.CLOSE_SIDEBAR
                }
                if (mode == DrawerGestureMode.NONE) return@awaitEachGesture

                // Touch landed on the dimmed shifted card: block underlying WebView / button taps immediately.
                if (mode == DrawerGestureMode.CLOSE_CARD) {
                    down.consume()
                }

                val tracker = VelocityTracker()
                tracker.addPosition(down.uptimeMillis, down.position)
                var lastSampleX = down.position.x
                var lastSampleY = down.position.y
                var lastSampleMs = down.uptimeMillis
                // Small ring of recent non-duplicate X samples for robust fast-flick linear velocity
                val sampleX = FloatArray(16)
                val sampleMs = LongArray(16)
                sampleX[0] = down.position.x
                sampleMs[0] = down.uptimeMillis
                var sampleCount = 1

                fun recordSample(timeMs: Long, x: Float, y: Float, isUp: Boolean) {
                    val moved = abs(x - lastSampleX) > 0.5f || abs(y - lastSampleY) > 0.5f
                    if (isUp && !moved) return // Never poison VelocityTracker with duplicate zero-delta UP sample!
                    if (timeMs <= lastSampleMs && !moved) return
                    tracker.addPosition(timeMs, androidx.compose.ui.geometry.Offset(x, y))
                    lastSampleX = x
                    lastSampleY = y
                    lastSampleMs = timeMs
                    val slot = sampleCount % sampleX.size
                    sampleX[slot] = x
                    sampleMs[slot] = timeMs
                    sampleCount++
                }

                var horizontal = false
                var startDragX = down.position.x
                var trackedP = startP
                var lastX = down.position.x
                var lastMs = down.uptimeMillis

                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    val released = !change.pressed
                    @Suppress("OPT_IN_USAGE")
                    for (hist in change.historical) {
                        recordSample(hist.uptimeMillis, hist.position.x, hist.position.y, isUp = false)
                    }
                    recordSample(change.uptimeMillis, change.position.x, change.position.y, isUp = released)
                    lastX = change.position.x
                    lastMs = change.uptimeMillis

                    val totalDx = change.position.x - down.position.x
                    val totalDy = change.position.y - down.position.y

                    // Evaluate horizontal intent & drag progress BEFORE breaking on release so even a
                    // super-fast 50–80ms flick coalesced into DOWN->UP opens/closes reliably!
                    if (!horizontal) {
                        if (change.isConsumed && mode != DrawerGestureMode.CLOSE_CARD) {
                            return@awaitEachGesture
                        }
                        if (abs(totalDx) > slop && abs(totalDx) > abs(totalDy) * 1.1f) {
                            val validDirection = when (mode) {
                                DrawerGestureMode.OPEN_EDGE -> SidebarDrawerGesturePolicy.shouldClaimEdgeOpenDrag(
                                    totalDx = totalDx,
                                    totalDy = totalDy,
                                    touchSlop = slop,
                                    horizontalScrollLocked = currentIsHorizontalScrollLocked(down.position.x, down.position.y),
                                )
                                DrawerGestureMode.CLOSE_SIDEBAR -> totalDx < 0f
                                DrawerGestureMode.CLOSE_CARD -> true
                                DrawerGestureMode.NONE -> false
                            }
                            if (!validDirection) {
                                if (mode == DrawerGestureMode.CLOSE_CARD) {
                                    change.consume()
                                    if (released) break
                                    continue
                                }
                                return@awaitEachGesture
                            }
                            horizontal = true
                            dragging = true
                            sidebarSurfaceState.ownPhase = SurfacePhase.Transitioning
                            contentSurfaceState.ownPhase = SurfacePhase.Transitioning
                            gestureSettlingTarget = null
                            animJob?.cancel()
                            animJob = null
                            // Anchor at slop edge instead of `change.position.x` so fast-flick initial travel isn't lost!
                            startDragX = down.position.x + (if (totalDx > 0f) slop else -slop)
                            trackedP = startP
                        } else if (!released && abs(totalDy) > slop) {
                            if (mode == DrawerGestureMode.CLOSE_CARD) {
                                change.consume()
                                continue
                            }
                            return@awaitEachGesture
                        } else if (mode == DrawerGestureMode.CLOSE_CARD) {
                            change.consume()
                        }
                    }

                    if (horizontal) {
                        change.consume()
                        trackedP = (startP + (change.position.x - startDragX) / revealPx).coerceIn(0f, 1f)
                        if (!released) {
                            // Synchronous snap on the calling frame avoids coroutine lag & dropped deltas.
                            scope.launch(start = CoroutineStart.UNDISPATCHED) {
                                progress.snapTo(trackedP)
                            }
                        }
                    }

                    if (released) break
                }

                if (horizontal) {
                    val newestIdx = (sampleCount - 1) % sampleX.size
                    val newestX = sampleX[newestIdx]
                    val newestMs = sampleMs[newestIdx]
                    val windowCount = minOf(sampleCount, sampleX.size)
                    var anchorIdx = (sampleCount - windowCount) % sampleX.size
                    for (k in 1 until windowCount) {
                        val idx = (sampleCount - 1 - k) % sampleX.size
                        anchorIdx = idx
                        if (newestMs - sampleMs[idx] >= 80L) break
                    }
                    val recentDx = newestX - sampleX[anchorIdx]
                    val recentDt = (newestMs - sampleMs[anchorIdx]).coerceAtLeast(1L)
                    val totalDx = lastX - down.position.x
                    val totalDt = (lastMs - down.uptimeMillis).coerceAtLeast(1L)
                    val velocityX = computeEffectiveDrawerVelocity(
                        trackerVelPxPerSec = tracker.calculateVelocity().x,
                        recentDxPx = recentDx,
                        recentDtMs = recentDt,
                        totalDxPx = totalDx,
                        totalDtMs = totalDt,
                    )
                    val targetOpen = resolveDrawerTarget(
                        progress = trackedP,
                        velocityPxPerSec = velocityX,
                        revealPx = revealPx,
                        flingThresholdPxPerSec = flingThresholdPxPerSec,
                        wasOpen = isOpenNow,
                        cancelled = false,
                    )
                    settle(targetOpen = targetOpen, fromProgress = trackedP, velocityX = velocityX)
                } else if (mode == DrawerGestureMode.CLOSE_CARD) {
                    settle(targetOpen = false, fromProgress = startP, velocityX = 0f)
                }
            }
        }

        Box(
            Modifier
                .fillMaxSize()
                .then(if (drawerVisible) Modifier.background(c.background) else Modifier)
                .then(rootGestureModifier),
        ) {
            // 1. Sidebar layer underneath — `SurfaceState` automatically hides/freezes when closed/sliding.
            CompositionLocalProvider(
                LocalSidebarSurface provides phoneSurface,
                LocalSurfaceState provides sidebarSurfaceState,
            ) {
                Box(
                    Modifier
                        .width(revealDp)
                        .fillMaxHeight()
                        .graphicsLayer {
                            val p = progress.value
                            val s = UIKitMetrics.sidebarClosedScale + (1f - UIKitMetrics.sidebarClosedScale) * p
                            scaleX = s
                            scaleY = s
                            alpha = if (p > 0.001f) 1f else 0f
                            transformOrigin = TransformOrigin(0f, 0.5f)
                        },
                ) {
                    sidebar()
                    Box(
                        Modifier
                            .fillMaxSize()
                            .graphicsLayer {
                                val p = progress.value
                                alpha = if (p > 0.001f) UIKitMetrics.sidebarOverlayOpacity * (1f - p) else 0f
                            }
                            .background(c.background),
                    )
                }
            }

            // 2. Zero-allocation C¹-continuous rounded-corner shadow hugging the card's exact
            // `topStart` & `bottomStart` display corner radii (0 FBOs, <0.05ms GPU, zero protruding bars).
            if (drawerVisible) {
                RoundedEdgeShadowStrip(
                    shadowWidthDp = shadowWidthDp,
                    topCornerDp = screenCornerRadii.topStart,
                    bottomCornerDp = screenCornerRadii.bottomStart,
                    dark = dark,
                    modifier = Modifier
                        .width(shadowWidthDp + shadowMaxCornerDp)
                        .fillMaxHeight()
                        .graphicsLayer {
                            val p = progress.value
                            translationX = revealPx * p - shadowWidthPx
                            alpha = p.coerceIn(0f, 1f)
                        },
                )
            }

            // 3. Sliding page card — pure GPU translationX + hardware-fast RoundedCornerShape clip (zero relayout!).
            // No redundant `.background()` here: child `GlassStage` owns the sole canvas background fill.
            Box(
                Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        val p = progress.value
                        translationX = revealPx * p
                        val shifted = p > 0.0005f
                        shape = if (shifted) screenCorners else RectangleShape
                        clip = shifted
                    },
            ) {
                CompositionLocalProvider(LocalSurfaceState provides contentSurfaceState) {
                    content(false)
                }
                if (drawerVisible) {
                    Box(
                        Modifier
                            .fillMaxSize()
                            .graphicsLayer { alpha = progress.value.coerceIn(0f, 1f) }
                            .background(UIKit.colors.drawerContentOverlay)
                            .border(0.75.dp, UIKit.colors.drawerCardStroke, screenCorners),
                    )
                }
            }

            // 4. Android system back-gesture exclusion zone in the natural thumb reach band when drawer is closed.
            if (gestureEnabled && !open) {
                Box(
                    Modifier
                        .align(Alignment.CenterStart)
                        .offset(y = 40.dp)
                        .width(UIKitMetrics.sidebarEdgeActivationWidth)
                        .height(200.dp)
                        .systemGestureExclusion(),
                )
            }
        }
    }
}

private val DRAWER_SHADOW_FALLOFF: List<Pair<Float, Float>> = listOf(
    0.00f to 1.000f,
    0.12f to 0.825f,
    0.25f to 0.575f,
    0.40f to 0.305f,
    0.56f to 0.118f,
    0.72f to 0.032f,
    0.86f to 0.006f,
    1.00f to 0.000f,
)

/**
 * Exact 3-zone `C¹`-continuous Gaussian drop shadow hugging the left edge and BOTH `topStart` /
 * `bottomStart` rounded corners of the sliding drawer card:
 * - Top zone `[0, rT]`: radial gradient centered at `(shadowWidth + rT, rT)` — matches straight edge seamlessly at `y = rT` and curves cleanly around the top-left corner without protruding upward.
 * - Middle zone `[rT, H - rB]`: horizontal gradient spanning `[0, shadowWidth]` (+2px tucked under card).
 * - Bottom zone `[H - rB, H]`: radial gradient centered at `(shadowWidth + rB, H - rB)` — curves cleanly around the bottom-left corner without protruding downward.
 *
 * Uses cached GPU gradients (0 per-frame allocations, 0 FBOs, <0.05ms GPU).
 */
@Composable
private fun RoundedEdgeShadowStrip(
    shadowWidthDp: Dp,
    topCornerDp: Dp,
    bottomCornerDp: Dp,
    dark: Boolean,
    modifier: Modifier = Modifier,
) {
    val density = LocalDensity.current
    val shadowPx = with(density) { shadowWidthDp.toPx() }.coerceAtLeast(1f)
    val topCornerPx = with(density) { topCornerDp.toPx() }.coerceAtLeast(0f)
    val bottomCornerPx = with(density) { bottomCornerDp.toPx() }.coerceAtLeast(0f)
    val peakAlpha = if (dark) 0.46f else 0.15f

    val midBrush = remember(shadowPx, peakAlpha) {
        val stops = DRAWER_SHADOW_FALLOFF.asReversed().map { (t, w) ->
            (1f - t) to Color.Black.copy(alpha = peakAlpha * w)
        }.toTypedArray()
        Brush.horizontalGradient(colorStops = stops, startX = 0f, endX = shadowPx)
    }
    val cornerCache = remember { DrawerCornerBrushCache() }

    Box(
        modifier.drawBehind {
            val h = size.height
            if (!h.isFinite() || h <= 1f) return@drawBehind
            val rT = topCornerPx.coerceIn(0f, h * 0.45f)
            val rB = bottomCornerPx.coerceIn(0f, h * 0.45f)
            val midBottom = (h - rB).coerceAtLeast(rT)

            if (!cornerCache.matches(h, rT, rB, shadowPx, peakAlpha)) {
                cornerCache.update(h, rT, rB, shadowPx, peakAlpha)
            }

            if (rT > 0.5f) {
                cornerCache.topBrush?.let { brush ->
                    clipRect(left = 0f, top = 0f, right = shadowPx + rT, bottom = rT) {
                        drawRect(brush = brush, topLeft = Offset.Zero, size = Size(shadowPx + rT, rT))
                    }
                }
            }
            if (midBottom > rT) {
                // +2px right tuck hides any fractional-pixel seam behind the opaque sliding card.
                clipRect(left = 0f, top = rT, right = shadowPx + 2f, bottom = midBottom) {
                    drawRect(brush = midBrush, topLeft = Offset(0f, rT), size = Size(shadowPx + 2f, midBottom - rT))
                }
            }
            if (rB > 0.5f) {
                cornerCache.bottomBrush?.let { brush ->
                    clipRect(left = 0f, top = h - rB, right = shadowPx + rB, bottom = h) {
                        drawRect(brush = brush, topLeft = Offset(0f, h - rB), size = Size(shadowPx + rB, rB))
                    }
                }
            }
        },
    )
}

private class DrawerCornerBrushCache {
    var h: Float = -1f
    var rT: Float = -1f
    var rB: Float = -1f
    var shadowPx: Float = -1f
    var peakAlpha: Float = -1f
    var topBrush: Brush? = null
    var bottomBrush: Brush? = null

    fun matches(h: Float, rT: Float, rB: Float, shadowPx: Float, peakAlpha: Float): Boolean =
        abs(this.h - h) < 0.5f &&
            abs(this.rT - rT) < 0.5f &&
            abs(this.rB - rB) < 0.5f &&
            abs(this.shadowPx - shadowPx) < 0.5f &&
            abs(this.peakAlpha - peakAlpha) < 0.001f

    fun update(h: Float, rT: Float, rB: Float, shadowPx: Float, peakAlpha: Float) {
        this.h = h
        this.rT = rT
        this.rB = rB
        this.shadowPx = shadowPx
        this.peakAlpha = peakAlpha
        topBrush = if (rT > 0.5f) buildRadial(Offset(shadowPx + rT, rT), rT, shadowPx, peakAlpha) else null
        bottomBrush = if (rB > 0.5f) buildRadial(Offset(shadowPx + rB, h - rB), rB, shadowPx, peakAlpha) else null
    }

    private fun buildRadial(center: Offset, cornerPx: Float, shadowPx: Float, peakAlpha: Float): Brush {
        val totalR = cornerPx + shadowPx
        val base = (cornerPx / totalR).coerceIn(0f, 0.99f)
        val span = (shadowPx / totalR).coerceAtLeast(0.01f)
        val stops = buildList {
            add(0f to Color.Black.copy(alpha = peakAlpha))
            for ((t, w) in DRAWER_SHADOW_FALLOFF) {
                val pos = (base + t * span).coerceIn(0f, 1f)
                add(pos to Color.Black.copy(alpha = peakAlpha * w))
            }
        }.toTypedArray()
        return Brush.radialGradient(colorStops = stops, center = center, radius = totalR)
    }
}
