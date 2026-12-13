package dev.agentsanywhere.v3.ui

import android.os.Build
import android.view.RoundedCorner
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.addOutline
import androidx.compose.ui.graphics.asAndroidPath
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AAMotion
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalOverlayCount
import dev.agentsanywhere.v3.design.LocalSpinnersActive
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.iosSpring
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
 * Capability-driven adaptive shell mirroring iOS `ShellViewController`:
 * - **Expanded / unfolded foldable** (`maxWidth >= 840.dp` or vertical `FoldingFeature` ≥ 600dp):
 *   collapsible 2-column split layout (`Sidebar` 312dp in iOS `#202020`/`#F3F3F5` grey, ZERO vertical
 *   divider line against `#000000`/`#FFFFFF` primary content), toggled smoothly via the leading Liquid
 *   Glass sidebar button or left-edge swipe when collapsed.
 * - **Compact** (phones / folded outer screen): pure `#000000`/`#FFFFFF` sidebar sits underneath (unchanged);
 *   opening slides the page card right by 75% with continuous screen corners and iOS-measured Gaussian shadow.
 *   - Pauses all sidebar spinners (`LocalSpinnersActive = false`) whenever closed or collapsed.
 *   - Tapping ANYWHERE on the shifted content strip closes the drawer immediately without firing buttons.
 */
@Composable
fun SidebarDrawer(
    open: Boolean,
    splitSidebarOpen: Boolean = true,
    gestureEnabled: Boolean = true,
    isUnfoldedPosture: Boolean = false,
    onOpenChange: (Boolean) -> Unit,
    onSplitSidebarOpenChange: (Boolean) -> Unit = {},
    sidebar: @Composable () -> Unit,
    content: @Composable (isSplitLayout: Boolean) -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
    BoxWithConstraints(Modifier.fillMaxSize().background(c.background)) {
        val overlayCovering = (LocalOverlayCount.current?.value ?: 0) > 0
        val isExpandedLayout = maxWidth >= 840.dp || (isUnfoldedPosture && maxWidth >= 600.dp)
        val density = LocalDensity.current
        val spring = iosSpring<Float>(AAMotion.drawerSpring.response, AAMotion.drawerSpring.dampingRatio, 0.0005f)
        if (isExpandedLayout) {
            val tabletSurface = SidebarSurface(
                background = c.sidebarBackground,
                selectionFill = c.sidebarSelectionFill,
                isElevatedGrey = true,
            )
            val splitProgress = remember { Animatable(if (splitSidebarOpen) 1f else 0f) }
            LaunchedEffect(splitSidebarOpen) {
                splitProgress.animateTo(if (splitSidebarOpen) 1f else 0f, spring)
            }
            val sidebarWidth = 312.dp
            val sidebarWidthPx = with(density) { sidebarWidth.toPx() }
            val p = splitProgress.value.coerceIn(0f, 1f)
            val currentWidth = sidebarWidth * p

            Box(Modifier.fillMaxSize().background(c.background)) {
                Row(Modifier.fillMaxSize()) {
                    if (p > 0.002f) {
                        CompositionLocalProvider(
                            LocalSpinnersActive provides (!overlayCovering && p > 0.05f),
                            LocalSidebarSurface provides tabletSurface,
                        ) {
                            Box(
                                Modifier
                                    .width(currentWidth)
                                    .fillMaxHeight()
                                    .clipToBounds()
                                    .background(c.sidebarBackground),
                            ) {
                                Box(
                                    Modifier
                                        .requiredWidth(sidebarWidth)
                                        .fillMaxHeight()
                                        .offset { IntOffset((-sidebarWidthPx * (1f - p)).roundToInt(), 0) },
                                ) {
                                    sidebar()
                                }
                            }
                        }
                    }
                    Box(Modifier.weight(1f).fillMaxHeight().background(c.background)) {
                        content(true)
                    }
                }
                // Left-edge swipe right re-opens collapsed tablet sidebar cleanly.
                if (gestureEnabled && !splitSidebarOpen && p < 0.01f) {
                    val slop = LocalViewConfiguration.current.touchSlop
                    Box(
                        Modifier
                            .align(Alignment.CenterStart)
                            .offset(y = 60.dp)
                            .width(AAMetrics.sidebarEdgeActivationWidth)
                            .height(200.dp)
                            .systemGestureExclusion()
                            .pointerInput(Unit) {
                                awaitEachGesture {
                                    val down = awaitFirstDown(requireUnconsumed = false)
                                    var dx = 0f
                                    var dy = 0f
                                    while (true) {
                                        val event = awaitPointerEvent()
                                        val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                        if (!change.pressed) break
                                        val delta = change.positionChange()
                                        dx += delta.x
                                        dy += delta.y
                                        if (dx > slop * 1.5f && abs(dx) > abs(dy)) {
                                            change.consume()
                                            onSplitSidebarOpenChange(true)
                                            return@awaitEachGesture
                                        } else if (abs(dy) > slop) {
                                            return@awaitEachGesture
                                        }
                                    }
                                }
                            },
                    )
                }
            }
            return@BoxWithConstraints
        }

        val progress = remember { Animatable(if (open) 1f else 0f) }
        var dragging by remember { mutableStateOf(false) }
        val scope = rememberCoroutineScope()
        val haptics = LocalHapticFeedback.current

        LaunchedEffect(open) {
            if (!dragging) progress.animateTo(if (open) 1f else 0f, spring)
        }
        BackHandler(enabled = open) { onOpenChange(false) }

        // Cap slide-over drawer width on portrait tablets (`600..839dp`) so it never stretches to 540dp+.
        val revealDp = minOf(maxWidth * AAMetrics.sidebarRevealFraction, 340.dp)
        val revealPx = with(density) { revealDp.toPx() }
        val slop = LocalViewConfiguration.current.touchSlop
        val screenCorners = rememberScreenCornerShape()
        val p = progress.value
        val sidebarVisible = open || p > 0.002f

        fun settle(velocityX: Float, cancelled: Boolean) {
            val projected = progress.value + velocityX * AAMotion.drawerSpring.projectionSeconds / revealPx
            val target = if ((if (cancelled) progress.value else projected) >= AAMotion.drawerSpring.threshold) 1f else 0f
            val remaining = target - progress.value
            val initial = if (abs(remaining) > 0.001f) (velocityX / revealPx) else 0f
            if ((target == 1f) != open) haptics.performHapticFeedback(HapticFeedbackType.SegmentTick)
            onOpenChange(target == 1f)
            scope.launch {
                progress.animateTo(target, spring, initial)
                dragging = false
            }
        }

        fun drag(opening: Boolean) = Modifier.pointerInput(opening, revealPx) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                var horizontal = false
                var dx = 0f
                var dy = 0f
                val tracker = VelocityTracker()
                tracker.addPosition(down.uptimeMillis, down.position)
                while (true) {
                    val event = awaitPointerEvent()
                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                    tracker.addPosition(change.uptimeMillis, change.position)
                    val delta = change.positionChange()
                    if (!change.pressed) break
                    if (!horizontal) {
                        dx += delta.x
                        dy += delta.y
                        if (abs(dx) > slop && abs(dx) > abs(dy)) {
                            if (if (opening) dx <= 0 else dx >= 0) return@awaitEachGesture
                            horizontal = true
                            dragging = true
                            scope.launch { progress.stop() }
                        } else if (abs(dy) > slop) return@awaitEachGesture
                    }
                    if (horizontal) {
                        change.consume()
                        val next = (progress.value + delta.x / revealPx).coerceIn(0f, 1f)
                        scope.launch { progress.snapTo(next) }
                    }
                }
                if (horizontal) settle(tracker.calculateVelocity().x, cancelled = false)
            }
        }

        val phoneSurface = SidebarSurface(
            background = c.background,
            selectionFill = if (dark) Color(0xFF191919) else Color(0xFFE6E6E6),
            isElevatedGrey = false,
        )

        Box(Modifier.fillMaxSize()) {
            // Sidebar layer underneath — pause all spinners when closed OR covered by a modal sheet
            // (zero offscreen GPU wakeups & prevents background RenderThread saturation).
            CompositionLocalProvider(
                LocalSpinnersActive provides (sidebarVisible && !overlayCovering),
                LocalSidebarSurface provides phoneSurface,
            ) {
                Box(
                    Modifier.width(revealDp).fillMaxHeight()
                        .graphicsLayer {
                            val s = AAMetrics.sidebarClosedScale + (1f - AAMetrics.sidebarClosedScale) * p
                            scaleX = s
                            scaleY = s
                            transformOrigin = TransformOrigin(0f, 0.5f)
                        }
                        .then(if (sidebarVisible) drag(opening = false) else Modifier),
                ) {
                    sidebar()
                    Box(
                        Modifier.fillMaxSize()
                            .graphicsLayer { alpha = AAMetrics.sidebarOverlayOpacity * (1f - p) }
                            .background(c.background),
                    )
                }
            }

            // Sliding page card with iOS-calibrated shadow
            val cardShape = if (p > 0.0005f) screenCorners else RectangleShape
            if (p > 0.0005f) {
                val shadowFill = AA.colors.background
                Box(
                    Modifier.fillMaxSize()
                        .offset { IntOffset((revealPx * p).roundToInt(), 0) }
                        .drawBehind {
                            val sigma = AAMetrics.sidebarCardShadowRadius.toPx()
                            val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
                                color = shadowFill.toArgb()
                                setShadowLayer(
                                    ((sigma - 0.5f) / 0.57735f).coerceAtLeast(1f),
                                    AAMetrics.sidebarCardShadowX.toPx(),
                                    0f,
                                    Color.Black.copy(alpha = 0.28f * p).toArgb(),
                                )
                            }
                            val path = Path().apply { addOutline(cardShape.createOutline(size, layoutDirection, this@drawBehind)) }
                            drawIntoCanvas { it.nativeCanvas.drawPath(path.asAndroidPath(), paint) }
                        },
                )
            }
            Box(
                Modifier.fillMaxSize()
                    .offset { IntOffset((revealPx * p).roundToInt(), 0) }
                    .graphicsLayer {
                        shape = cardShape
                        clip = p > 0.0005f
                    }
                    .background(AA.colors.background),
            ) {
                content(false)
                if (p > 0.0005f) {
                    Box(
                        Modifier.fillMaxSize()
                            .graphicsLayer { alpha = p }
                            .background(AA.colors.drawerContentOverlay)
                            .border(1.dp, AA.colors.drawerCardStroke, cardShape),
                    )
                }
            }

            // Left-edge exclusion band (200 dp system limit) while drawer is closed
            if (gestureEnabled && ((!open && p < 0.001f) || (dragging && !open))) {
                Box(
                    Modifier.align(Alignment.CenterStart)
                        .offset(y = 80.dp)
                        .width(AAMetrics.sidebarEdgeActivationWidth)
                        .height(200.dp)
                        .systemGestureExclusion()
                        .then(drag(opening = true)),
                )
            }

            // Full-height scrim over shifted card: tapping ANYWHERE outside drawer closes cleanly without misfiring toolbar buttons.
            if (open || p > 0.0005f) {
                Box(
                    Modifier.fillMaxSize()
                        .offset { IntOffset((revealPx * p).roundToInt(), 0) }
                        .then(drag(opening = false))
                        .clickable(
                            interactionSource = remember { MutableInteractionSource() },
                            indication = null,
                            onClickLabel = "关闭侧栏",
                        ) { onOpenChange(false) },
                )
            }
        }
    }
}

@Composable
private fun rememberScreenCornerShape(): Shape {
    val view = LocalView.current
    val density = LocalDensity.current
    return remember(view, density) {
        val fallback = AAMetrics.sidebarCardCornerRadius
        val insets = view.rootWindowInsets
        fun corner(position: Int): Dp {
            if (Build.VERSION.SDK_INT < 31 || insets == null) return fallback
            val r = insets.getRoundedCorner(position)?.radius ?: return fallback
            return if (r <= 0) fallback else with(density) { r.toDp() }
        }
        if (Build.VERSION.SDK_INT >= 31) {
            continuousRect(
                corner(RoundedCorner.POSITION_TOP_LEFT),
                corner(RoundedCorner.POSITION_TOP_RIGHT),
                corner(RoundedCorner.POSITION_BOTTOM_RIGHT),
                corner(RoundedCorner.POSITION_BOTTOM_LEFT),
            )
        } else {
            continuousRect(fallback)
        }
    }
}
