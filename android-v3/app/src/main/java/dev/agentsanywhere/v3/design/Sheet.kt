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
import androidx.compose.foundation.gestures.DraggableState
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
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.clickable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import androidx.compose.ui.zIndex
import com.kyant.backdrop.backdrops.layerBackdrop
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.abs
import kotlin.math.roundToInt

/** Pure, unit-testable detent & dismissal decision rules shared by tablet and phone [AASheetOverlay]. */
internal object SheetDismissPolicy {
    fun phoneAtRestDetent(
        heightPx: Float,
        mediumPx: Float,
        largePx: Float,
        effectiveAllowsMedium: Boolean,
        allowsLarge: Boolean,
        tolerancePx: Float = 0.5f,
    ): Boolean {
        val atMedium = effectiveAllowsMedium && abs(heightPx - mediumPx) < tolerancePx
        val atLarge = (allowsLarge || !effectiveAllowsMedium) && abs(heightPx - largePx) < tolerancePx
        return atMedium || atLarge
    }

    fun phoneSettleTargetPx(
        currentHeightPx: Float,
        velocityYPxPerSec: Float,
        mediumPx: Float,
        largePx: Float,
        effectiveAllowsMedium: Boolean,
        allowsLarge: Boolean,
    ): Float {
        val maxH = if (allowsLarge || !effectiveAllowsMedium) largePx else mediumPx * 1.04f
        val curH = currentHeightPx.coerceIn(0f, maxH)
        val projected = curH - velocityYPxPerSec * 0.22f
        return when {
            !effectiveAllowsMedium -> if (projected < largePx * 0.72f) 0f else largePx
            allowsLarge -> listOf(0f, mediumPx, largePx).minBy { abs(it - projected) }
            else -> listOf(0f, mediumPx).minBy { abs(it - projected) }
        }
    }

    fun tabletShouldDismiss(
        currentOffsetYPx: Float,
        velocityYPxPerSec: Float,
        cardHeightPx: Float,
        flickVelocityPxPerSec: Float,
    ): Boolean {
        val projected = currentOffsetYPx + velocityYPxPerSec * 0.18f
        val dismissThresholdPx = cardHeightPx * 0.28f
        return projected > dismissThresholdPx || velocityYPxPerSec > flickVelocityPxPerSec
    }
}

/** SwiftUI `Spring(response:dampingRatio:)` as a Compose spring (mass 1). */
fun <T> iosSpring(response: Float, dampingRatio: Float = 1f, visibilityThreshold: T? = null) =
    spring(dampingRatio = dampingRatio, stiffness = (2 * Math.PI / response).let { (it * it).toFloat() }, visibilityThreshold = visibilityThreshold)

internal class SheetHeaderDragController(
    val drag: DraggableState,
    val onDragStopped: (Float) -> Unit,
)

internal val LocalSheetHeaderDrag = staticCompositionLocalOf<SheetHeaderDragController?> { null }
internal val LocalSheetIsTabletCard = staticCompositionLocalOf { false }
/**
 * Immediate overlay-level dismiss notifier invoked by `[×]` close buttons alongside their caller
 * `onClose`/`onDismiss` callback so in-flight drag/settle coroutines are cancelled on frame 0 and
 * the sheet begins closing immediately without waiting for any parent recomposition race.
 */
internal val LocalSheetNotifyDismissing = staticCompositionLocalOf<(() -> Unit)?> { null }

private fun Modifier.sheetHeaderDrag(controller: SheetHeaderDragController?): Modifier =
    if (controller == null) this
    else draggable(controller.drag, Orientation.Vertical, onDragStopped = { controller.onDragStopped(it) })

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
    allowsMedium: Boolean,
    opaqueCanvas: Boolean,
    showGrabberHeader: Boolean,
    initialLarge: Boolean,
    tabletWide: Boolean,
    dismissible: Boolean,
    onDetentChanged: ((Boolean) -> Unit)?,
    content: @Composable ColumnScope.() -> Unit,
) {
    var visible by mutableStateOf(visible)
    var onDismiss by mutableStateOf(onDismiss)
    var allowsLarge by mutableStateOf(allowsLarge)
    var allowsMedium by mutableStateOf(allowsMedium)
    var opaqueCanvas by mutableStateOf(opaqueCanvas)
    var showGrabberHeader by mutableStateOf(showGrabberHeader)
    var initialLarge by mutableStateOf(initialLarge)
    var tabletWide by mutableStateOf(tabletWide)
    var dismissible by mutableStateOf(dismissible)
    var onDetentChanged by mutableStateOf(onDetentChanged)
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

/**
 * Root-level portal for floating Liquid Glass modal alerts (`NativeConfirmDialog`, `NativePromptDialog`,
 * `NativeRenameDialog`, `NativeE2eeActionDialog`, `PasteShareInviteDialog`), keeping every dialog
 * strictly outside `rootOverlayBackdrop` (zero cyclic RenderNode self-sampling and never clipped to
 * narrow containers such as the 312dp split Sidebar).
 */
class AAModalPortalEntry(
    val id: Long,
    content: @Composable () -> Unit,
) {
    var content by mutableStateOf(content)
}

class AAModalPortalState {
    internal val entries = mutableStateListOf<AAModalPortalEntry>()
    private var nextId = 1L

    fun nextEntryId(): Long = nextId++

    fun add(entry: AAModalPortalEntry) {
        if (entries.none { it.id == entry.id }) entries.add(entry)
    }

    fun remove(id: Long) {
        entries.removeAll { it.id == id }
    }
}

val LocalModalPortal = staticCompositionLocalOf<AAModalPortalState?> { null }

@Composable
fun AAModalPortal(content: @Composable () -> Unit) {
    val portal = LocalModalPortal.current
    if (portal != null) {
        val entry = remember(portal) { AAModalPortalEntry(portal.nextEntryId(), content) }
        SideEffect {
            entry.content = content
            portal.add(entry)
        }
        DisposableEffect(portal, entry.id) {
            onDispose { portal.remove(entry.id) }
        }
        return
    }
    content()
}

@Composable
fun AAModalPortalHost(portal: AAModalPortalState) {
    if (portal.entries.isEmpty()) return
    Box(Modifier.fillMaxSize()) {
        for (entry in portal.entries) {
            key(entry.id) {
                entry.content()
            }
        }
    }
}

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
                    allowsMedium = entry.allowsMedium,
                    opaqueCanvas = entry.opaqueCanvas,
                    showGrabberHeader = entry.showGrabberHeader,
                    initialLarge = entry.initialLarge,
                    tabletWide = entry.tabletWide,
                    dismissible = entry.dismissible,
                    onDetentChanged = entry.onDetentChanged,
                    onHidden = { portal.remove(entry.id) },
                    content = entry.content,
                )
            }
        }
    }
}

/**
 * An iOS 26 style sheet matching `AppSheetPresentation.swift`: pure monochrome canvas (`#000000` / `#FFFFFF`),
 * crisp rim separation, grabber on compact screens, centered floating page/form modal card on tablets (`>= 600dp`),
 * exact `.expanded` (`allowsMedium = false`, never shrinks to half-screen) vs `.compact` (`[.medium, .large]`)
 * detents, drag down from grabber/title/scrolled-to-top content (never intercepting header `[<]`/`[×]` buttons),
 * and Back to close. Automatically portals to [LocalSheetPortal] when provided.
 */
@Composable
fun AASheet(
    visible: Boolean,
    onDismiss: () -> Unit,
    allowsLarge: Boolean = true,
    opaqueCanvas: Boolean = false,
    showGrabberHeader: Boolean = true,
    initialLarge: Boolean = false,
    allowsMedium: Boolean = !initialLarge,
    tabletWide: Boolean = !allowsMedium,
    dismissible: Boolean = true,
    onDetentChanged: ((Boolean) -> Unit)? = null,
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
                allowsMedium = allowsMedium,
                opaqueCanvas = opaqueCanvas,
                showGrabberHeader = showGrabberHeader,
                initialLarge = initialLarge,
                tabletWide = tabletWide,
                dismissible = dismissible,
                onDetentChanged = onDetentChanged,
                content = content,
            )
        }
        SideEffect {
            entry.visible = visible
            entry.onDismiss = onDismiss
            entry.allowsLarge = allowsLarge
            entry.allowsMedium = allowsMedium
            entry.opaqueCanvas = opaqueCanvas
            entry.showGrabberHeader = showGrabberHeader
            entry.initialLarge = initialLarge
            entry.tabletWide = tabletWide
            entry.dismissible = dismissible
            entry.onDetentChanged = onDetentChanged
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
        allowsMedium = allowsMedium,
        opaqueCanvas = opaqueCanvas,
        showGrabberHeader = showGrabberHeader,
        initialLarge = initialLarge,
        tabletWide = tabletWide,
        dismissible = dismissible,
        onDetentChanged = onDetentChanged,
        onHidden = {},
        content = content,
    )
}

@Composable
private fun AASheetOverlay(
    visible: Boolean,
    onDismiss: () -> Unit,
    allowsLarge: Boolean,
    allowsMedium: Boolean,
    opaqueCanvas: Boolean,
    showGrabberHeader: Boolean,
    initialLarge: Boolean,
    tabletWide: Boolean,
    dismissible: Boolean,
    onDetentChanged: ((Boolean) -> Unit)?,
    onHidden: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    var shown by remember { mutableStateOf(false) }
    val latestOnHidden by rememberUpdatedState(onHidden)
    if (visible) shown = true
    LaunchedEffect(visible, shown) {
        if (!visible && !shown) {
            latestOnHidden()
        }
    }
    if (!shown) return
    RegisterOverlay()
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val density = LocalDensity.current
        val c = AA.colors
        val dark = LocalDark.current
        val rimColor = if (dark) Color.White.copy(alpha = 0.14f) else Color.Black.copy(alpha = 0.08f)
        val isTabletCard = maxWidth >= 600.dp
        val isLandscapeCompact = maxHeight < 500.dp
        val statusTopDp = with(density) { WindowInsets.statusBars.getTop(density).toDp() }
        val navBottomDp = rememberRestingBottomSafeInset()
        val spec = iosSpring<Float>(AAMotion.sheetSpring.response, AAMotion.sheetSpring.dampingRatio, 0.5f)

        val latestDismissible by rememberUpdatedState(dismissible)
        // 1:1 iPadOS `UIModalPresentationPageSheet` (`AppSheetPresentation.swift` on tablets):
        // centered floating rounded card that SLIDES UP FROM THE BOTTOM (and dismisses back down
        // off the bottom — including interactive swipe-down from header or scrolled-to-top content).
        if (isTabletCard) {
            val systemCardRadii = rememberSystemSheetCornerRadii(isTabletCard = true)
            val cardShape = remember(systemCardRadii) { systemCardRadii.toShape() }
            val isWideSheet = tabletWide || !allowsMedium
            val safeW = (maxWidth - 64.dp).coerceAtLeast(360.dp)
            val safeH = (maxHeight - statusTopDp - navBottomDp - 32.dp).coerceAtLeast(360.dp)
            // Generous tablet presentation: wide workspace/settings sheets scale up to 980dp × 920dp
            // (~76% × 92% on a 1280×800dp landscape tablet); compact forms/pickers cap at 660dp × 740dp.
            val cardWidth = if (isWideSheet) safeW.coerceAtMost(980.dp) else safeW.coerceAtMost(660.dp)
            val cardHeight = if (isWideSheet) safeH.coerceAtMost(920.dp) else (safeH * 0.88f).coerceAtMost(740.dp)
            val cardHeightPx = with(density) { cardHeight.toPx() }.coerceAtLeast(1f)
            val offscreenY = with(density) { ((maxHeight + cardHeight) * 0.5f + 32.dp).toPx() }.coerceAtLeast(1f)
            val maxRubberBandUpPx = with(density) { 36.dp.toPx() }
            val flickVelocityPx = with(density) { 1100.dp.toPx() }

            // Separate synchronous `dragDeltaY` from spring `animOffsetY` so pointer/nested-scroll
            // moves NEVER launch racing `snapTo()` coroutines that could cancel the exit `animateTo()`.
            val animOffsetY = remember { Animatable(offscreenY) }
            var dragDeltaY by remember { mutableFloatStateOf(0f) }
            var dismissing by remember { mutableStateOf(false) }
            var settlingBack by remember { mutableStateOf(false) }
            var entryAnimating by remember { mutableStateOf(false) }
            var settleJob by remember { mutableStateOf<Job?>(null) }
            var wasVisible by remember { mutableStateOf(visible) }
            if (visible && !wasVisible) {
                dismissing = false
                settlingBack = false
            }
            wasVisible = visible

            val shouldBeOpen = visible && !dismissing
            val latestShouldBeOpen by rememberUpdatedState(shouldBeOpen)
            val latestOnDismiss by rememberUpdatedState(onDismiss)
            val scope = rememberCoroutineScope()
            var pendingExitVelocity by remember { mutableFloatStateOf(0f) }

            fun cancelTabletSettle() {
                settleJob?.cancel()
                settleJob = null
                settlingBack = false
            }

            fun notifyTabletDismissing() {
                cancelTabletSettle()
                dismissing = true
            }

            fun requestTabletDismiss() {
                notifyTabletDismissing()
                latestOnDismiss()
            }

            BackHandler(enabled = shouldBeOpen) { if (latestDismissible) requestTabletDismiss() }

            LaunchedEffect(shouldBeOpen) {
                cancelTabletSettle()
                if (shouldBeOpen) {
                    pendingExitVelocity = 0f
                    entryAnimating = true
                    try {
                        val startY = (animOffsetY.value + dragDeltaY).coerceAtMost(offscreenY)
                        animOffsetY.snapTo(startY)
                        dragDeltaY = 0f
                        animOffsetY.animateTo(0f, spec)
                    } finally {
                        entryAnimating = false
                    }
                } else {
                    entryAnimating = false
                    val startY = (animOffsetY.value + dragDeltaY).coerceIn(0f, offscreenY)
                    val v = pendingExitVelocity
                    pendingExitVelocity = 0f
                    animOffsetY.snapTo(startY)
                    dragDeltaY = 0f
                    try {
                        withTimeoutOrNull(900L) {
                            animOffsetY.animateTo(offscreenY, spec, initialVelocity = v)
                        }
                    } finally {
                        if (!latestShouldBeOpen) {
                            shown = false
                            latestOnHidden()
                        }
                    }
                }
            }

            fun applyDragDelta(delta: Float): Float {
                if (!latestShouldBeOpen) return 0f
                cancelTabletSettle()
                if (entryAnimating) {
                    val curVisual = animOffsetY.value + dragDeltaY
                    entryAnimating = false
                    scope.launch {
                        if (latestShouldBeOpen) animOffsetY.stop()
                    }
                    dragDeltaY = curVisual - animOffsetY.value
                }
                val cur = animOffsetY.value + dragDeltaY
                val next = if (cur + delta < 0f) {
                    (cur + delta * 0.18f).coerceAtLeast(-maxRubberBandUpPx)
                } else {
                    (cur + delta).coerceAtMost(offscreenY)
                }
                dragDeltaY = next - animOffsetY.value
                return next - cur
            }

            fun settleTablet(velocityPxPerSec: Float) {
                if (!latestShouldBeOpen) return
                val currentY = animOffsetY.value + dragDeltaY
                if (latestDismissible && SheetDismissPolicy.tabletShouldDismiss(currentY, velocityPxPerSec, cardHeightPx, flickVelocityPx)) {
                    pendingExitVelocity = velocityPxPerSec.coerceAtLeast(0f)
                    requestTabletDismiss()
                } else {
                    cancelTabletSettle()
                    settlingBack = true
                    settleJob = scope.launch {
                        try {
                            if (!latestShouldBeOpen) return@launch
                            val startY = animOffsetY.value + dragDeltaY
                            animOffsetY.snapTo(startY)
                            dragDeltaY = 0f
                            animOffsetY.animateTo(0f, spec, initialVelocity = velocityPxPerSec)
                        } finally {
                            settlingBack = false
                        }
                    }
                }
            }

            val latestApplyTabletDrag by rememberUpdatedState(::applyDragDelta)
            val latestSettleTablet by rememberUpdatedState(::settleTablet)
            val latestNotifyTabletDismissing by rememberUpdatedState(::notifyTabletDismissing)

            val tabletDrag = rememberDraggableState { delta ->
                latestApplyTabletDrag(delta)
            }
            val tabletHeaderDrag = remember(tabletDrag) {
                SheetHeaderDragController(drag = tabletDrag, onDragStopped = { latestSettleTablet(it) })
            }
            val tabletNested = remember(offscreenY) {
                object : NestedScrollConnection {
                    override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                        if (!latestShouldBeOpen) return Offset.Zero
                        val cur = animOffsetY.value + dragDeltaY
                        if (available.y < 0f && cur > 0.5f) {
                            cancelTabletSettle()
                            val next = (cur + available.y).coerceAtLeast(0f)
                            dragDeltaY = next - animOffsetY.value
                            return Offset(0f, next - cur)
                        }
                        return Offset.Zero
                    }
                    override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                        if (!latestShouldBeOpen) return Offset.Zero
                        if (available.y > 0f && source == NestedScrollSource.UserInput) {
                            cancelTabletSettle()
                            val cur = animOffsetY.value + dragDeltaY
                            val next = (cur + available.y).coerceAtMost(offscreenY)
                            dragDeltaY = next - animOffsetY.value
                            return Offset(0f, next - cur)
                        }
                        return Offset.Zero
                    }
                    override suspend fun onPreFling(available: Velocity): Velocity {
                        val cur = animOffsetY.value + dragDeltaY
                        if (latestShouldBeOpen && abs(cur) > 0.5f) {
                            latestSettleTablet(available.y)
                            return available
                        }
                        return Velocity.Zero
                    }
                }
            }

            Box(
                Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        val cur = animOffsetY.value + dragDeltaY
                        val p = (1f - (cur / offscreenY)).coerceIn(0f, 1f)
                        alpha = p * 0.85f
                    }
                    .background(c.sheetScrim)
                    .clickable(remember { MutableInteractionSource() }, null) {
                        if (latestDismissible) requestTabletDismiss()
                    },
            )
            val sheetBg = if (opaqueCanvas) c.background else c.sheetBackgroundOpaque
            val sheetCanvasBackdrop = if (showGrabberHeader && LocalGlassMode.current == GlassMode.Blur) {
                rememberLayerBackdrop()
            } else {
                null
            }
            val sheetFreeze = remember { BackdropFreezeState() }
            SideEffect {
                sheetFreeze.frozen = entryAnimating || dismissing || abs(dragDeltaY) > 0.5f
            }
            Box(
                Modifier
                    .align(Alignment.Center)
                    .padding(top = statusTopDp + 16.dp, bottom = navBottomDp + 16.dp)
                    .width(cardWidth)
                    .height(cardHeight)
                    .graphicsLayer { translationY = animOffsetY.value + dragDeltaY }
                    .iosDropShadow(
                        shape = cardShape,
                        radius = if (dark) 26.dp else 24.dp,
                        offsetY = 10.dp,
                        color = Color.Black.copy(alpha = if (dark) 0.44f else 0.18f),
                        punchOutInterior = false,
                    )
                    .background(sheetBg, cardShape)
                    .border(0.75.dp, rimColor, cardShape)
                    .clip(cardShape)
                    .nestedScroll(tabletNested)
                    // Passive safety net: if a nested scroll or pointer sequence ends/cancels
                    // without delivering `onPreFling` / `onDragStopped`, settle on the next frame
                    // so the card can never stay stranded mid-screen.
                    .pointerInput(Unit) {
                        awaitPointerEventScope {
                            while (true) {
                                val event = awaitPointerEvent(PointerEventPass.Final)
                                val cur = animOffsetY.value + dragDeltaY
                                val stranded = abs(dragDeltaY) > 0.5f || (!entryAnimating && abs(cur) > 0.5f)
                                if (event.changes.none { it.pressed } &&
                                    latestShouldBeOpen &&
                                    !settlingBack &&
                                    stranded
                                ) {
                                    scope.launch {
                                        withFrameNanos { }
                                        val curNow = animOffsetY.value + dragDeltaY
                                        val stillStranded = abs(dragDeltaY) > 0.5f || (!entryAnimating && abs(curNow) > 0.5f)
                                        if (latestShouldBeOpen && !settlingBack && stillStranded) {
                                            latestSettleTablet(0f)
                                        }
                                    }
                                }
                            }
                        }
                    },
            ) {
                // Disjoint Layer-0 backdrop records the sheet's opaque canvas so every `GlassCircleButton`
                // (`[<]`, `[×]`) and `GlassButton` inside the sheet runs the full AGSL Liquid Glass shader
                // with zero cyclic RenderNode self-sampling.
                if (sheetCanvasBackdrop != null) {
                    Box(
                        Modifier
                            .fillMaxSize()
                            .layerBackdrop(sheetCanvasBackdrop)
                            .background(sheetBg),
                    )
                }
                CompositionLocalProvider(
                    LocalWebBackdrop provides sheetCanvasBackdrop,
                    LocalBackdropFreeze provides sheetFreeze,
                    LocalIsSidebarBackdropScope provides false,
                    LocalNestedGlass provides false,
                    LocalSheetHeaderDrag provides tabletHeaderDrag,
                    LocalSheetIsTabletCard provides true,
                    LocalSheetNotifyDismissing provides latestNotifyTabletDismissing,
                ) {
                    Column(Modifier.fillMaxSize()) { content() }
                }
            }
            return@BoxWithConstraints
        }

        val screenH = with(density) { maxHeight.toPx() }
        val statusTop = WindowInsets.statusBars.getTop(density).toFloat()
        val medium = screenH * AAMetrics.sheetMediumFraction
        val large = screenH - statusTop - with(density) { AAMetrics.sheetLargeTopInset.toPx() }
        val effectiveAllowsMedium = allowsMedium && !isLandscapeCompact
        val minOpenHeight = if (effectiveAllowsMedium) medium else large
        val maxOpenHeight = if (allowsLarge || !effectiveAllowsMedium) large else medium * 1.04f
        val targetOpenHeight = if (initialLarge || !effectiveAllowsMedium) large else medium
        val height = remember { Animatable(0f) }
        var dragDeltaH by remember { mutableFloatStateOf(0f) }
        var phoneDismissing by remember { mutableStateOf(false) }
        var phoneSettling by remember { mutableStateOf(false) }
        var phoneEntryAnimating by remember { mutableStateOf(false) }
        var phoneSettleJob by remember { mutableStateOf<Job?>(null) }
        var phoneWasVisible by remember { mutableStateOf(visible) }
        // Lock initial height during entry/exit slide so `initialLarge` sheets (`SettingsSheet`,
        // `DeviceSettingsSheet`) slide purely on GPU `translationY` with ZERO per-frame relayouts
        // or BlurMaskFilter SW mask re-uploads!
        var activeDetentFloor by remember(targetOpenHeight, minOpenHeight) {
            mutableFloatStateOf(targetOpenHeight.coerceAtLeast(minOpenHeight))
        }
        if (visible && !phoneWasVisible) {
            phoneDismissing = false
            phoneSettling = false
            activeDetentFloor = targetOpenHeight.coerceAtLeast(minOpenHeight)
        }
        phoneWasVisible = visible
        val phoneShouldBeOpen = visible && !phoneDismissing
        val latestPhoneOpen by rememberUpdatedState(phoneShouldBeOpen)
        val latestPhoneOnDismiss by rememberUpdatedState(onDismiss)
        val latestOnDetentChanged by rememberUpdatedState(onDetentChanged)
        val scope = rememberCoroutineScope()

        fun cancelPhoneSettle() {
            phoneSettleJob?.cancel()
            phoneSettleJob = null
            phoneSettling = false
        }

        fun notifyPhoneDismissing() {
            cancelPhoneSettle()
            phoneDismissing = true
        }

        fun requestPhoneDismiss() {
            notifyPhoneDismissing()
            latestPhoneOnDismiss()
        }

        BackHandler(enabled = phoneShouldBeOpen) { if (latestDismissible) requestPhoneDismiss() }

        LaunchedEffect(phoneShouldBeOpen, effectiveAllowsMedium) {
            cancelPhoneSettle()
            if (phoneShouldBeOpen) {
                phoneEntryAnimating = true
                try {
                    val startH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                    height.snapTo(startH)
                    dragDeltaH = 0f
                    height.animateTo(targetOpenHeight, spec)
                    activeDetentFloor = minOpenHeight
                } finally {
                    phoneEntryAnimating = false
                }
            } else {
                phoneEntryAnimating = false
                val startH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                // Keep current visual height locked while sliding down so exit is 100% pure GPU translate!
                activeDetentFloor = maxOf(startH, minOpenHeight)
                height.snapTo(startH)
                dragDeltaH = 0f
                try {
                    withTimeoutOrNull(900L) {
                        height.animateTo(0f, spec)
                    }
                } finally {
                    if (!latestPhoneOpen) {
                        shown = false
                        latestOnHidden()
                    }
                }
            }
        }
        fun settle(velocity: Float) {
            if (!latestPhoneOpen) return
            val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
            val rawTarget = SheetDismissPolicy.phoneSettleTargetPx(
                currentHeightPx = curH,
                velocityYPxPerSec = velocity,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = effectiveAllowsMedium,
                allowsLarge = allowsLarge,
            )
            val target = if (!latestDismissible && rawTarget == 0f) {
                if (effectiveAllowsMedium && allowsLarge) {
                    listOf(medium, large).minBy { abs(it - curH) }
                } else {
                    targetOpenHeight
                }
            } else {
                rawTarget
            }
            if (target == 0f) {
                requestPhoneDismiss()
            } else {
                cancelPhoneSettle()
                phoneSettling = true
                phoneSettleJob = scope.launch {
                    try {
                        if (!latestPhoneOpen) return@launch
                        if (effectiveAllowsMedium && allowsLarge) {
                            latestOnDetentChanged?.invoke(abs(target - large) < abs(target - medium))
                        }
                        val startH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                        height.snapTo(startH)
                        dragDeltaH = 0f
                        height.animateTo(target, spec, -velocity)
                    } finally {
                        phoneSettling = false
                    }
                }
            }
        }
        fun isPhoneAtRestDetent(curH: Float): Boolean =
            SheetDismissPolicy.phoneAtRestDetent(
                heightPx = curH,
                mediumPx = medium,
                largePx = large,
                effectiveAllowsMedium = effectiveAllowsMedium,
                allowsLarge = allowsLarge,
            )

        val latestPhoneSettle by rememberUpdatedState(::settle)
        val latestPhoneAtRest by rememberUpdatedState(::isPhoneAtRestDetent)
        val latestNotifyPhoneDismissing by rememberUpdatedState(::notifyPhoneDismissing)
        val latestMaxOpenHeight by rememberUpdatedState(maxOpenHeight)
        val latestMinOpenHeight by rememberUpdatedState(minOpenHeight)

        val drag = rememberDraggableState { delta ->
            if (!latestPhoneOpen) return@rememberDraggableState
            cancelPhoneSettle()
            if (phoneEntryAnimating) {
                val curVisual = height.value + dragDeltaH
                phoneEntryAnimating = false
                scope.launch {
                    if (latestPhoneOpen) height.stop()
                }
                dragDeltaH = curVisual - height.value
            }
            activeDetentFloor = latestMinOpenHeight
            val cur = height.value + dragDeltaH
            val next = (cur - delta).coerceIn(0f, latestMaxOpenHeight)
            dragDeltaH = next - height.value
        }
        val headerDragController = remember(drag) {
            SheetHeaderDragController(drag = drag, onDragStopped = { latestPhoneSettle(it) })
        }
        val nested = remember(medium, large, effectiveAllowsMedium, allowsLarge) {
            object : NestedScrollConnection {
                override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                    if (!latestPhoneOpen) return Offset.Zero
                    val cur = height.value + dragDeltaH
                    // Pull up: grow to large before the content scrolls.
                    if (available.y < 0 && allowsLarge && cur < large - 0.5f) {
                        cancelPhoneSettle()
                        activeDetentFloor = minOpenHeight
                        val next = (cur - available.y).coerceAtMost(large)
                        dragDeltaH = next - height.value
                        return Offset(0f, -(next - cur))
                    }
                    return Offset.Zero
                }
                override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                    if (!latestPhoneOpen) return Offset.Zero
                    // Content at its top and still pulling down: the sheet follows.
                    if (available.y > 0 && source == NestedScrollSource.UserInput) {
                        cancelPhoneSettle()
                        activeDetentFloor = minOpenHeight
                        val cur = height.value + dragDeltaH
                        val next = (cur - available.y).coerceAtLeast(0f)
                        dragDeltaH = next - height.value
                        return Offset(0f, cur - next)
                    }
                    return Offset.Zero
                }
                override suspend fun onPreFling(available: Velocity): Velocity {
                    if (!latestPhoneOpen) return Velocity.Zero
                    val h = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                    if (!latestPhoneAtRest(h)) {
                        latestPhoneSettle(available.y)
                        return available
                    }
                    return Velocity.Zero
                }
            }
        }
        // Read `height.value + dragDeltaH` strictly inside GPU `graphicsLayer` and `layout` phases
        // so opening, dragging, and closing phone sheets trigger ZERO content recompositions!
        Box(
            Modifier
                .fillMaxSize()
                .graphicsLayer {
                    val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                    val progress = (curH / minOpenHeight.coerceAtLeast(1f)).coerceIn(0f, 1f)
                    val toLarge = if (effectiveAllowsMedium && large > medium) {
                        ((curH - medium) / (large - medium)).coerceIn(0f, 1f)
                    } else {
                        1f
                    }
                    alpha = progress * lerp(0.60f, 1f, toLarge)
                }
                .background(c.sheetScrim)
                .clickable(remember { MutableInteractionSource() }, null) {
                    if (latestDismissible) requestPhoneDismiss()
                },
        )
        val systemPhoneRadii = rememberSystemSheetCornerRadii(isTabletCard = false)
        val shape = remember(systemPhoneRadii) { systemPhoneRadii.toTopOnlyShape() }
        Column(
            Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .graphicsLayer {
                    val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                    val floorH = activeDetentFloor.coerceAtLeast(minOpenHeight)
                    translationY = maxOf(0f, floorH - curH)
                }
                .layout { measurable, constraints ->
                    val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                    val floorH = activeDetentFloor.coerceAtLeast(minOpenHeight)
                    val panelHPx = maxOf(curH, floorH).roundToInt().coerceIn(0, constraints.maxHeight)
                    val placeable = measurable.measure(
                        constraints.copy(minHeight = panelHPx, maxHeight = panelHPx),
                    )
                    layout(placeable.width, panelHPx) {
                        placeable.place(0, 0)
                    }
                }
                .iosDropShadow(
                    shape = shape,
                    radius = if (dark) 20.dp else 18.dp,
                    offsetY = (-3).dp,
                    color = Color.Black.copy(alpha = if (dark) 0.36f else 0.14f),
                    punchOutInterior = false,
                )
                // 1:1 iOS `AppSheetPresentation.swift`: ALWAYS pure monochrome canvas (`#000000` / `#FFFFFF`) at both medium and large detents.
                .background(if (opaqueCanvas) c.background else c.sheetBackgroundOpaque, shape)
                .border(0.75.dp, rimColor, shape)
                // Everything inside stays within the card (pages moving in from the side, scrolled rows).
                .clip(shape)
                .nestedScroll(nested)
                .pointerInput(Unit) {
                    awaitPointerEventScope {
                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Final)
                            val curH = (height.value + dragDeltaH).coerceIn(0f, latestMaxOpenHeight)
                            val stranded = abs(dragDeltaH) > 0.5f || (!phoneEntryAnimating && !latestPhoneAtRest(curH))
                            if (event.changes.none { it.pressed } &&
                                latestPhoneOpen &&
                                !phoneSettling &&
                                stranded
                            ) {
                                scope.launch {
                                    withFrameNanos { }
                                    val hNow = (height.value + dragDeltaH).coerceIn(0f, latestMaxOpenHeight)
                                    val stillStranded = abs(dragDeltaH) > 0.5f || (!phoneEntryAnimating && !latestPhoneAtRest(hNow))
                                    if (latestPhoneOpen && !phoneSettling && stillStranded) {
                                        latestPhoneSettle(0f)
                                    }
                                }
                            }
                        }
                    }
                },
        ) {
            val sheetBg = if (opaqueCanvas) c.background else c.sheetBackgroundOpaque
            val sheetCanvasBackdrop = if (showGrabberHeader && LocalGlassMode.current == GlassMode.Blur) {
                rememberLayerBackdrop()
            } else {
                null
            }
            val sheetFreeze = remember { BackdropFreezeState() }
            SideEffect {
                sheetFreeze.frozen = phoneEntryAnimating || phoneDismissing || abs(dragDeltaH) > 0.5f
            }
            Box(Modifier.fillMaxSize()) {
                // Content NEVER wrapped in `.draggable(...)` so `[<]` and `[×]` receive instant 0ms
                // press animations and never lose clicks to slight vertical finger jitter.
                // Drag-to-dismiss lives cleanly on the centered top grabber strip, header center title bar, and
                // scrolled-to-top `.nestedScroll(nested)`.
                if (showGrabberHeader) {
                    // Disjoint Layer-0 backdrop records the sheet's opaque canvas so every `GlassCircleButton`
                    // (`[<]`, `[×]`) and `GlassButton` inside the sheet runs the full AGSL Liquid Glass shader.
                    if (sheetCanvasBackdrop != null) {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .layerBackdrop(sheetCanvasBackdrop)
                                .background(sheetBg),
                        )
                    }
                    Column(
                        Modifier
                            .fillMaxSize()
                            .padding(bottom = navBottomDp),
                    ) {
                        CompositionLocalProvider(
                            LocalWebBackdrop provides sheetCanvasBackdrop,
                            LocalBackdropFreeze provides sheetFreeze,
                            LocalIsSidebarBackdropScope provides false,
                            LocalNestedGlass provides false,
                            LocalSheetHeaderDrag provides headerDragController,
                            LocalSheetIsTabletCard provides false,
                            LocalSheetNotifyDismissing provides latestNotifyPhoneDismissing,
                        ) {
                            Column(Modifier.fillMaxWidth().weight(1f)) { content() }
                        }
                    }
                    // Centered grabber drag strip leaves 72dp on both sides 100% clear for `[<]` and `[×]`.
                    Box(
                        Modifier
                            .align(Alignment.TopCenter)
                            .fillMaxWidth()
                            .padding(horizontal = 72.dp)
                            .height(AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp)
                            .draggable(drag, Orientation.Vertical, onDragStopped = { latestPhoneSettle(it) }),
                        contentAlignment = Alignment.TopCenter,
                    ) {
                        Box(
                            Modifier
                                .padding(top = AAMetrics.sheetGrabberTop)
                                .width(AAMetrics.sheetGrabberWidth)
                                .height(AAMetrics.sheetGrabberHeight)
                                .background(c.tertiaryLabel, RoundedCornerShape(50)),
                        )
                    }
                } else {
                    // Full-bleed Web panel sheet (1:1 iOS `ConversationPanelSheet`): grabber floats subtly at the very top
                    // over the opaque Web canvas without eating vertical height above Web's tab strip.
                    CompositionLocalProvider(
                        LocalBackdropFreeze provides sheetFreeze,
                        LocalIsSidebarBackdropScope provides false,
                        LocalNestedGlass provides false,
                        LocalSheetHeaderDrag provides headerDragController,
                        LocalSheetIsTabletCard provides false,
                        LocalSheetNotifyDismissing provides latestNotifyPhoneDismissing,
                    ) {
                        Column(Modifier.fillMaxSize()) { content() }
                    }
                    Box(
                        Modifier
                            .align(Alignment.TopCenter)
                            .width(140.dp)
                            .height(26.dp)
                            .draggable(drag, Orientation.Vertical, onDragStopped = { latestPhoneSettle(it) }),
                        contentAlignment = Alignment.TopCenter,
                    ) {
                        Box(
                            Modifier
                                .padding(top = 6.dp)
                                .width(AAMetrics.sheetGrabberWidth)
                                .height(AAMetrics.sheetGrabberHeight)
                                .background(c.tertiaryLabel, RoundedCornerShape(50)),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun sheetHeaderTopInset(): Dp =
    if (LocalSheetIsTabletCard.current) 12.dp else AAMetrics.sheetGrabberTop + AAMetrics.sheetGrabberHeight + 4.dp

/** The sheet's navigation bar (1:1 iOS `SheetCloseToolbar`): trailing close (`xmark`) or leading back (`chevron.backward`), centered headline title. */
@Composable
fun SheetHeader(title: String, back: Boolean = false, onLeading: () -> Unit) {
    val topInset = sheetHeaderTopInset()
    val headerDrag = LocalSheetHeaderDrag.current
    val notifyDismissing = LocalSheetNotifyDismissing.current
    Box(Modifier.fillMaxWidth().padding(top = topInset).height(AAMetrics.sheetHeaderHeight - 15.dp)) {
        // Center title strip owns vertical sheet drag; buttons sit cleanly outside it.
        Box(
            Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .padding(horizontal = 72.dp)
                .height(AAMetrics.toolbarButtonDiameter)
                .sheetHeaderDrag(headerDrag),
            contentAlignment = Alignment.Center,
        ) {
            AAText(title, font = AAFonts.headline, maxLines = 1)
        }
        if (back) {
            Box(
                Modifier
                    .align(Alignment.TopStart)
                    .zIndex(100f)
                    .padding(start = 14.dp)
                    .size(48.dp),
                contentAlignment = Alignment.Center,
            ) {
                GlassCircleButton(
                    "BackChevron",
                    "返回",
                    iconSize = AAMetrics.sheetBackIcon,
                    onClick = onLeading,
                )
            }
        } else {
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .zIndex(100f)
                    .padding(end = 14.dp)
                    .size(48.dp),
                contentAlignment = Alignment.Center,
            ) {
                GlassCircleButton(
                    "X",
                    "关闭",
                    iconSize = AAMetrics.sheetCloseIcon,
                    onClick = {
                        notifyDismissing?.invoke()
                        onLeading()
                    },
                )
            }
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
    val topInset = sheetHeaderTopInset()
    val headerDrag = LocalSheetHeaderDrag.current
    val notifyDismissing = LocalSheetNotifyDismissing.current
    Column(Modifier.fillMaxWidth().padding(top = topInset)) {
        Box(Modifier.fillMaxWidth().height(48.dp)) {
            Box(
                Modifier
                    .align(Alignment.CenterStart)
                    .fillMaxWidth()
                    .padding(end = 72.dp)
                    .height(48.dp)
                    .sheetHeaderDrag(headerDrag),
            )
            if (showCloseButton) {
                Box(
                    Modifier
                        .align(Alignment.CenterEnd)
                        .zIndex(100f)
                        .padding(end = 14.dp)
                        .size(48.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    GlassCircleButton(
                        symbol = "X",
                        label = "关闭",
                        iconSize = AAMetrics.sheetCloseIcon,
                        onClick = {
                            notifyDismissing?.invoke()
                            onClose()
                        },
                    )
                }
            }
        }
        AAText(
            title,
            font = AAFonts.largeTitle,
            weight = 700,
            color = c.label,
            maxLines = 1,
            modifier = Modifier
                .fillMaxWidth()
                .sheetHeaderDrag(headerDrag)
                .padding(start = 20.dp, end = 20.dp, top = 2.dp, bottom = 10.dp),
        )
    }
}

/** Inline pushed subpage header bar inside [AASheetNavStack] (leading `44dp` `[<]`, centered `17sp` title, space reserved on right for pinned `[×]` or custom trailing toolbar actions). */
@Composable
fun SheetSubpageHeader(
    title: String,
    onBack: () -> Unit,
    subtitle: String? = null,
    trailingClearance: Dp = 72.dp,
) {
    val c = AA.colors
    val topInset = sheetHeaderTopInset()
    val headerDrag = LocalSheetHeaderDrag.current
    val asymmetric = trailingClearance > 72.dp
    Box(Modifier.fillMaxWidth().padding(top = topInset).height(48.dp)) {
        Box(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(start = 72.dp, end = trailingClearance)
                .height(48.dp)
                .sheetHeaderDrag(headerDrag),
            contentAlignment = if (asymmetric) Alignment.CenterStart else Alignment.Center,
        ) {
            if (!subtitle.isNullOrBlank()) {
                Column(
                    horizontalAlignment = if (asymmetric) Alignment.Start else Alignment.CenterHorizontally,
                ) {
                    AAText(title, font = AAFonts.headline, color = c.label, maxLines = 1)
                    AAText(subtitle, font = AAFonts.caption2, color = c.secondaryLabel, maxLines = 1)
                }
            } else {
                AAText(title, font = AAFonts.headline, color = c.label, maxLines = 1)
            }
        }
        GlassCircleButton(
            symbol = "BackChevron",
            label = "返回",
            iconSize = AAMetrics.sheetBackIcon,
            modifier = Modifier.align(Alignment.CenterStart).offset(x = 16.dp),
            onClick = onBack,
        )
    }
}

/** Inline root header bar inside [AASheetNavStack] (centered `17sp` title, space reserved on right for pinned `[×]`). */
@Composable
fun SheetInlineRootHeader(title: String) {
    val c = AA.colors
    val topInset = sheetHeaderTopInset()
    val headerDrag = LocalSheetHeaderDrag.current
    Box(Modifier.fillMaxWidth().padding(top = topInset).height(48.dp)) {
        Box(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(horizontal = 72.dp)
                .height(48.dp)
                .sheetHeaderDrag(headerDrag),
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
 * - Keeps the `44.dp` Liquid Glass `[×]` close button cleanly pinned at top-right (`zIndex = 100f`) across pushes & pops.
 */
@Composable
fun <T> AASheetNavStack(
    currentPage: T,
    depth: Int,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    showCloseButton: Boolean = true,
    trailingContent: (@Composable () -> Unit)? = null,
    pageContent: @Composable (T) -> Unit,
) {
    val c = AA.colors
    val slideSpring = iosSpring<IntOffset>(
        response = AAMotion.navStackSpring.response,
        dampingRatio = AAMotion.navStackSpring.dampingRatio,
        visibilityThreshold = IntOffset(1, 1),
    )
    val fadeSpec = AAMotion.iosTween<Float>(200)

    val navContentBackdrop = if (LocalGlassMode.current == GlassMode.Blur) rememberLayerBackdrop() else null
    val sheetFreeze = LocalBackdropFreeze.current

    Box(modifier.fillMaxSize()) {
        AnimatedContent(
            targetState = Pair(depth, currentPage),
            modifier = Modifier
                .fillMaxSize()
                .let { if (navContentBackdrop != null) it.layerBackdrop(navContentBackdrop) else it },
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

        // Pinned top-right `44.dp` Liquid Glass `[×]` (or custom page actions) stays rock-solid above pushed/popped pages
        // and live-refracts the sliding `AnimatedContent` stack via `navContentBackdrop`.
        if (trailingContent != null || showCloseButton) {
            val topInset = sheetHeaderTopInset()
            val notifyDismissing = LocalSheetNotifyDismissing.current
            CompositionLocalProvider(
                LocalWebBackdrop provides (navContentBackdrop ?: LocalWebBackdrop.current),
                LocalBackdropFreeze provides sheetFreeze,
            ) {
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .zIndex(100f)
                        .padding(top = topInset, end = 16.dp)
                        .height(48.dp),
                    contentAlignment = Alignment.CenterEnd,
                ) {
                    if (trailingContent != null) {
                        trailingContent()
                    } else {
                        GlassCircleButton(
                            symbol = "X",
                            label = "关闭",
                            iconSize = AAMetrics.sheetCloseIcon,
                            onClick = {
                                notifyDismissing?.invoke()
                                onClose()
                            },
                        )
                    }
                }
            }
        }
    }
}

@Suppress("unused")
private val unusedSize = Modifier.size(0.dp)

@Suppress("unused")
private fun lerpDp(a: Dp, b: Dp, t: Float) = Dp(lerp(a.value, b.value, t))
