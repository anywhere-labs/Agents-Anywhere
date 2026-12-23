package dev.anywherelabs.uikit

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
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.clickable
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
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
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.offset
import androidx.compose.ui.util.lerp
import androidx.compose.ui.zIndex
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Allowed vertical resting stops for a phone [ModalSheet].
 * Modeled as a `sealed interface` so future custom height/fraction/content detents can be added
 * without breaking existing callers.
 */
@Immutable
sealed interface SheetDetent {
    /** Standard half-height detached floating card on portrait phones (~52% height, 8dp 3-side margin). */
    data object Medium : SheetDetent

    /** Full-height sheet reaching `statusBar + 14dp` with flush edges. */
    data object Large : SheetDetent
}

/**
 * Device-adaptive presentation style for [ModalSheet], completely orthogonal to [SheetState.detents].
 */
enum class SheetPresentation {
    /** Window-geometry adaptive: phone `< 600dp` -> BottomSheet, `600..839dp` -> compact Form card, `>= 840dp` -> wide Page card. */
    Automatic,

    /** Centered compact modal card on tablets (`<= 660×740dp`); bottom sheet on compact phones. */
    Form,

    /** Centered wide workspace/settings modal card on tablets (`<= 980×920dp`); bottom sheet on compact phones. */
    Page,

    /** Always bottom-attached sheet even on large tablets / foldables. */
    BottomSheet,
}

internal enum class ResolvedSheetPresentation {
    BottomSheet,
    TabletForm,
    TabletPage,
}

/** Pure JVM-testable presentation policy (decoupled from detents). */
internal object SheetPresentationPolicy {
    const val TABLET_MIN_WIDTH_DP: Float = 600f
    const val WIDE_PAGE_MIN_WIDTH_DP: Float = 840f

    fun resolve(
        presentation: SheetPresentation,
        maxWidthDp: Float,
    ): ResolvedSheetPresentation {
        if (presentation == SheetPresentation.BottomSheet || maxWidthDp < TABLET_MIN_WIDTH_DP) {
            return ResolvedSheetPresentation.BottomSheet
        }
        return when (presentation) {
            SheetPresentation.Form -> ResolvedSheetPresentation.TabletForm
            SheetPresentation.Page -> ResolvedSheetPresentation.TabletPage
            SheetPresentation.Automatic -> if (maxWidthDp >= WIDE_PAGE_MIN_WIDTH_DP) {
                ResolvedSheetPresentation.TabletPage
            } else {
                ResolvedSheetPresentation.TabletForm
            }
            SheetPresentation.BottomSheet -> ResolvedSheetPresentation.BottomSheet
        }
    }

    fun defaultInitialDetent(detents: Set<SheetDetent>): SheetDetent {
        require(detents.isNotEmpty()) { "ModalSheet requires at least one SheetDetent in `detents`." }
        return if (SheetDetent.Medium in detents) SheetDetent.Medium else detents.first()
    }
}

/**
 * State holder for [ModalSheet] exposing current/target detents, animation state, and programmatic
 * detent transitions (`animateTo`, `expand`, `collapseToMedium`).
 */
@Stable
interface SheetState {
    val detents: Set<SheetDetent>
    val initialDetent: SheetDetent
    val currentDetent: SheetDetent
    val targetDetent: SheetDetent
    val isAnimating: Boolean

    suspend fun animateTo(detent: SheetDetent)
    suspend fun expand()
    suspend fun collapseToMedium()
}

@Stable
internal class SheetStateImpl(
    override val detents: Set<SheetDetent>,
    initialDetent: SheetDetent,
) : SheetState {
    init {
        require(detents.isNotEmpty()) { "SheetState requires at least one SheetDetent in `detents`." }
        require(initialDetent in detents) {
            "SheetState initialDetent ($initialDetent) must be contained in detents ($detents)."
        }
    }

    override var initialDetent: SheetDetent by mutableStateOf(initialDetent)
        internal set
    override var currentDetent: SheetDetent by mutableStateOf(initialDetent)
        internal set
    override var targetDetent: SheetDetent by mutableStateOf(initialDetent)
        internal set
    override var isAnimating: Boolean by mutableStateOf(false)
        internal set

    internal var animateToHandler: (suspend (SheetDetent) -> Unit)? = null

    override suspend fun animateTo(detent: SheetDetent) {
        require(detent in detents) {
            "Cannot animate SheetState to $detent because it is not in detents ($detents)."
        }
        targetDetent = detent
        val handler = animateToHandler
        if (handler != null) {
            handler(detent)
        } else {
            currentDetent = detent
        }
    }

    override suspend fun expand() {
        if (SheetDetent.Large in detents) {
            animateTo(SheetDetent.Large)
        }
    }

    override suspend fun collapseToMedium() {
        if (SheetDetent.Medium in detents) {
            animateTo(SheetDetent.Medium)
        }
    }

    internal fun syncSettled(detent: SheetDetent) {
        currentDetent = detent
        targetDetent = detent
        isAnimating = false
    }
}

/**
 * Remembers a validated [SheetState] for [ModalSheet].
 * Checks non-empty [detents] before resolving [initialDetent] and guarantees [initialDetent] ∈ [detents].
 */
@Composable
fun rememberSheetState(
    detents: Set<SheetDetent> = setOf(SheetDetent.Medium, SheetDetent.Large),
    initialDetent: SheetDetent = SheetPresentationPolicy.defaultInitialDetent(detents),
): SheetState {
    require(detents.isNotEmpty()) { "rememberSheetState requires non-empty detents." }
    require(initialDetent in detents) {
        "rememberSheetState initialDetent ($initialDetent) must be in detents ($detents)."
    }
    val state = remember(detents) {
        SheetStateImpl(detents = detents, initialDetent = initialDetent)
    }
    SideEffect {
        state.initialDetent = initialDetent
    }
    return state
}

/** Pure, unit-testable detent & dismissal decision rules shared by tablet and phone [ModalSheetOverlay]. */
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
 * Pure GPU geometry for phone `.medium` detached floating sheets ↔ `.large` full-bleed sheets
 * calibrated against iOS 27.2 (`swift-medium` / `swift-large` / `se/effective-medium`):
 * - In `.medium` (`floatProgress = 1`): uniform scale `s = (W - 2g) / W` around bottom-center pivot
 *   with `g = 8dp` gap on left, right, and bottom edges and rounded bottom corners concentric with
 *   the physical display bezel (`max(displayBottomR - 8dp, 20dp)`).
 * - In `.large` (`floatProgress = 0`): `g = 0`, `scale = 1.0`, bottom corners `0dp`, flush on 3 sides.
 * - Continuously interpolates with finger drag between `.medium` and `.large`, while locking visual
 *   float state via `panelH = maxOf(currentHeightPx, floorHeightPx)` during entry/exit slide-outs.
 */
@Immutable
internal data class SheetFloatingGeometry(
    val floatProgress: Float,
    val floatingMarginPx: Float,
    val scale: Float,
    val bottomStartCornerDp: Dp,
    val bottomEndCornerDp: Dp,
    val translationYPx: Float,
    val shadowOffsetYPx: Float,
)

internal object SheetFloatingPolicy {
    fun compute(
        currentHeightPx: Float,
        floorHeightPx: Float,
        mediumPx: Float,
        largePx: Float,
        availableWidthPx: Float,
        effectiveAllowsMedium: Boolean,
        allowsLarge: Boolean,
        mediumMarginPx: Float,
        mediumBottomStartDp: Dp,
        mediumBottomEndDp: Dp,
        largeShadowOffsetYPx: Float = 0f,
    ): SheetFloatingGeometry {
        val panelH = maxOf(currentHeightPx, floorHeightPx)
        val floatProgress = when {
            !effectiveAllowsMedium -> 0f
            !allowsLarge -> 1f
            largePx > mediumPx + 0.5f -> 1f - ((panelH - mediumPx) / (largePx - mediumPx)).coerceIn(0f, 1f)
            else -> 1f
        }
        val gPx = (mediumMarginPx * floatProgress).coerceAtLeast(0f)
        val safeW = availableWidthPx.coerceAtLeast(1f)
        val scale = if (gPx > 0f) ((safeW - 2f * gPx) / safeW).coerceIn(0.85f, 1f) else 1f
        val underFloor = maxOf(0f, floorHeightPx - currentHeightPx)
        val dismissExtra = if (floorHeightPx > 0.5f && gPx > 0f) {
            maxOf(0f, floorHeightPx * scale + gPx - floorHeightPx) * (underFloor / floorHeightPx)
        } else {
            0f
        }
        val translationYPx = underFloor + dismissExtra - gPx
        return SheetFloatingGeometry(
            floatProgress = floatProgress,
            floatingMarginPx = gPx,
            scale = scale,
            bottomStartCornerDp = mediumBottomStartDp * floatProgress,
            bottomEndCornerDp = mediumBottomEndDp * floatProgress,
            translationYPx = translationYPx,
            shadowOffsetYPx = lerp(largeShadowOffsetYPx, 0f, floatProgress),
        )
    }
}

private class DynamicSheetShapeCache(
    val topStart: Dp,
    val topEnd: Dp,
    val mediumBottomEnd: Dp,
    val mediumBottomStart: Dp,
) {
    val largeShape: Shape = continuousRect(topStart, topEnd, 0.dp, 0.dp)
    val mediumShape: Shape = continuousRect(topStart, topEnd, mediumBottomEnd, mediumBottomStart)
    private var lastProgress: Float = -1f
    private var lastShape: Shape = largeShape

    private var cachedOutlineShape: Shape? = null
    private var cachedOutlineSize: Size = Size.Unspecified
    private var cachedOutlineDir: LayoutDirection? = null
    private var cachedOutline: Outline? = null

    fun shapeFor(floatProgress: Float): Shape {
        val p = floatProgress.coerceIn(0f, 1f)
        if (p <= 0.001f) return largeShape
        if (p >= 0.999f) return mediumShape
        if (abs(p - lastProgress) < 0.001f) return lastShape
        lastProgress = p
        lastShape = continuousRect(
            topStart = topStart,
            topEnd = topEnd,
            bottomEnd = mediumBottomEnd * p,
            bottomStart = mediumBottomStart * p,
        )
        return lastShape
    }

    fun outlineFor(
        shape: Shape,
        size: Size,
        layoutDirection: LayoutDirection,
        density: Density,
    ): Outline {
        val existing = cachedOutline
        if (existing != null &&
            cachedOutlineShape === shape &&
            cachedOutlineDir == layoutDirection &&
            abs(cachedOutlineSize.width - size.width) < 0.25f &&
            abs(cachedOutlineSize.height - size.height) < 0.25f
        ) {
            return existing
        }
        val built = shape.createOutline(size, layoutDirection, density)
        cachedOutlineShape = shape
        cachedOutlineSize = size
        cachedOutlineDir = layoutDirection
        cachedOutline = built
        return built
    }
}

/**
 * Concentric top-corner button layout metrics calibrated to iOS 27.2:
 * - Phone (`R = 38dp`, `D = 44dp`): `16dp` side/top margin (`buttonRowTopInset = 14dp`), exact
 *   concentric button center `(38, 38)`.
 * - Tablet floating card (`R = 32dp`, `D = 44dp`): `10dp` side/top margin (`buttonRowTopInset = 8dp`),
 *   exact concentric button center `(32, 32)`.
 * - When a custom corner radius is too small to fit the button concentrically (`R - buttonRadius < fallback`),
 *   margins fall back cleanly to the resting baseline (`16dp` phone / `10dp` tablet).
 */
@Immutable
data class SheetCornerMetrics(
    val topStartCornerRadius: Dp,
    val topEndCornerRadius: Dp,
    val startInset: Dp,
    val endInset: Dp,
    val topInset: Dp,
    val buttonRowTopInset: Dp,
    val startClearance: Dp,
    val endClearance: Dp,
) {
    companion object {
        val DefaultPhone: SheetCornerMetrics = compute(
            topStartCornerRadius = UIKitMetrics.sheetPhoneCornerRadius,
            topEndCornerRadius = UIKitMetrics.sheetPhoneCornerRadius,
            isTabletCard = false,
        )

        val DefaultTablet: SheetCornerMetrics = compute(
            topStartCornerRadius = UIKitMetrics.sheetTabletCornerRadius,
            topEndCornerRadius = UIKitMetrics.sheetTabletCornerRadius,
            isTabletCard = true,
        )

        fun compute(
            topStartCornerRadius: Dp,
            topEndCornerRadius: Dp,
            isTabletCard: Boolean,
            buttonDiameter: Dp = UIKitMetrics.toolbarButtonDiameter,
        ): SheetCornerMetrics {
            val buttonRadius = buttonDiameter * 0.5f
            val minSideInset = if (isTabletCard) UIKitMetrics.sheetTabletButtonInset else UIKitMetrics.sheetPhoneButtonInset
            val minTopInset = if (isTabletCard) UIKitMetrics.sheetTabletButtonInset else UIKitMetrics.sheetPhoneButtonInset
            val startInset = (topStartCornerRadius - buttonRadius).coerceAtLeast(minSideInset)
            val endInset = (topEndCornerRadius - buttonRadius).coerceAtLeast(minSideInset)
            val dominantCorner = maxOf(topStartCornerRadius, topEndCornerRadius)
            val topInset = (dominantCorner - buttonRadius).coerceAtLeast(minTopInset)
            val rowExtraHalf = ((48.dp - buttonDiameter) * 0.5f).coerceAtLeast(0.dp)
            val buttonRowTopInset = (topInset - rowExtraHalf).coerceAtLeast(0.dp)
            val titleGap = 12.dp
            return SheetCornerMetrics(
                topStartCornerRadius = topStartCornerRadius,
                topEndCornerRadius = topEndCornerRadius,
                startInset = startInset,
                endInset = endInset,
                topInset = topInset,
                buttonRowTopInset = buttonRowTopInset,
                startClearance = startInset + buttonDiameter + titleGap,
                endClearance = endInset + buttonDiameter + titleGap,
            )
        }
    }
}

val LocalSheetCornerMetrics = staticCompositionLocalOf { SheetCornerMetrics.DefaultPhone }
/**
 * Immediate overlay-level dismiss notifier invoked by `[×]` close buttons alongside their caller
 * `onClose`/`onDismiss` callback so in-flight drag/settle coroutines are cancelled on frame 0 and
 * the sheet begins closing immediately without waiting for any parent recomposition race.
 */
val LocalSheetNotifyDismissing = staticCompositionLocalOf<(() -> Unit)?> { null }

private fun Modifier.sheetHeaderDrag(controller: SheetHeaderDragController?): Modifier =
    if (controller == null) this
    else draggable(controller.drag, Orientation.Vertical, onDragStopped = { controller.onDragStopped(it) })

/**
 * Root-level overlay portal for [ModalSheet]: lets sheets invoked anywhere in the tree (e.g. inside
 * bottom-aligned `Composer` or `QueuedMessageBar` columns) render at full-screen root z-order
 * without expanding or displacing their caller's layout bounds.
 */
internal class SheetPortalEntry(
    val id: Long,
    visible: Boolean,
    onDismiss: () -> Unit,
    state: SheetState,
    presentation: SheetPresentation,
    opaqueCanvas: Boolean,
    showGrabber: Boolean,
    dismissible: Boolean,
    onDetentChanged: ((SheetDetent) -> Unit)?,
    content: @Composable ColumnScope.() -> Unit,
) {
    var visible by mutableStateOf(visible)
    var onDismiss by mutableStateOf(onDismiss)
    var state by mutableStateOf(state)
    var presentation by mutableStateOf(presentation)
    var opaqueCanvas by mutableStateOf(opaqueCanvas)
    var showGrabber by mutableStateOf(showGrabber)
    var dismissible by mutableStateOf(dismissible)
    var onDetentChanged by mutableStateOf(onDetentChanged)
    var content by mutableStateOf(content)
}

class SheetPortalState {
    internal val entries = mutableStateListOf<SheetPortalEntry>()
    private var nextId = 1L

    internal fun nextEntryId(): Long = nextId++

    internal fun contains(id: Long): Boolean = entries.any { it.id == id }

    internal fun add(entry: SheetPortalEntry) {
        if (entries.none { it.id == entry.id }) entries.add(entry)
    }

    internal fun remove(id: Long) {
        entries.removeAll { it.id == id }
    }
}

/**
 * Plain non-Snapshot bookkeeping for [ModalSheetOverlay] motion lifecycle: keeping transient
 * entry/settle/velocity flags out of `mutableStateOf` ensures starting or ending the open/close
 * spring NEVER triggers an extra composition pass of the sheet subtree.
 */
private class SheetMotionFlags(var wasVisible: Boolean) {
    var entryAnimating: Boolean = false
    var settling: Boolean = false
    var settleJob: Job? = null
    var pendingExitVelocity: Float = 0f
}

val LocalSheetPortal = staticCompositionLocalOf<SheetPortalState?> { null }

/**
 * Root-level portal for floating Liquid Glass modal alerts, keeping every dialog strictly outside
 * root backdrop capture layers (zero cyclic RenderNode self-sampling and never clipped to narrow panes).
 */
internal class ModalPortalEntry(
    val id: Long,
    content: @Composable () -> Unit,
) {
    var content by mutableStateOf(content)
}

class ModalPortalState {
    internal val entries = mutableStateListOf<ModalPortalEntry>()
    private var nextId = 1L

    internal fun nextEntryId(): Long = nextId++

    internal fun add(entry: ModalPortalEntry) {
        if (entries.none { it.id == entry.id }) entries.add(entry)
    }

    internal fun remove(id: Long) {
        entries.removeAll { it.id == id }
    }
}

val LocalModalPortal = staticCompositionLocalOf<ModalPortalState?> { null }

@Composable
fun ModalPortal(content: @Composable () -> Unit) {
    val portal = LocalModalPortal.current
    if (portal != null) {
        val entry = remember(portal) { ModalPortalEntry(portal.nextEntryId(), content) }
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
fun ModalPortalHost(portal: ModalPortalState) {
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
fun SheetPortalHost(portal: SheetPortalState) {
    if (portal.entries.isEmpty()) return
    Box(Modifier.fillMaxSize()) {
        for (entry in portal.entries) {
            key(entry.id) {
                ModalSheetOverlay(
                    visible = entry.visible,
                    onDismiss = entry.onDismiss,
                    state = entry.state,
                    presentation = entry.presentation,
                    opaqueCanvas = entry.opaqueCanvas,
                    showGrabber = entry.showGrabber,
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
 * Layer-1 iOS 26 style sheet matching `AppSheetPresentation.swift`:
 * - Decouples allowed height stops ([SheetState.detents]), initial/programmatic detent ([SheetState]),
 *   and window-adaptive device presentation ([SheetPresentation]).
 * - Automatically portals to [UIKitRoot]'s [SheetPortalHost], isolates keyboard/TalkBack focus to
 *   the top-most modal layer, and freezes underlying workspace rendering cleanly.
 */
@Composable
fun ModalSheet(
    visible: Boolean,
    onDismiss: () -> Unit,
    state: SheetState = rememberSheetState(),
    presentation: SheetPresentation = SheetPresentation.Automatic,
    opaqueCanvas: Boolean = false,
    showGrabber: Boolean = true,
    dismissible: Boolean = true,
    onDetentChanged: ((SheetDetent) -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val portal = LocalSheetPortal.current
    if (portal != null) {
        val entry = remember(portal) {
            SheetPortalEntry(
                id = portal.nextEntryId(),
                visible = visible,
                onDismiss = onDismiss,
                state = state,
                presentation = presentation,
                opaqueCanvas = opaqueCanvas,
                showGrabber = showGrabber,
                dismissible = dismissible,
                onDetentChanged = onDetentChanged,
                content = content,
            )
        }
        SideEffect {
            if (visible || portal.contains(entry.id)) {
                entry.visible = visible
                entry.onDismiss = onDismiss
                entry.state = state
                entry.presentation = presentation
                entry.opaqueCanvas = opaqueCanvas
                entry.showGrabber = showGrabber
                entry.dismissible = dismissible
                entry.onDetentChanged = onDetentChanged
                entry.content = content
                if (visible) portal.add(entry)
            }
        }
        DisposableEffect(portal, entry.id) {
            onDispose { portal.remove(entry.id) }
        }
        return
    }
    ModalSheetOverlay(
        visible = visible,
        onDismiss = onDismiss,
        state = state,
        presentation = presentation,
        opaqueCanvas = opaqueCanvas,
        showGrabber = showGrabber,
        dismissible = dismissible,
        onDetentChanged = onDetentChanged,
        onHidden = {},
        content = content,
    )
}

@Composable
private fun ModalSheetOverlay(
    visible: Boolean,
    onDismiss: () -> Unit,
    state: SheetState,
    presentation: SheetPresentation,
    opaqueCanvas: Boolean,
    showGrabber: Boolean,
    dismissible: Boolean,
    onDetentChanged: ((SheetDetent) -> Unit)?,
    onHidden: () -> Unit,
    content: @Composable ColumnScope.() -> Unit,
) {
    val sheetStateImpl = state as? SheetStateImpl
    val allowsLarge = SheetDetent.Large in state.detents
    val allowsMedium = SheetDetent.Medium in state.detents
    val initialLarge = state.initialDetent == SheetDetent.Large

    var shown by remember { mutableStateOf(false) }
    val latestOnHidden by rememberUpdatedState(onHidden)
    if (visible) shown = true
    LaunchedEffect(visible, shown) {
        if (!visible && !shown) {
            latestOnHidden()
        }
    }
    if (!shown) return
    RegisterModalOverlay(occludesWorkspace = true, requestsBackdrop = false)
    ModalFocusLayer(active = visible) {
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val density = LocalDensity.current
        val c = UIKit.colors
        val dark = LocalDark.current
        val rimColor = if (dark) Color.White.copy(alpha = 0.14f) else Color.Black.copy(alpha = 0.08f)
        val resolvedPresentation = SheetPresentationPolicy.resolve(presentation, maxWidth.value)
        val isTabletCard = resolvedPresentation != ResolvedSheetPresentation.BottomSheet
        val isLandscapeCompact = maxHeight < 500.dp
        val statusTopDp = with(density) { WindowInsets.statusBars.getTop(density).toDp() }
        val navBottomDp = rememberRestingBottomSafeInset()
        val reducedMotion = LocalReducedMotion.current
        val presentSpec = iosSpring<Float>(UIKitMotion.sheetPresentSpring.response, UIKitMotion.sheetPresentSpring.dampingRatio, 0.5f)
        val dismissSpec = iosSpring<Float>(UIKitMotion.sheetDismissSpring.response, UIKitMotion.sheetDismissSpring.dampingRatio, 0.5f)
        val reducedFadeSpec = UIKitMotion.iosTween<Float>(UIKitMotion.reducedMotionFadeMs)

        val latestDismissible by rememberUpdatedState(dismissible)
        // 1:1 iPadOS `UIModalPresentationPageSheet` / `FormSheet`:
        // centered floating rounded card that SLIDES UP FROM THE BOTTOM (and dismisses back down
        // off the bottom — including interactive swipe-down from header or scrolled-to-top content).
        if (isTabletCard) {
            val systemCardRadii = rememberSystemSheetCornerRadii(isTabletCard = true)
            val cardShape = remember(systemCardRadii) { systemCardRadii.toShape() }
            val tabletCornerMetrics = remember(systemCardRadii) {
                SheetCornerMetrics.compute(
                    topStartCornerRadius = systemCardRadii.topStart,
                    topEndCornerRadius = systemCardRadii.topEnd,
                    isTabletCard = true,
                )
            }
            val isWideSheet = resolvedPresentation == ResolvedSheetPresentation.TabletPage
            val safeW = (maxWidth - 64.dp).coerceAtLeast(360.dp)
            val safeH = (maxHeight - statusTopDp - navBottomDp - 32.dp).coerceAtLeast(360.dp)
            // Generous tablet presentation: wide Page sheets scale up to 980dp × 920dp;
            // compact Form sheets cap at 660dp × 740dp.
            val cardWidth = if (isWideSheet) safeW.coerceAtMost(980.dp) else safeW.coerceAtMost(660.dp)
            val cardHeight = if (isWideSheet) safeH.coerceAtMost(920.dp) else (safeH * 0.88f).coerceAtMost(740.dp)
            val cardHeightPx = with(density) { cardHeight.toPx() }.coerceAtLeast(1f)
            val offscreenY = with(density) { ((maxHeight + cardHeight) * 0.5f + 32.dp).toPx() }.coerceAtLeast(1f)
            val maxRubberBandUpPx = with(density) { 36.dp.toPx() }
            val flickVelocityPx = with(density) { 1100.dp.toPx() }

            // Separate synchronous `dragDeltaY` from spring `animOffsetY` so pointer/nested-scroll
            // moves NEVER launch racing `snapTo()` coroutines that could cancel the exit `animateTo()`.
            val animOffsetY = remember { Animatable(if (reducedMotion) 0f else offscreenY) }
            val tabletFadeAlpha = remember { Animatable(if (reducedMotion) 0f else 1f) }
            var dragDeltaY by remember { mutableFloatStateOf(0f) }
            var dismissing by remember { mutableStateOf(false) }
            val tabletMotion = remember { SheetMotionFlags(wasVisible = visible) }
            val tabletSurfaceState = remember {
                MutableSurfaceState(
                    initialOwnPhase = if (!reducedMotion && visible) SurfacePhase.Transitioning else SurfacePhase.Active,
                    parent = null,
                )
            }
            if (visible && !tabletMotion.wasVisible) {
                dismissing = false
                tabletMotion.settling = false
            }
            tabletMotion.wasVisible = visible

            val shouldBeOpen = visible && !dismissing
            val latestShouldBeOpen by rememberUpdatedState(shouldBeOpen)
            val latestOnDismiss by rememberUpdatedState(onDismiss)
            val scope = rememberCoroutineScope()

            fun syncTabletSurface() {
                val transitioning = tabletMotion.entryAnimating || dismissing || abs(dragDeltaY) > 0.5f
                tabletSurfaceState.ownPhase = if (transitioning) SurfacePhase.Transitioning else SurfacePhase.Active
            }

            fun cancelTabletSettle() {
                tabletMotion.settleJob?.cancel()
                tabletMotion.settleJob = null
                tabletMotion.settling = false
            }

            fun notifyTabletDismissing() {
                cancelTabletSettle()
                dismissing = true
                syncTabletSurface()
            }

            fun requestTabletDismiss() {
                notifyTabletDismissing()
                latestOnDismiss()
            }

            BackHandler(enabled = shouldBeOpen) { if (latestDismissible) requestTabletDismiss() }

            LaunchedEffect(shouldBeOpen) {
                cancelTabletSettle()
                if (shouldBeOpen) {
                    tabletMotion.pendingExitVelocity = 0f
                    tabletMotion.entryAnimating = true
                    syncTabletSurface()
                    try {
                        if (reducedMotion) {
                            animOffsetY.snapTo(0f)
                            dragDeltaY = 0f
                            tabletFadeAlpha.animateTo(1f, reducedFadeSpec)
                        } else {
                            tabletFadeAlpha.snapTo(1f)
                            val startY = (animOffsetY.value + dragDeltaY).coerceAtMost(offscreenY)
                            animOffsetY.snapTo(startY)
                            dragDeltaY = 0f
                            if (abs(startY - offscreenY) <= 1f) {
                                // Commit initial sheet composition, layout, and RenderNode upload offscreen
                                // before starting the spring clock so Frame 0 never drops or jumps.
                                withFrameNanos { }
                                withFrameNanos { }
                            }
                            animOffsetY.animateTo(0f, presentSpec)
                        }
                    } finally {
                        tabletMotion.entryAnimating = false
                        syncTabletSurface()
                    }
                } else {
                    tabletMotion.entryAnimating = false
                    syncTabletSurface()
                    val startY = (animOffsetY.value + dragDeltaY).coerceIn(0f, offscreenY)
                    val v = tabletMotion.pendingExitVelocity
                    tabletMotion.pendingExitVelocity = 0f
                    animOffsetY.snapTo(startY)
                    dragDeltaY = 0f
                    try {
                        if (reducedMotion && abs(startY) < 1f && v == 0f) {
                            withTimeoutOrNull(400L) {
                                tabletFadeAlpha.animateTo(0f, reducedFadeSpec)
                            }
                        } else {
                            withTimeoutOrNull(1200L) {
                                animOffsetY.animateTo(offscreenY, dismissSpec, initialVelocity = v)
                            }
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
                if (tabletMotion.entryAnimating) {
                    val curVisual = animOffsetY.value + dragDeltaY
                    tabletMotion.entryAnimating = false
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
                syncTabletSurface()
                return next - cur
            }

            fun settleTablet(velocityPxPerSec: Float) {
                if (!latestShouldBeOpen) return
                val currentY = animOffsetY.value + dragDeltaY
                if (latestDismissible && SheetDismissPolicy.tabletShouldDismiss(currentY, velocityPxPerSec, cardHeightPx, flickVelocityPx)) {
                    tabletMotion.pendingExitVelocity = velocityPxPerSec.coerceAtLeast(0f)
                    requestTabletDismiss()
                } else {
                    cancelTabletSettle()
                    tabletMotion.settling = true
                    tabletMotion.settleJob = scope.launch {
                        try {
                            if (!latestShouldBeOpen) return@launch
                            val startY = animOffsetY.value + dragDeltaY
                            animOffsetY.snapTo(startY)
                            dragDeltaY = 0f
                            syncTabletSurface()
                            animOffsetY.animateTo(0f, presentSpec, initialVelocity = velocityPxPerSec)
                        } finally {
                            tabletMotion.settling = false
                            syncTabletSurface()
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
                            syncTabletSurface()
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
                            syncTabletSurface()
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
                        alpha = p * 0.85f * tabletFadeAlpha.value
                    }
                    .background(c.sheetScrim)
                    .clickable(remember { MutableInteractionSource() }, null) {
                        if (latestDismissible) requestTabletDismiss()
                    },
            )
            val sheetBg = if (opaqueCanvas) c.background else c.sheetBackgroundOpaque
            Box(
                Modifier
                    .align(Alignment.Center)
                    .padding(top = statusTopDp + 16.dp, bottom = navBottomDp + 16.dp)
                    .width(cardWidth)
                    .height(cardHeight)
                    .graphicsLayer {
                        translationY = animOffsetY.value + dragDeltaY
                        alpha = tabletFadeAlpha.value
                        shape = cardShape
                        clip = true
                    }
                    .background(sheetBg, cardShape)
                    .border(0.75.dp, rimColor, cardShape)
                    .nestedScroll(tabletNested)
                    // Passive safety net: if a nested scroll or pointer sequence ends/cancels
                    // without delivering `onPreFling` / `onDragStopped`, settle on the next frame
                    // so the card can never stay stranded mid-screen.
                    .pointerInput(Unit) {
                        awaitPointerEventScope {
                            while (true) {
                                val event = awaitPointerEvent(PointerEventPass.Final)
                                val cur = animOffsetY.value + dragDeltaY
                                val stranded = abs(dragDeltaY) > 0.5f || (!tabletMotion.entryAnimating && abs(cur) > 0.5f)
                                if (event.changes.none { it.pressed } &&
                                    latestShouldBeOpen &&
                                    !tabletMotion.settling &&
                                    stranded
                                ) {
                                    scope.launch {
                                        withFrameNanos { }
                                        val curNow = animOffsetY.value + dragDeltaY
                                        val stillStranded = abs(dragDeltaY) > 0.5f || (!tabletMotion.entryAnimating && abs(curNow) > 0.5f)
                                        if (latestShouldBeOpen && !tabletMotion.settling && stillStranded) {
                                            latestSettleTablet(0f)
                                        }
                                    }
                                }
                            }
                        }
                    },
            ) {
                // Provide detached `SurfaceState` + `LocalGlassStageEnv = null` so controls over the
                // uniform opaque sheet canvas use the 0-FBO analytical Static path while embedded
                // live `GlassStage` subpages inherit sheet transition freezing cleanly.
                CompositionLocalProvider(
                    LocalGlassStageEnv provides null,
                    LocalActiveEdgeBand provides null,
                    LocalSurfaceState provides tabletSurfaceState,
                    LocalSheetHeaderDrag provides tabletHeaderDrag,
                    LocalSheetIsTabletCard provides true,
                    LocalSheetCornerMetrics provides tabletCornerMetrics,
                    LocalSheetNotifyDismissing provides latestNotifyTabletDismissing,
                ) {
                    Column(Modifier.fillMaxSize()) { content() }
                }
            }
            return@BoxWithConstraints
        }

        val screenH = with(density) { maxHeight.toPx() }
        val statusTop = WindowInsets.statusBars.getTop(density).toFloat()
        val medium = screenH * UIKitMetrics.sheetMediumFraction
        val large = screenH - statusTop - with(density) { UIKitMetrics.sheetLargeTopInset.toPx() }
        val effectiveAllowsMedium = allowsMedium && !isLandscapeCompact
        val minOpenHeight = if (effectiveAllowsMedium) medium else large
        val maxOpenHeight = if (allowsLarge || !effectiveAllowsMedium) large else medium * 1.04f
        val targetOpenHeight = if (initialLarge || !effectiveAllowsMedium) large else medium
        val height = remember { Animatable(if (reducedMotion) targetOpenHeight else 0f) }
        val phoneFadeAlpha = remember { Animatable(if (reducedMotion) 0f else 1f) }
        var dragDeltaH by remember { mutableFloatStateOf(0f) }
        var phoneDismissing by remember { mutableStateOf(false) }
        val phoneMotion = remember { SheetMotionFlags(wasVisible = visible) }
        val phoneSurfaceState = remember {
            MutableSurfaceState(
                initialOwnPhase = if (!reducedMotion && visible) SurfacePhase.Transitioning else SurfacePhase.Active,
                parent = null,
            )
        }
        // Lock initial height during entry/exit slide so both `.large` and `.medium` sheets slide
        // purely on outer GPU `translationY` with ZERO per-frame relayouts or shape/shadow invalidations!
        var activeDetentFloor by remember(targetOpenHeight, minOpenHeight) {
            mutableFloatStateOf(targetOpenHeight.coerceAtLeast(minOpenHeight))
        }
        if (visible && !phoneMotion.wasVisible) {
            phoneDismissing = false
            phoneMotion.settling = false
            activeDetentFloor = targetOpenHeight.coerceAtLeast(minOpenHeight)
        }
        phoneMotion.wasVisible = visible
        val phoneShouldBeOpen = visible && !phoneDismissing
        val latestPhoneOpen by rememberUpdatedState(phoneShouldBeOpen)
        val latestPhoneOnDismiss by rememberUpdatedState(onDismiss)
        val latestOnDetentChanged by rememberUpdatedState(onDetentChanged)
        val scope = rememberCoroutineScope()

        fun syncPhoneSurface() {
            val transitioning = phoneMotion.entryAnimating || phoneDismissing || phoneMotion.settling || abs(dragDeltaH) > 0.5f
            phoneSurfaceState.ownPhase = if (transitioning) SurfacePhase.Transitioning else SurfacePhase.Active
            sheetStateImpl?.isAnimating = transitioning
        }

        fun cancelPhoneSettle() {
            phoneMotion.settleJob?.cancel()
            phoneMotion.settleJob = null
            phoneMotion.settling = false
        }

        fun notifyPhoneDismissing() {
            cancelPhoneSettle()
            phoneDismissing = true
            syncPhoneSurface()
        }

        fun requestPhoneDismiss() {
            notifyPhoneDismissing()
            latestPhoneOnDismiss()
        }

        BackHandler(enabled = phoneShouldBeOpen) { if (latestDismissible) requestPhoneDismiss() }

        DisposableEffect(sheetStateImpl, medium, large, effectiveAllowsMedium, allowsLarge) {
            if (sheetStateImpl != null) {
                sheetStateImpl.animateToHandler = { requested ->
                    val targetPx = if (requested == SheetDetent.Large || !effectiveAllowsMedium) large else medium
                    if (latestPhoneOpen) {
                        cancelPhoneSettle()
                        phoneMotion.settling = true
                        sheetStateImpl.targetDetent = requested
                        syncPhoneSurface()
                        try {
                            val startH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                            height.snapTo(startH)
                            dragDeltaH = 0f
                            height.animateTo(targetPx, presentSpec)
                            sheetStateImpl.syncSettled(requested)
                            latestOnDetentChanged?.invoke(requested)
                        } finally {
                            phoneMotion.settling = false
                            syncPhoneSurface()
                        }
                    } else {
                        sheetStateImpl.syncSettled(requested)
                    }
                }
            }
            onDispose {
                if (sheetStateImpl != null) {
                    sheetStateImpl.animateToHandler = null
                }
            }
        }

        LaunchedEffect(phoneShouldBeOpen, effectiveAllowsMedium) {
            cancelPhoneSettle()
            if (phoneShouldBeOpen) {
                val openDetent = if (initialLarge || !effectiveAllowsMedium) SheetDetent.Large else SheetDetent.Medium
                sheetStateImpl?.targetDetent = openDetent
                phoneMotion.pendingExitVelocity = 0f
                phoneMotion.entryAnimating = true
                syncPhoneSurface()
                try {
                    if (reducedMotion) {
                        height.snapTo(targetOpenHeight)
                        dragDeltaH = 0f
                        activeDetentFloor = minOpenHeight
                        phoneFadeAlpha.animateTo(1f, reducedFadeSpec)
                    } else {
                        phoneFadeAlpha.snapTo(1f)
                        val startH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                        height.snapTo(startH)
                        dragDeltaH = 0f
                        if (startH <= 1f) {
                            // Commit initial sheet composition, layout, and RenderNode upload offscreen
                            // before starting the spring clock so Frame 0 never drops or jumps.
                            withFrameNanos { }
                            withFrameNanos { }
                        }
                        height.animateTo(targetOpenHeight, presentSpec)
                        activeDetentFloor = minOpenHeight
                    }
                    sheetStateImpl?.syncSettled(openDetent)
                } finally {
                    phoneMotion.entryAnimating = false
                    syncPhoneSurface()
                }
            } else {
                phoneMotion.entryAnimating = false
                syncPhoneSurface()
                val startH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                val exitV = phoneMotion.pendingExitVelocity
                phoneMotion.pendingExitVelocity = 0f
                // Keep current visual height locked while sliding down so exit is 100% pure GPU translate!
                activeDetentFloor = maxOf(startH, minOpenHeight)
                height.snapTo(startH)
                dragDeltaH = 0f
                try {
                    if (reducedMotion && abs(startH - targetOpenHeight) < 1f && exitV == 0f) {
                        withTimeoutOrNull(400L) {
                            phoneFadeAlpha.animateTo(0f, reducedFadeSpec)
                        }
                    } else {
                        withTimeoutOrNull(1200L) {
                            height.animateTo(0f, dismissSpec, initialVelocity = -exitV)
                        }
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
                phoneMotion.pendingExitVelocity = velocity.coerceAtLeast(0f)
                requestPhoneDismiss()
            } else {
                cancelPhoneSettle()
                phoneMotion.settling = true
                phoneMotion.settleJob = scope.launch {
                    try {
                        if (!latestPhoneOpen) return@launch
                        val resolvedDetent = if (abs(target - large) < abs(target - medium) || !effectiveAllowsMedium) {
                            SheetDetent.Large
                        } else {
                            SheetDetent.Medium
                        }
                        sheetStateImpl?.targetDetent = resolvedDetent
                        if (effectiveAllowsMedium && allowsLarge) {
                            latestOnDetentChanged?.invoke(resolvedDetent)
                        }
                        val startH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                        height.snapTo(startH)
                        dragDeltaH = 0f
                        syncPhoneSurface()
                        height.animateTo(target, presentSpec, -velocity)
                        sheetStateImpl?.syncSettled(resolvedDetent)
                    } finally {
                        phoneMotion.settling = false
                        syncPhoneSurface()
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
            if (phoneMotion.entryAnimating) {
                val curVisual = height.value + dragDeltaH
                phoneMotion.entryAnimating = false
                scope.launch {
                    if (latestPhoneOpen) height.stop()
                }
                dragDeltaH = curVisual - height.value
            }
            activeDetentFloor = latestMinOpenHeight
            val cur = height.value + dragDeltaH
            val next = (cur - delta).coerceIn(0f, latestMaxOpenHeight)
            dragDeltaH = next - height.value
            syncPhoneSurface()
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
                        syncPhoneSurface()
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
                        syncPhoneSurface()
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
        // Snapshot-isolated derived states read ONLY in layout/draw phases: while sliding open or
        // closed (`curH <= activeDetentFloor`), BOTH `panelHeightPxState` and `floatProgressState`
        // stay constant across every animation frame -> ZERO relayouts, ZERO `onGloballyPositioned`
        // storms, ZERO shadow/clip/rim invalidations; only the outer GPU `translationY` updates!
        val panelHeightPxState = remember(maxOpenHeight, minOpenHeight) {
            derivedStateOf {
                val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                val floorH = activeDetentFloor.coerceAtLeast(minOpenHeight)
                maxOf(curH, floorH).roundToInt()
            }
        }
        val floatProgressState = remember(medium, large, effectiveAllowsMedium, allowsLarge, maxOpenHeight, minOpenHeight) {
            derivedStateOf {
                val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                val floorH = activeDetentFloor.coerceAtLeast(minOpenHeight)
                val panelH = maxOf(curH, floorH)
                val raw = when {
                    !effectiveAllowsMedium -> 0f
                    !allowsLarge -> 1f
                    large > medium + 0.5f -> 1f - ((panelH - medium) / (large - medium)).coerceIn(0f, 1f)
                    else -> 1f
                }
                when {
                    raw <= 0.001f -> 0f
                    raw >= 0.999f -> 1f
                    else -> raw
                }
            }
        }
        // Read `height.value + dragDeltaH` strictly inside GPU `graphicsLayer` phases so opening,
        // dragging, and closing phone sheets trigger ZERO content recompositions!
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
                    alpha = progress * lerp(0.60f, 1f, toLarge) * phoneFadeAlpha.value
                }
                .background(c.sheetScrim)
                .clickable(remember { MutableInteractionSource() }, null) {
                    if (latestDismissible) requestPhoneDismiss()
                },
        )
        val systemPhoneRadii = rememberSystemSheetCornerRadii(isTabletCard = false)
        val screenWPx = with(density) { maxWidth.toPx() }.coerceAtLeast(1f)
        val mediumMarginPx = with(density) { UIKitMetrics.sheetMediumFloatingMargin.toPx() }
        val largeShadowOffsetYPx = with(density) { (-3).dp.toPx() }
        val shapeCache = remember(systemPhoneRadii) {
            DynamicSheetShapeCache(
                topStart = systemPhoneRadii.topStart,
                topEnd = systemPhoneRadii.topEnd,
                mediumBottomEnd = systemPhoneRadii.bottomEnd,
                mediumBottomStart = systemPhoneRadii.bottomStart,
            )
        }
        val phoneCornerMetrics = remember(systemPhoneRadii) {
            SheetCornerMetrics.compute(
                topStartCornerRadius = systemPhoneRadii.topStart,
                topEndCornerRadius = systemPhoneRadii.topEnd,
                isTabletCard = false,
            )
        }
        fun currentFloating(): SheetFloatingGeometry {
            val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
            val floorH = activeDetentFloor.coerceAtLeast(minOpenHeight)
            return SheetFloatingPolicy.compute(
                currentHeightPx = curH,
                floorHeightPx = floorH,
                mediumPx = medium,
                largePx = large,
                availableWidthPx = screenWPx,
                effectiveAllowsMedium = effectiveAllowsMedium,
                allowsLarge = allowsLarge,
                mediumMarginPx = mediumMarginPx,
                mediumBottomStartDp = systemPhoneRadii.bottomStart,
                mediumBottomEndDp = systemPhoneRadii.bottomEnd,
                largeShadowOffsetYPx = largeShadowOffsetYPx,
            )
        }

        // Auto-expand a `.medium` floating sheet to `.large` when the soft keyboard newly opens
        // inside the sheet (matching iOS UISheetPresentationController) so inputs sit flush above
        // the IME at 1.0x scale with zero 8dp gap mismatch.
        val imeInsets = WindowInsets.ime
        val imeVisible by remember(imeInsets, density) {
            derivedStateOf { imeInsets.getBottom(density) > 0 }
        }
        var prevImeVisible by remember { mutableStateOf(imeVisible) }
        LaunchedEffect(imeVisible, phoneShouldBeOpen) {
            val justOpened = imeVisible && !prevImeVisible
            prevImeVisible = imeVisible
            if (justOpened && phoneShouldBeOpen && effectiveAllowsMedium && allowsLarge) {
                val curH = (height.value + dragDeltaH).coerceIn(0f, maxOpenHeight)
                if (curH < large - 1f) {
                    cancelPhoneSettle()
                    phoneMotion.settling = true
                    phoneMotion.settleJob = scope.launch {
                        try {
                            if (!latestPhoneOpen) return@launch
                            sheetStateImpl?.targetDetent = SheetDetent.Large
                            latestOnDetentChanged?.invoke(SheetDetent.Large)
                            height.snapTo(curH)
                            dragDeltaH = 0f
                            height.animateTo(large, presentSpec)
                            sheetStateImpl?.syncSettled(SheetDetent.Large)
                        } finally {
                            phoneMotion.settling = false
                            syncPhoneSurface()
                        }
                    }
                }
            }
        }

        val sheetBg = if (opaqueCanvas) c.background else c.sheetBackgroundOpaque
        val rimPaint = remember {
            android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
                style = android.graphics.Paint.Style.STROKE
            }
        }
        Column(
            Modifier
                .align(Alignment.BottomCenter)
                .fillMaxWidth()
                .graphicsLayer {
                    val geom = currentFloating()
                    transformOrigin = TransformOrigin(0.5f, 1f)
                    scaleX = geom.scale
                    scaleY = geom.scale
                    // Snap Y to integer pixels while unscaled (.large slide) so Skia's clip/outline
                    // cache hits 1 entry instead of rasterizing ~15 sub-pixel 2.3 MB SW Path Masks!
                    translationY = if (abs(geom.scale - 1f) < 0.0005f) {
                        geom.translationYPx.roundToInt().toFloat()
                    } else {
                        geom.translationYPx
                    }
                    alpha = phoneFadeAlpha.value
                }
                .layout { measurable, constraints ->
                    val panelHPx = panelHeightPxState.value.coerceIn(0, constraints.maxHeight)
                    val placeable = measurable.measure(
                        constraints.copy(minHeight = panelHPx, maxHeight = panelHPx),
                    )
                    layout(placeable.width, panelHPx) {
                        placeable.place(0, 0)
                    }
                }
                // Live 4-corner G2 continuous outline clip (zero full-screen BlurMaskFilter/shadowElevation
                // 20-32 MB generic-Path shadow scratch allocations; subtle top rim + sheetScrim handle depth).
                .graphicsLayer {
                    shape = shapeCache.shapeFor(floatProgressState.value)
                    clip = true
                }
                // 1:1 iOS `AppSheetPresentation.swift`: pure monochrome canvas + continuous 0.75dp rim
                // drawn strictly in the draw phase for zero per-frame recompositions during drag.
                // Outer edge is already clipped to the G2 continuous outline above; stroking with
                // hardware `drawRoundRect` inside the clip avoids 2.33 MB full-screen SW Path Masks!
                .drawWithContent {
                    val fp = floatProgressState.value
                    drawRect(sheetBg)
                    drawContent()
                    val borderPx = 0.75.dp.toPx()
                    val topR = systemPhoneRadii.topStart.toPx()
                    val botR = lerp(0f, systemPhoneRadii.bottomStart.toPx(), fp)
                    if (abs(topR - botR) < 0.5f) {
                        drawRoundRect(
                            color = rimColor,
                            cornerRadius = CornerRadius(topR, topR),
                            style = Stroke(width = borderPx * 2f),
                        )
                    } else {
                        // Top corners rounded, bottom corners flush or smaller: draw top hairline via clipped RRect (0 SW Path Mask!)
                        drawIntoCanvas { canvas ->
                            val native = canvas.nativeCanvas
                            native.save()
                            native.clipRect(0f, 0f, size.width, size.height)
                            rimPaint.strokeWidth = borderPx * 2f
                            rimPaint.color = rimColor.toArgb()
                            native.drawRoundRect(0f, 0f, size.width, size.height + topR, topR, topR, rimPaint)
                            native.restore()
                        }
                    }
                }
                .nestedScroll(nested)
                .pointerInput(Unit) {
                    awaitPointerEventScope {
                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Final)
                            val curH = (height.value + dragDeltaH).coerceIn(0f, latestMaxOpenHeight)
                            val stranded = abs(dragDeltaH) > 0.5f || (!phoneMotion.entryAnimating && !latestPhoneAtRest(curH))
                            if (event.changes.none { it.pressed } &&
                                latestPhoneOpen &&
                                !phoneMotion.settling &&
                                stranded
                            ) {
                                scope.launch {
                                    withFrameNanos { }
                                    val hNow = (height.value + dragDeltaH).coerceIn(0f, latestMaxOpenHeight)
                                    val stillStranded = abs(dragDeltaH) > 0.5f || (!phoneMotion.entryAnimating && !latestPhoneAtRest(hNow))
                                    if (latestPhoneOpen && !phoneMotion.settling && stillStranded) {
                                        latestPhoneSettle(0f)
                                    }
                                }
                            }
                        }
                    }
                },
        ) {
            val navBottomPx = with(density) { navBottomDp.toPx() }
            val minMediumBottomPadPx = with(density) { 12.dp.toPx() }
            Box(Modifier.fillMaxSize()) {
                // Content NEVER wrapped in `.draggable(...)` so `[<]` and `[×]` receive instant 0ms
                // press animations and never lose clicks to slight vertical finger jitter.
                // Drag-to-dismiss lives cleanly on the centered top grabber strip, header center title bar, and
                // scrolled-to-top `.nestedScroll(nested)`.
                if (showGrabber) {
                    Column(
                        Modifier
                            .fillMaxSize()
                            // In `.medium`, the card floats `8dp` above the bottom edge, so deduct the
                            // active floating margin in the layout phase (reads `floatProgressState` so
                            // entry/exit slides trigger ZERO inner relayouts!).
                            .layout { measurable, constraints ->
                                val gPx = mediumMarginPx * floatProgressState.value
                                val bottomPadPx = if (gPx > 0f) {
                                    (navBottomPx - gPx).coerceAtLeast(minMediumBottomPadPx).roundToInt()
                                } else {
                                    navBottomPx.roundToInt()
                                }.coerceIn(0, constraints.maxHeight)
                                val childConstraints = constraints.offset(vertical = -bottomPadPx)
                                val placeable = measurable.measure(childConstraints)
                                layout(
                                    constraints.constrainWidth(placeable.width),
                                    constraints.constrainHeight(placeable.height + bottomPadPx),
                                ) {
                                    placeable.place(0, 0)
                                }
                            },
                    ) {
                        CompositionLocalProvider(
                            LocalGlassStageEnv provides null,
                            LocalActiveEdgeBand provides null,
                            LocalSurfaceState provides phoneSurfaceState,
                            LocalSheetHeaderDrag provides headerDragController,
                            LocalSheetIsTabletCard provides false,
                            LocalSheetCornerMetrics provides phoneCornerMetrics,
                            LocalSheetNotifyDismissing provides latestNotifyPhoneDismissing,
                        ) {
                            Column(Modifier.fillMaxWidth().weight(1f)) { content() }
                        }
                    }
                    // Centered grabber drag strip leaves corner action zones 100% clear for `[<]` and `[×]`.
                    Box(
                        Modifier
                            .align(Alignment.TopCenter)
                            .fillMaxWidth()
                            .padding(start = phoneCornerMetrics.startClearance, end = phoneCornerMetrics.endClearance)
                            .height(22.dp)
                            .draggable(drag, Orientation.Vertical, onDragStopped = { latestPhoneSettle(it) }),
                        contentAlignment = Alignment.TopCenter,
                    ) {
                        Box(
                            Modifier
                                .padding(top = UIKitMetrics.sheetGrabberTop)
                                .width(UIKitMetrics.sheetGrabberWidth)
                                .height(UIKitMetrics.sheetGrabberHeight)
                                .background(c.tertiaryLabel, ContinuousCapsule),
                        )
                    }
                } else {
                    // Full-bleed Web panel sheet (1:1 iOS `ConversationPanelSheet`): grabber floats subtly at the very top
                    // over the opaque Web canvas without eating vertical height above Web's tab strip.
                    CompositionLocalProvider(
                        LocalGlassStageEnv provides null,
                        LocalActiveEdgeBand provides null,
                        LocalSurfaceState provides phoneSurfaceState,
                        LocalSheetHeaderDrag provides headerDragController,
                        LocalSheetIsTabletCard provides false,
                        LocalSheetCornerMetrics provides phoneCornerMetrics,
                        LocalSheetNotifyDismissing provides latestNotifyPhoneDismissing,
                    ) {
                        Column(Modifier.fillMaxSize()) { content() }
                    }
                    Box(
                        Modifier
                            .align(Alignment.TopCenter)
                            .width(140.dp)
                            .height(UIKitMetrics.sheetPhoneButtonInset)
                            .draggable(drag, Orientation.Vertical, onDragStopped = { latestPhoneSettle(it) }),
                        contentAlignment = Alignment.TopCenter,
                    ) {
                        Box(
                            Modifier
                                .padding(top = UIKitMetrics.sheetGrabberTop)
                                .width(UIKitMetrics.sheetGrabberWidth)
                                .height(UIKitMetrics.sheetGrabberHeight)
                                .background(c.tertiaryLabel, ContinuousCapsule),
                        )
                    }
                }
            }
        }
    }
    }
}

@Composable
internal fun sheetHeaderTopInset(): Dp = LocalSheetCornerMetrics.current.buttonRowTopInset

/** The sheet's navigation bar (1:1 iOS `SheetCloseToolbar`): trailing close (`xmark`) or leading back (`chevron.backward`), centered headline title, concentric with sheet corners. */
@Composable
fun SheetHeader(title: String, back: Boolean = false, onLeading: () -> Unit) {
    val strings = LocalUIKitStrings.current
    val corners = LocalSheetCornerMetrics.current
    val headerDrag = LocalSheetHeaderDrag.current
    val notifyDismissing = LocalSheetNotifyDismissing.current
    val hitBoxEdgeOffset = ((48.dp - UIKitMetrics.toolbarButtonDiameter) * 0.5f).coerceAtLeast(0.dp)
    Box(Modifier.fillMaxWidth().padding(top = corners.buttonRowTopInset).height(48.dp)) {
        // Center title strip owns vertical sheet drag; buttons sit cleanly outside it.
        Box(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(start = corners.startClearance, end = corners.endClearance)
                .height(48.dp)
                .sheetHeaderDrag(headerDrag),
            contentAlignment = Alignment.Center,
        ) {
            UIKitText(title, font = UIKitFonts.headline, maxLines = 1)
        }
        if (back) {
            Box(
                Modifier
                    .align(Alignment.CenterStart)
                    .zIndex(100f)
                    .padding(start = (corners.startInset - hitBoxEdgeOffset).coerceAtLeast(0.dp))
                    .size(48.dp),
                contentAlignment = Alignment.Center,
            ) {
                GlassIconButton(
                    symbol = "BackChevron",
                    label = strings.back,
                    iconSize = UIKitMetrics.sheetBackIcon,
                    onClick = onLeading,
                )
            }
        } else {
            Box(
                Modifier
                    .align(Alignment.CenterEnd)
                    .zIndex(100f)
                    .padding(end = (corners.endInset - hitBoxEdgeOffset).coerceAtLeast(0.dp))
                    .size(48.dp),
                contentAlignment = Alignment.Center,
            ) {
                GlassIconButton(
                    symbol = "X",
                    label = strings.close,
                    iconSize = UIKitMetrics.sheetCloseIcon,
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
 * Large-title sheet header: optional trailing 44dp Liquid Glass `[×]` button concentric with the
 * top-right sheet corner (omitted when pinned by [SheetNavigationStack]), followed by left-aligned
 * 34sp Bold title.
 */
@Composable
fun SheetLargeTitleHeader(title: String, showCloseButton: Boolean = true, onClose: () -> Unit = {}) {
    val c = UIKit.colors
    val strings = LocalUIKitStrings.current
    val corners = LocalSheetCornerMetrics.current
    val headerDrag = LocalSheetHeaderDrag.current
    val notifyDismissing = LocalSheetNotifyDismissing.current
    val hitBoxEdgeOffset = ((48.dp - UIKitMetrics.toolbarButtonDiameter) * 0.5f).coerceAtLeast(0.dp)
    Column(Modifier.fillMaxWidth().padding(top = corners.buttonRowTopInset)) {
        Box(Modifier.fillMaxWidth().height(48.dp)) {
            Box(
                Modifier
                    .align(Alignment.CenterStart)
                    .fillMaxWidth()
                    .padding(end = corners.endClearance)
                    .height(48.dp)
                    .sheetHeaderDrag(headerDrag),
            )
            if (showCloseButton) {
                Box(
                    Modifier
                        .align(Alignment.CenterEnd)
                        .zIndex(100f)
                        .padding(end = (corners.endInset - hitBoxEdgeOffset).coerceAtLeast(0.dp))
                        .size(48.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    GlassIconButton(
                        symbol = "X",
                        label = strings.close,
                        iconSize = UIKitMetrics.sheetCloseIcon,
                        onClick = {
                            notifyDismissing?.invoke()
                            onClose()
                        },
                    )
                }
            }
        }
        UIKitText(
            title,
            font = UIKitFonts.largeTitle,
            weight = 700,
            color = c.label,
            maxLines = 1,
            modifier = Modifier
                .fillMaxWidth()
                .sheetHeaderDrag(headerDrag)
                // Phone: `buttonRowTopInset (14dp) + 48dp + 8dp = 70dp` matching iOS 27.2 large-title origin.
                .padding(start = 20.dp, end = 20.dp, top = 8.dp, bottom = 4.dp),
        )
    }
}

/** Inline pushed subpage header bar inside [SheetNavigationStack] (leading `44dp` `[<]` concentric with top-left sheet corner, centered `17sp` title, clearance for pinned `[×]` or trailing toolbar actions). */
@Composable
fun SheetSubpageHeader(
    title: String,
    onBack: () -> Unit,
    subtitle: String? = null,
    trailingClearance: Dp = 72.dp,
) {
    val c = UIKit.colors
    val strings = LocalUIKitStrings.current
    val corners = LocalSheetCornerMetrics.current
    val headerDrag = LocalSheetHeaderDrag.current
    val hitBoxEdgeOffset = ((48.dp - UIKitMetrics.toolbarButtonDiameter) * 0.5f).coerceAtLeast(0.dp)
    val asymmetric = trailingClearance > 72.dp
    val extraEndShift = (corners.endInset - 16.dp).coerceAtLeast(0.dp)
    val effectiveTrailingClearance = if (asymmetric) {
        maxOf(trailingClearance + extraEndShift, corners.endClearance)
    } else {
        corners.endClearance
    }
    Box(Modifier.fillMaxWidth().padding(top = corners.buttonRowTopInset).height(48.dp)) {
        Box(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(start = corners.startClearance, end = effectiveTrailingClearance)
                .height(48.dp)
                .sheetHeaderDrag(headerDrag),
            contentAlignment = if (asymmetric) Alignment.CenterStart else Alignment.Center,
        ) {
            if (!subtitle.isNullOrBlank()) {
                Column(
                    horizontalAlignment = if (asymmetric) Alignment.Start else Alignment.CenterHorizontally,
                ) {
                    UIKitText(title, font = UIKitFonts.headline, color = c.label, maxLines = 1)
                    UIKitText(subtitle, font = UIKitFonts.caption2, color = c.secondaryLabel, maxLines = 1)
                }
            } else {
                UIKitText(title, font = UIKitFonts.headline, color = c.label, maxLines = 1)
            }
        }
        Box(
            Modifier
                .align(Alignment.CenterStart)
                .zIndex(100f)
                .padding(start = (corners.startInset - hitBoxEdgeOffset).coerceAtLeast(0.dp))
                .size(48.dp),
            contentAlignment = Alignment.Center,
        ) {
            GlassIconButton(
                symbol = "BackChevron",
                label = strings.back,
                iconSize = UIKitMetrics.sheetBackIcon,
                onClick = onBack,
            )
        }
    }
}

/** Inline root header bar inside [SheetNavigationStack] (centered `17sp` title, concentric clearance for pinned `[×]`). */
@Composable
fun SheetInlineRootHeader(title: String) {
    val c = UIKit.colors
    val corners = LocalSheetCornerMetrics.current
    val headerDrag = LocalSheetHeaderDrag.current
    Box(Modifier.fillMaxWidth().padding(top = corners.buttonRowTopInset).height(48.dp)) {
        Box(
            Modifier
                .align(Alignment.Center)
                .fillMaxWidth()
                .padding(start = corners.startClearance, end = corners.endClearance)
                .height(48.dp)
                .sheetHeaderDrag(headerDrag),
            contentAlignment = Alignment.Center,
        ) {
            UIKitText(title, font = UIKitFonts.headline, color = c.label, maxLines = 1)
        }
    }
}
