package dev.agentsanywhere.v3.design

import androidx.compose.foundation.layout.heightIn

import androidx.compose.foundation.layout.Spacer

import androidx.compose.foundation.layout.Row

import androidx.compose.runtime.CompositionLocalProvider

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.clickable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.roundToInt

/** SwiftUI `Spring(response:dampingRatio:)` as a Compose spring (mass 1). */
fun <T> iosSpring(response: Float, dampingRatio: Float = 1f, visibilityThreshold: T? = null) =
    spring(dampingRatio = dampingRatio, stiffness = (2 * Math.PI / response).let { (it * it).toFloat() }, visibilityThreshold = visibilityThreshold)

/**
 * Root-level overlay portal for [AASheet]: lets sheets invoked anywhere in the tree (e.g. inside
 * bottom-aligned `Composer` or `QueuedMessageBar` columns) render at full-screen root z-order
 * without expanding or displacing their caller's layout bounds.
 */
class AASheetPortalEntry(
    val id: Long,
    visible: Boolean,
    onDismiss: () -> Unit,
    allowsLarge: Boolean,
    opaqueCanvas: Boolean,
    showGrabberHeader: Boolean,
    initialLarge: Boolean,
    content: @Composable ColumnScope.() -> Unit,
) {
    var visible by mutableStateOf(visible)
    var onDismiss by mutableStateOf(onDismiss)
    var allowsLarge by mutableStateOf(allowsLarge)
    var opaqueCanvas by mutableStateOf(opaqueCanvas)
    var showGrabberHeader by mutableStateOf(showGrabberHeader)
    var initialLarge by mutableStateOf(initialLarge)
    var content by mutableStateOf(content)
}

class AASheetPortalState {
    internal val entries = mutableStateListOf<AASheetPortalEntry>()
    private var nextId = 1L

    fun nextEntryId(): Long = nextId++

    fun add(entry: AASheetPortalEntry) {
        if (entries.none { it.id == entry.id }) entries.add(entry)
    }

    fun remove(id: Long) {
        entries.removeAll { it.id == id }
    }
}

val LocalSheetPortal = staticCompositionLocalOf<AASheetPortalState?> { null }

@Composable
fun AASheetPortalHost(portal: AASheetPortalState) {
    if (portal.entries.isEmpty()) return
    Box(Modifier.fillMaxSize()) {
        for (entry in portal.entries) {
            key(entry.id) {
                AASheetOverlay(
                    visible = entry.visible,
                    onDismiss = entry.onDismiss,
                    allowsLarge = entry.allowsLarge,
                    opaqueCanvas = entry.opaqueCanvas,
                    showGrabberHeader = entry.showGrabberHeader,
                    initialLarge = entry.initialLarge,
                    onHidden = { portal.remove(entry.id) },
                    content = entry.content,
                )
            }
        }
    }
}

/**
 * An iOS 26 style sheet matching `AppSheetPresentation.swift`: pure monochrome canvas (`#000000` / `#FFFFFF`)
 * at both medium and large detents with crisp rim separation, grabber, drag down to dismiss (also from
 * scrolled-to-top content), drag up to large, and Back to close. Automatically portals to [LocalSheetPortal]
 * when provided so callers inside bottom toolbars or nested columns never shift layout.
 */
@Composable
fun AASheet(
    visible: Boolean,
    onDismiss: () -> Unit,
    allowsLarge: Boolean = true,
    opaqueCanvas: Boolean = false,
    showGrabberHeader: Boolean = true,
    initialLarge: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val portal = LocalSheetPortal.current
    if (portal != null) {
        val entry = remember(portal) {
            AASheetPortalEntry(
                id = portal.nextEntryId(),
                visible = visible,
                onDismiss = onDismiss,
                allowsLarge = allowsLarge,
                opaqueCanvas = opaqueCanvas,
                showGrabberHeader = showGrabberHeader,
                initialLarge = initialLarge,
                content = content,
            )
        }
        SideEffect {
            entry.visible = visible
            entry.onDismiss = onDismiss
            entry.allowsLarge = allowsLarge
            entry.opaqueCanvas = opaqueCanvas
            entry.showGrabberHeader = showGrabberHeader
            entry.initialLarge = initialLarge
            entry.content = content
            if (visible) portal.add(entry)
        }
        DisposableEffect(portal, entry.id) {
            onDispose { portal.remove(entry.id) }
        }
        return
    }
    AASheetOverlay(
        visible = visible,
        onDismiss = onDismiss,
        allowsLarge = allowsLarge,
        opaqueCanvas = opaqueCanvas,
        showGrabberHeader = showGrabberHeader,
        initialLarge = initialLarge,
        onHidden = {},
        content = content,
    )
}

@Composable
private fun AASheetOverlay(
    visible: Boolean,
    onDismiss: () -> Unit,
    allowsLarge: Boolean,
    opaqueCanvas: Boolean,
    showGrabberHeader: Boolean,
    initialLarge: Boolean,
    onHidden: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    var shown by remember { mutableStateOf(false) }
    if (visible) shown = true
    if (!shown) return
    RegisterOverlay()
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val density = LocalDensity.current
        val screenH = with(density) { maxHeight.toPx() }
        val statusTop = WindowInsets.statusBars.getTop(density).toFloat()
        val medium = screenH * AAMetrics.sheetMediumFraction
        val large = screenH - statusTop - with(density) { AAMetrics.sheetLargeTopInset.toPx() }
        val height = remember { Animatable(0f) }
        val scope = rememberCoroutineScope()
        val spec = iosSpring<Float>(AAMotion.sheetSpring.response, AAMotion.sheetSpring.dampingRatio, 0.5f)
        LaunchedEffect(visible) {
            if (visible) height.animateTo(if (initialLarge && allowsLarge) large else medium, spec)
            else {
                height.animateTo(0f, spec)
                shown = false
                onHidden()
            }
        }
        fun settle(velocity: Float) {
            val projected = height.value - velocity * 0.2f
            val stops = if (allowsLarge) listOf(0f, medium, large) else listOf(0f, medium)
            val target = stops.minBy { abs(it - projected) }
            scope.launch {
                if (target == 0f) { onDismiss() } else height.animateTo(target, spec, -velocity)
            }
        }
        val drag = rememberDraggableState { delta -> scope.launch { height.snapTo((height.value - delta).coerceIn(0f, if (allowsLarge) large else medium * 1.04f)) } }
        val nested = remember(medium, large) {
            object : NestedScrollConnection {
                override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                    // Pull up: grow to large before the content scrolls.
                    if (available.y < 0 && allowsLarge && height.value < large - 0.5f) {
                        val next = (height.value - available.y).coerceAtMost(large)
                        val used = next - height.value
                        scope.launch { height.snapTo(next) }
                        return Offset(0f, -used)
                    }
                    return Offset.Zero
                }
                override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                    // Content at its top and still pulling down: the sheet follows.
                    if (available.y > 0 && source == NestedScrollSource.UserInput) {
                        scope.launch { height.snapTo((height.value - available.y).coerceAtLeast(0f)) }
                        return Offset(0f, available.y)
                    }
                    return Offset.Zero
                }
                override suspend fun onPreFling(available: Velocity): Velocity {
                    val h = height.value
                    if (h != medium && h != large && h > 0f) { settle(available.y); return available }
                    return Velocity.Zero
                }
            }
        }
        BackHandler(enabled = visible) { onDismiss() }
        val progress = (height.value / medium).coerceIn(0f, 1f)
        val toLarge = if (large > medium) ((height.value - medium) / (large - medium)).coerceIn(0f, 1f) else 0f
        // Dim the page softly at medium detent too (1:1 iOS `AppSheetPresentation.swift` `.presentationBackground(AppTheme.appBackground)`),
        // deepening slightly towards large so pure `#000000` / `#FFFFFF` sheets separate cleanly from underlying content.
        val scrimAlpha = progress * lerp(0.60f, 1f, toLarge)
        Box(Modifier.fillMaxSize().graphicsLayer { alpha = scrimAlpha }.background(AA.colors.sheetScrim)
            .clickable(remember { MutableInteractionSource() }, null) { onDismiss() })
        val panelH = maxOf(height.value, medium)
        val panelHDp = with(density) { panelH.toDp() }
        val shape = RoundedCornerShape(
            topStart = AAMetrics.sheetCornerRadius,
            topEnd = AAMetrics.sheetCornerRadius,
            bottomStart = 0.dp,
            bottomEnd = 0.dp,
        )
        val c = AA.colors
        val dark = LocalDark.current
        val rimColor = if (dark) Color.White.copy(alpha = 0.14f) else Color.Black.copy(alpha = 0.08f)
        Column(
            Modifier
                .align(Alignment.BottomCenter)
                .offset { IntOffset(0, (maxOf(0f, medium - height.value)).roundToInt()) }
                .fillMaxWidth()
                .height(panelHDp)
                .then(
                    if (!dark) {
                        Modifier.shadow(
                            elevation = 16.dp,
                            shape = shape,
                            clip = false,
                            ambientColor = Color.Black.copy(alpha = 0.12f),
                            spotColor = Color.Black.copy(alpha = 0.14f),
                        )
                    } else {
                        Modifier
                    },
                )
                // 1:1 iOS `AppSheetPresentation.swift`: ALWAYS pure monochrome canvas (`#000000` / `#FFFFFF`) at both medium and large detents.
                .background(if (opaqueCanvas) c.background else c.sheetBackgroundOpaque, shape)
                .border(0.75.dp, rimColor, shape)
                // Everything inside stays within the card (pages moving in from the side, scrolled rows).
                .clip(shape)
                .nestedScroll(nested),
        ) {
        Box(Modifier.fillMaxSize()) {
            // Grabber floats cleanly over the top 15dp strip so pushed/popped pages span full sheet height
            // from y=0 right into the `36.dp` top corners and clip seamlessly to the sheet rounded contour!
            if (showGrabberHeader) {
                Column(
                    Modifier
                        .fillMaxSize()
                        .windowInsetsPadding(WindowInsets.navigationBars)
                        .draggable(drag, Orientation.Vertical, onDragStopped = { settle(it) }),
                ) {
                    // Sheets own an opaque monochrome canvas; clear `LocalWebBackdrop` so inner glass buttons
                    // (`[×]`, `[<]`) render crisp solid-glass circles with iOS rim & shadow instead of stale Web blur.
                    CompositionLocalProvider(LocalWebBackdrop provides null, LocalNestedGlass provides false) {
                        Column(Modifier.fillMaxWidth().weight(1f)) { content() }
                    }
                }
                Box(
                    Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .height(AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp)
                        .draggable(drag, Orientation.Vertical, onDragStopped = { settle(it) }),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    Box(
                        Modifier
                            .padding(top = AAMetrics.sheetGrabberTop)
                            .width(AAMetrics.sheetGrabberWidth)
                            .height(AAMetrics.sheetGrabberHeight)
                            .background(AA.colors.tertiaryLabel, RoundedCornerShape(50)),
                    )
                }
            } else {
                // Full-bleed Web panel sheet (1:1 iOS `ConversationPanelSheet`): grabber floats subtly at the very top
                // over the opaque Web canvas without eating vertical height above Web's tab strip.
                Column(Modifier.fillMaxSize()) { content() }
                Box(
                    Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .height(20.dp)
                        .draggable(drag, Orientation.Vertical, onDragStopped = { settle(it) }),
                    contentAlignment = Alignment.TopCenter,
                ) {
                    Box(
                        Modifier
                            .padding(top = 6.dp)
                            .width(AAMetrics.sheetGrabberWidth)
                            .height(AAMetrics.sheetGrabberHeight)
                            .background(AA.colors.tertiaryLabel, RoundedCornerShape(50)),
                    )
                }
            }
        }
        }
    }
}

/** The sheet's navigation bar (1:1 iOS `SheetCloseToolbar`): trailing close (`xmark`) or leading back (`‹`), centered headline title. */
@Composable
fun SheetHeader(title: String, back: Boolean = false, onLeading: () -> Unit) {
    val grabberTop = AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp
    Box(Modifier.fillMaxWidth().padding(top = grabberTop).height(AAMetrics.sheetHeaderHeight - 15.dp)) {
        if (back) {
            GlassCircleButton(
                "ChevronLeft",
                "返回",
                iconSize = AAMetrics.sheetBackIcon,
                modifier = Modifier.align(Alignment.TopStart).offset(x = 16.dp),
                onClick = onLeading,
            )
        } else {
            GlassCircleButton(
                "X",
                "关闭",
                iconSize = AAMetrics.sheetCloseIcon,
                modifier = Modifier.align(Alignment.TopEnd).offset(x = (-16).dp),
                onClick = onLeading,
            )
        }
        Box(Modifier.align(Alignment.TopCenter).height(AAMetrics.toolbarButtonDiameter).padding(horizontal = 72.dp), contentAlignment = Alignment.Center) {
            AAText(title, font = AAFonts.headline, maxLines = 1)
        }
    }
}

/**
 * 1:1 iOS Large-Title Sheet Header (used on root `设置` and root `设备设置`):
 * trailing `44.dp` Liquid Glass `[×]` button at top-right (optional when pinned by [AASheetNavStack]),
 * followed by left-aligned `34sp` Bold title.
 */
@Composable
fun SheetLargeTitleHeader(title: String, showCloseButton: Boolean = true, onClose: () -> Unit = {}) {
    val c = AA.colors
    val grabberTop = AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp
    Column(Modifier.fillMaxWidth().padding(top = grabberTop)) {
        Box(Modifier.fillMaxWidth().height(48.dp)) {
            if (showCloseButton) {
                GlassCircleButton(
                    symbol = "X",
                    label = "关闭",
                    iconSize = AAMetrics.sheetCloseIcon,
                    modifier = Modifier.align(Alignment.CenterEnd).offset(x = (-16).dp),
                    onClick = onClose,
                )
            }
        }
        AAText(
            title,
            font = AAFonts.largeTitle,
            weight = 700,
            color = c.label,
            maxLines = 1,
            modifier = Modifier.padding(start = 20.dp, end = 20.dp, top = 2.dp, bottom = 10.dp),
        )
    }
}

/** Inline pushed subpage header bar inside [AASheetNavStack] (leading `44dp` `[<]`, centered `17sp` title, space reserved on right for pinned `[×]`). */
@Composable
fun SheetSubpageHeader(title: String, onBack: () -> Unit) {
    val c = AA.colors
    val grabberTop = AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp
    Box(Modifier.fillMaxWidth().padding(top = grabberTop).height(48.dp)) {
        GlassCircleButton(
            symbol = "ChevronLeft",
            label = "返回",
            iconSize = AAMetrics.sheetBackIcon,
            modifier = Modifier.align(Alignment.CenterStart).offset(x = 16.dp),
            onClick = onBack,
        )
        Box(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(horizontal = 72.dp),
            contentAlignment = Alignment.Center,
        ) {
            AAText(title, font = AAFonts.headline, color = c.label, maxLines = 1)
        }
    }
}

/** Inline root header bar inside [AASheetNavStack] (centered `17sp` title, space reserved on right for pinned `[×]`). */
@Composable
fun SheetInlineRootHeader(title: String) {
    val c = AA.colors
    val grabberTop = AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp
    Box(Modifier.fillMaxWidth().padding(top = grabberTop).height(48.dp)) {
        Box(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(horizontal = 72.dp),
            contentAlignment = Alignment.Center,
        ) {
            AAText(title, font = AAFonts.headline, color = c.label, maxLines = 1)
        }
    }
}

/**
 * 1:1 iOS `UINavigationController` / `NavigationStack` inside an [AASheet]:
 * - **Push** (`depth` grows): new page slides **full-width** from the right edge (`+fullWidth → 0`) ON TOP
 *   of the previous page (which shifts left `-0.30 * fullWidth` with subtle dim), seamlessly clipped to
 *   the parent sheet's `36.dp` top corners.
 * - **Pop** (`depth` shrinks): top page slides **full-width** off to the right (`0 → +fullWidth`) ON TOP
 *   of the returning page sliding back in from `-0.30 * fullWidth → 0`.
 * - Keeps the `44.dp` Liquid Glass `[×]` close button cleanly pinned at top-right across pushes & pops.
 */
@Composable
fun <T> AASheetNavStack(
    currentPage: T,
    depth: Int,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    pageContent: @Composable (T) -> Unit,
) {
    val c = AA.colors
    val slideSpring = iosSpring<IntOffset>(response = 0.34f, dampingRatio = 1.0f, visibilityThreshold = IntOffset(1, 1))
    val fadeSpec = tween<Float>(durationMillis = 260)

    Box(modifier.fillMaxSize()) {
        AnimatedContent(
            targetState = Pair(depth, currentPage),
            modifier = Modifier.fillMaxSize(),
            transitionSpec = {
                val pushing = targetState.first >= initialState.first
                if (pushing) {
                    val enter = slideInHorizontally(animationSpec = slideSpring) { fullWidth -> fullWidth }
                    val exit = slideOutHorizontally(animationSpec = slideSpring) { fullWidth -> -(fullWidth * 0.30f).roundToInt() } +
                        fadeOut(animationSpec = fadeSpec, targetAlpha = 0.72f)
                    ContentTransform(
                        targetContentEnter = enter,
                        initialContentExit = exit,
                        targetContentZIndex = targetState.first.toFloat(),
                    )
                } else {
                    val enter = slideInHorizontally(animationSpec = slideSpring) { fullWidth -> -(fullWidth * 0.30f).roundToInt() } +
                        fadeIn(animationSpec = fadeSpec, initialAlpha = 0.72f)
                    val exit = slideOutHorizontally(animationSpec = slideSpring) { fullWidth -> fullWidth }
                    ContentTransform(
                        targetContentEnter = enter,
                        initialContentExit = exit,
                        targetContentZIndex = targetState.first.toFloat(),
                    )
                }
            },
            label = "sheetNavStack",
        ) { (_, page) ->
            // Each pushed page paints its own opaque sheet canvas so it cleanly covers the outgoing page as it slides.
            Column(Modifier.fillMaxSize().background(c.sheetBackgroundOpaque)) {
                pageContent(page)
            }
        }

        // Pinned top-right `44.dp` Liquid Glass `[×]` button stays rock-solid while pages push/pop underneath.
        val grabberTop = AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp
        Box(
            Modifier
                .align(Alignment.TopEnd)
                .padding(top = grabberTop, end = 16.dp)
                .height(48.dp),
            contentAlignment = Alignment.CenterEnd,
        ) {
            GlassCircleButton(
                symbol = "X",
                label = "关闭",
                iconSize = AAMetrics.sheetCloseIcon,
                onClick = onClose,
            )
        }
    }
}

@Suppress("unused")
private val unusedSize = Modifier.size(0.dp)

@Suppress("unused")
private fun lerpDp(a: Dp, b: Dp, t: Float) = Dp(lerp(a.value, b.value, t))
