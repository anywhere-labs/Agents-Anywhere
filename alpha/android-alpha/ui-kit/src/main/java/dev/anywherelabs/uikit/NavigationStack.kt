package dev.anywherelabs.uikit

import android.os.Build
import android.view.View
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex

/**
 * Pure Compose state holder mirroring iOS `UINavigationController` / SwiftUI `NavigationStack`.
 * Always preserves at least one root entry so callers never encounter an empty-stack crash.
 */
@Stable
class NavigationStackState<T>(initialPages: List<T>) {
    init {
        require(initialPages.isNotEmpty()) { "NavigationStackState requires at least one root page." }
    }

    private val entries = mutableStateListOf<T>().apply { addAll(initialPages) }

    /** Monotonic visual layer for z-order so both [push] and [pushAsRoot] slide on top while [pop] reveals underneath. */
    internal var visualLayer: Int by mutableIntStateOf((initialPages.size - 1).coerceAtLeast(0))
        private set

    internal var lastTransitionForward: Boolean by mutableStateOf(true)
        private set

    val backStack: List<T> get() = entries
    val current: T get() = entries.last()
    val depth: Int get() = (entries.size - 1).coerceAtLeast(0)
    val canPop: Boolean get() = entries.size > 1

    fun push(page: T) {
        if (entries.lastOrNull() != page) {
            entries.add(page)
            visualLayer += 1
            lastTransitionForward = true
        }
    }

    fun pop(): Boolean {
        if (entries.size <= 1) return false
        entries.removeAt(entries.lastIndex)
        visualLayer = (visualLayer - 1).coerceAtLeast(0)
        lastTransitionForward = false
        return true
    }

    fun popToRoot() {
        if (entries.size <= 1) return
        val poppedCount = entries.size - 1
        while (entries.size > 1) {
            entries.removeAt(entries.lastIndex)
        }
        visualLayer = (visualLayer - poppedCount).coerceAtLeast(0)
        lastTransitionForward = false
    }

    fun replaceTop(page: T) {
        if (entries.lastOrNull() != page) {
            entries[entries.lastIndex] = page
            lastTransitionForward = true
        }
    }

    /**
     * Transitions forward with the standard iOS push animation into [page] and clears prior entries
     * so [page] becomes the sole root (`canPop == false`). Ideal for finishing onboarding into the
     * main sign-in or home screen without allowing Back to return to completed setup steps.
     */
    fun pushAsRoot(page: T) {
        if (entries.size == 1 && entries.last() == page) return
        entries.clear()
        entries.add(page)
        visualLayer += 1
        lastTransitionForward = true
    }

    fun reset(pages: List<T>) {
        require(pages.isNotEmpty()) { "NavigationStackState.reset requires at least one root page." }
        if (entries.size == pages.size && entries.indices.all { entries[it] == pages[it] }) return
        entries.clear()
        entries.addAll(pages)
        visualLayer = (pages.size - 1).coerceAtLeast(0)
        lastTransitionForward = true
    }

    fun reset(root: T, vararg pushed: T) {
        val targetSize = 1 + pushed.size
        if (entries.size == targetSize &&
            entries[0] == root &&
            pushed.indices.all { entries[it + 1] == pushed[it] }
        ) {
            return
        }
        entries.clear()
        entries.add(root)
        entries.addAll(pushed)
        visualLayer = pushed.size
        lastTransitionForward = true
    }
}

internal enum class NavSlideDirection {
    PUSH,
    POP;

    fun opposite(): NavSlideDirection = if (this == PUSH) POP else PUSH
}

@Immutable
internal data class NavSlideGeometry(
    val topTranslationXPx: Float,
    val underTranslationXPx: Float,
    val underScrimAlpha: Float,
    val edgeShadowAlpha: Float,
)

/**
 * Pure GPU slide geometry for [NavigationStack] & [SheetNavigationStack] matching iOS `UINavigationController`:
 * - **Push** (`progress: 0 -> 1`): top incoming page glides `+width -> 0` while under-page shifts
 *   `0 -> -0.30 * width` beneath a lightweight dark scrim (zero full-screen offscreen alpha layers).
 * - **Pop** (`progress: 0 -> 1`): top outgoing page glides `0 -> +width` while returning under-page
 *   shifts `-0.30 * width -> 0` as the scrim fades back to `0`.
 */
internal object NavStackTransitionMath {
    const val PARALLAX_FRACTION: Float = 0.30f
    const val MAX_SCRIM_ALPHA_LIGHT: Float = 0.12f
    const val MAX_SCRIM_ALPHA_DARK: Float = 0.24f
    /** ~1px cutoff on 1080p screens (matching `Sidebar` drill-down) to avoid 35ms of sub-half-pixel creeping. */
    const val SPRING_VISIBILITY_THRESHOLD: Float = 0.001f

    fun topTranslationXPx(progress: Float, direction: NavSlideDirection, widthPx: Float): Float {
        val p = progress.coerceIn(0f, 1f)
        val w = widthPx.coerceAtLeast(0f)
        return when (direction) {
            NavSlideDirection.PUSH -> w * (1f - p)
            NavSlideDirection.POP -> w * p
        }
    }

    fun underTranslationXPx(progress: Float, direction: NavSlideDirection, widthPx: Float): Float {
        val p = progress.coerceIn(0f, 1f)
        val w = widthPx.coerceAtLeast(0f)
        return when (direction) {
            NavSlideDirection.PUSH -> -w * PARALLAX_FRACTION * p
            NavSlideDirection.POP -> -w * PARALLAX_FRACTION * (1f - p)
        }
    }

    fun underScrimAlpha(progress: Float, direction: NavSlideDirection, dark: Boolean): Float {
        val p = progress.coerceIn(0f, 1f)
        val maxScrim = if (dark) MAX_SCRIM_ALPHA_DARK else MAX_SCRIM_ALPHA_LIGHT
        return when (direction) {
            NavSlideDirection.PUSH -> maxScrim * p
            NavSlideDirection.POP -> maxScrim * (1f - p)
        }
    }

    fun edgeShadowAlpha(progress: Float): Float {
        val p = progress.coerceIn(0f, 1f)
        return if (p > 0.001f && p < 0.999f) ((1f - p) / 0.15f).coerceIn(0f, 1f) else 0f
    }

    fun compute(
        progress: Float,
        direction: NavSlideDirection,
        widthPx: Float,
        dark: Boolean,
    ): NavSlideGeometry = NavSlideGeometry(
        topTranslationXPx = topTranslationXPx(progress, direction, widthPx),
        underTranslationXPx = underTranslationXPx(progress, direction, widthPx),
        underScrimAlpha = underScrimAlpha(progress, direction, dark),
        edgeShadowAlpha = edgeShadowAlpha(progress),
    )

    fun directionFor(fromDepth: Int, toDepth: Int): NavSlideDirection =
        if (toDepth >= fromDepth) NavSlideDirection.PUSH else NavSlideDirection.POP
}

private data class ActiveNavTransition<T>(
    val from: Pair<Int, T>,
    val to: Pair<Int, T>,
    val direction: NavSlideDirection,
) {
    val under: Pair<Int, T> get() = if (direction == NavSlideDirection.PUSH) from else to
    val top: Pair<Int, T> get() = if (direction == NavSlideDirection.PUSH) to else from
}

private enum class NavSlotRole {
    SETTLED,
    UNDER,
    TOP,
}

private data class NavRenderSlot<T>(
    val entry: Pair<Int, T>,
    val role: NavSlotRole,
    val isOutgoing: Boolean,
)

@Composable
fun <T> rememberNavigationStack(root: T, vararg initialPushed: T): NavigationStackState<T> =
    remember {
        NavigationStackState(buildList {
            add(root)
            addAll(initialPushed)
        })
    }

/**
 * Full-screen iOS `UINavigationController` / SwiftUI `NavigationStack`:
 * automatically wires Android system [BackHandler] when [NavigationStackState.canPop] is true
 * and drives zero-recomposition GPU spring parallax push/pop transitions across pages (including
 * forward [NavigationStackState.pushAsRoot] transitions).
 */
@Composable
fun <T> NavigationStack(
    stack: NavigationStackState<T>,
    modifier: Modifier = Modifier,
    backgroundColor: Color = UIKit.colors.background,
    handleSystemBack: Boolean = true,
    pageContent: @Composable (T) -> Unit,
) {
    if (handleSystemBack) {
        BackHandler(enabled = stack.canPop) { stack.pop() }
    }
    NavStackSurface(
        layer = stack.visualLayer,
        currentPage = stack.current,
        forward = stack.lastTransitionForward,
        pageBackground = backgroundColor,
        wrapInColumn = false,
        modifier = modifier.background(backgroundColor),
        pageContent = pageContent,
    )
}

/**
 * Stateful iOS `NavigationStack` inside a [ModalSheet]:
 * automatically wires Android system [BackHandler] when [NavigationStackState.canPop] is true,
 * drives zero-recomposition GPU spring parallax push/pop transitions, and pins the top-right
 * Liquid Glass `[×]` (or custom [trailingContent]) cleanly above sliding pages.
 */
@Composable
fun <T> SheetNavigationStack(
    stack: NavigationStackState<T>,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    showCloseButton: Boolean = true,
    handleSystemBack: Boolean = true,
    trailingContent: (@Composable () -> Unit)? = null,
    pageContent: @Composable (T) -> Unit,
) {
    if (handleSystemBack) {
        BackHandler(enabled = stack.canPop) { stack.pop() }
    }
    SheetNavigationStackInternal(
        layer = stack.visualLayer,
        currentPage = stack.current,
        forward = stack.lastTransitionForward,
        onClose = onClose,
        modifier = modifier,
        showCloseButton = showCloseButton,
        trailingContent = trailingContent,
        pageContent = pageContent,
    )
}

/**
 * Stateless iOS `UINavigationController` / `NavigationStack` inside a [ModalSheet]:
 * - **Zero per-frame layout / recomposition**: drives both pages strictly through GPU
 *   `graphicsLayer { translationX }` and a lightweight solid scrim overlay (zero `saveLayer` alpha
 *   blending on full-screen subtrees and zero `AnimatedContent` `SizeTransform` passes).
 * - **Zero Frame-1 jump**: pre-commits a newly pushed/popped page offscreen for 2 frames so first
 *   composition, measurement, and HWUI RenderNode upload complete BEFORE `t = 0` of the spring clock.
 * - **Stable slot identity**: renders pages in a single keyed loop so promoting the incoming page
 *   to settled never recreates its Compose subtree, scroll state, or hosted views.
 */
@Composable
fun <T> SheetNavigationStack(
    currentPage: T,
    depth: Int,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    showCloseButton: Boolean = true,
    trailingContent: (@Composable () -> Unit)? = null,
    pageContent: @Composable (T) -> Unit,
) {
    var previousDepth by remember { mutableIntStateOf(depth) }
    var lastForward by remember { mutableStateOf(true) }
    if (previousDepth != depth) {
        lastForward = depth >= previousDepth
        previousDepth = depth
    }
    SheetNavigationStackInternal(
        layer = depth,
        currentPage = currentPage,
        forward = lastForward,
        onClose = onClose,
        modifier = modifier,
        showCloseButton = showCloseButton,
        trailingContent = trailingContent,
        pageContent = pageContent,
    )
}

@Composable
private fun <T> SheetNavigationStackInternal(
    layer: Int,
    currentPage: T,
    forward: Boolean,
    onClose: () -> Unit,
    modifier: Modifier,
    showCloseButton: Boolean,
    trailingContent: (@Composable () -> Unit)?,
    pageContent: @Composable (T) -> Unit,
) {
    NavStackSurface(
        layer = layer,
        currentPage = currentPage,
        forward = forward,
        pageBackground = UIKit.colors.sheetBackgroundOpaque,
        wrapInColumn = true,
        modifier = modifier,
        overlay = { navFreeze ->
            if (trailingContent != null || showCloseButton) {
                val corners = LocalSheetCornerMetrics.current
                val notifyDismissing = LocalSheetNotifyDismissing.current
                val hitBoxEdgeOffset = ((48.dp - UIKitMetrics.toolbarButtonDiameter) * 0.5f).coerceAtLeast(0.dp)
                // Keep `LocalWebBackdrop` inherited (`null` inside `ModalSheet`) so pinned `[×]` and trailing
                // glass controls use zero-FBO analytical `staticLiquidGlass` without recording a full-screen
                // offscreen copy of the entire navigation stack on every open & animation frame.
                CompositionLocalProvider(
                    LocalBackdropFreeze provides navFreeze,
                ) {
                    if (trailingContent != null) {
                        Box(
                            Modifier
                                .align(Alignment.TopEnd)
                                .zIndex(100f)
                                .padding(top = corners.buttonRowTopInset, end = corners.endInset)
                                .height(48.dp),
                            contentAlignment = Alignment.CenterEnd,
                        ) {
                            trailingContent()
                        }
                    } else {
                        Box(
                            Modifier
                                .align(Alignment.TopEnd)
                                .zIndex(100f)
                                .padding(
                                    top = corners.buttonRowTopInset,
                                    end = (corners.endInset - hitBoxEdgeOffset).coerceAtLeast(0.dp),
                                )
                                .size(48.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            GlassCircleButton(
                                symbol = "X",
                                label = LocalUIKitStrings.current.close,
                                iconSize = UIKitMetrics.sheetCloseIcon,
                                onClick = {
                                    notifyDismissing?.invoke()
                                    onClose()
                                },
                            )
                        }
                    }
                }
            }
        },
        pageContent = pageContent,
    )
}

@Composable
private fun <T> NavStackSurface(
    layer: Int,
    currentPage: T,
    forward: Boolean,
    pageBackground: Color,
    wrapInColumn: Boolean,
    modifier: Modifier,
    overlay: (@Composable BoxScope.(BackdropFreezeState) -> Unit)? = null,
    pageContent: @Composable (T) -> Unit,
) {
    val dark = LocalDark.current
    val reducedMotion = LocalReducedMotion.current
    val latestReducedMotion by rememberUpdatedState(reducedMotion)
    val latestForward by rememberUpdatedState(forward)
    val pushSpring = remember {
        iosSpring<Float>(
            response = UIKitMotion.navPushSpring.response,
            dampingRatio = UIKitMotion.navPushSpring.dampingRatio,
            visibilityThreshold = NavStackTransitionMath.SPRING_VISIBILITY_THRESHOLD,
        )
    }
    val popSpring = remember {
        iosSpring<Float>(
            response = UIKitMotion.navPopSpring.response,
            dampingRatio = UIKitMotion.navPopSpring.dampingRatio,
            visibilityThreshold = NavStackTransitionMath.SPRING_VISIBILITY_THRESHOLD,
        )
    }
    val reducedFadeSpec = remember { UIKitMotion.iosTween<Float>(UIKitMotion.reducedMotionFadeMs) }

    val hostView = LocalView.current
    val parentFreeze = LocalBackdropFreeze.current
    val parentMotion = LocalTransitionMotion.current
    val navFreeze = remember { BackdropFreezeState() }
    val navMotion = remember(parentMotion) { TransitionMotionState(parent = parentMotion) }

    val targetKey = remember(layer, currentPage) { layer to currentPage }
    var settledKey by remember { mutableStateOf(targetKey) }
    var activeTransition by remember { mutableStateOf<ActiveNavTransition<T>?>(null) }
    // Read ONLY inside GPU `graphicsLayer` lambdas (0 recompositions/frame during push/pop).
    val slideProgress = remember { Animatable(0f) }

    // Synchronously raise `ownAnimating = true` BEFORE child `LaunchedEffect`s execute on Frame 0 so
    // heavy leaf hosts (WebViews, async loaders, live blur stages) defer work until the slide settles.
    // Clearing `ownAnimating = false` stays exclusively in the staggered settle sequence below so
    // outgoing-page disposal and heavy unfreeze never collide on the same UI frame.
    val navAnimatingNow = activeTransition != null || targetKey != settledKey
    SideEffect {
        if (navAnimatingNow && !navMotion.ownAnimating) {
            navMotion.ownAnimating = true
        }
    }

    // Keep Android 15+ LTPO displays at high refresh rate across the low-velocity final frames of the
    // critically-damped iOS spring so Adaptive Refresh Rate never drops 120Hz -> 60Hz mid-deceleration.
    val keepHighRefresh = activeTransition != null && !reducedMotion
    DisposableEffect(hostView, keepHighRefresh) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM && keepHighRefresh) {
            hostView.requestedFrameRate = View.REQUESTED_FRAME_RATE_CATEGORY_HIGH
        }
        onDispose {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM && keepHighRefresh) {
                hostView.requestedFrameRate = View.REQUESTED_FRAME_RATE_CATEGORY_DEFAULT
            }
        }
    }

    LaunchedEffect(parentFreeze, navMotion) {
        snapshotFlow { (parentFreeze?.frozen == true) || navMotion.ownAnimating }.collect { frozen ->
            navFreeze.frozen = frozen
        }
    }

    LaunchedEffect(targetKey) {
        val currentTransition = activeTransition
        val logicalCurrent = currentTransition?.to ?: settledKey
        if (targetKey == logicalCurrent) {
            if (currentTransition != null) {
                settledKey = targetKey
                activeTransition = null
            }
            if (navMotion.ownAnimating) {
                navMotion.ownAnimating = false
            }
            return@LaunchedEffect
        }

        val isReversal = currentTransition != null && currentTransition.from == targetKey
        val nextTransition = if (isReversal) {
            ActiveNavTransition(
                from = currentTransition.to,
                to = targetKey,
                direction = currentTransition.direction.opposite(),
            )
        } else {
            val base = if (currentTransition != null) {
                settledKey = currentTransition.to
                currentTransition.to
            } else {
                settledKey
            }
            val dir = if (targetKey.first != base.first) {
                NavStackTransitionMath.directionFor(base.first, targetKey.first)
            } else if (latestForward) {
                NavSlideDirection.PUSH
            } else {
                NavSlideDirection.POP
            }
            ActiveNavTransition(
                from = base,
                to = targetKey,
                direction = dir,
            )
        }

        val startProgress = if (isReversal) {
            (1f - slideProgress.value).coerceIn(0f, 1f)
        } else {
            0f
        }

        navMotion.ownAnimating = true
        activeTransition = nextTransition
        slideProgress.snapTo(startProgress)

        val useReduced = latestReducedMotion
        if (!isReversal && !useReduced) {
            // Commit the incoming page offscreen for 2 frames before starting the spring clock
            // (1:1 `Sidebar` Pane-2 drill-down) so composition, layout, and RenderNode upload finish
            // before Frame 0 of the fast 234ms navigation spring.
            withFrameNanos { }
            withFrameNanos { }
        }

        if (useReduced) {
            slideProgress.animateTo(1f, reducedFadeSpec)
        } else {
            val spec = if (nextTransition.direction == NavSlideDirection.PUSH) pushSpring else popSpring
            slideProgress.animateTo(1f, spec)
        }

        // Staggered 3-frame settle to eliminate end-of-slide frame spikes (especially on Liquid Glass
        // & WebView pages):
        //   Frame N  : land cleanly at `progress = 1f` (`x = 0`) with 0 teardown/unfreeze work.
        //   Frame N+1: dispose the offscreen outgoing page while the visible page is already stationary.
        //   Frame N+2: unfreeze `navMotion` / `navFreeze` (blur re-record, spinners, WebViews, data commits).
        slideProgress.snapTo(1f)
        withFrameNanos { }
        settledKey = targetKey
        activeTransition = null
        withFrameNanos { }
        navMotion.ownAnimating = false
    }

    val renderedSlots = remember(settledKey, activeTransition) {
        val tr = activeTransition
        if (tr == null) {
            listOf(NavRenderSlot(entry = settledKey, role = NavSlotRole.SETTLED, isOutgoing = false))
        } else if (tr.under == tr.top) {
            listOf(NavRenderSlot(entry = tr.to, role = NavSlotRole.SETTLED, isOutgoing = false))
        } else {
            listOf(
                NavRenderSlot(
                    entry = tr.under,
                    role = NavSlotRole.UNDER,
                    isOutgoing = tr.direction == NavSlideDirection.PUSH,
                ),
                NavRenderSlot(
                    entry = tr.top,
                    role = NavSlotRole.TOP,
                    isOutgoing = tr.direction == NavSlideDirection.POP,
                ),
            )
        }
    }

    BoxWithConstraints(modifier.fillMaxSize().clipToBounds()) {
        val density = LocalDensity.current
        val widthPx = with(density) { maxWidth.toPx() }.coerceAtLeast(1f)
        val edgeShadowWidth = 18.dp
        val edgeShadowWidthPx = with(density) { edgeShadowWidth.toPx() }
        val edgeShadowBrush = remember(dark) {
            Brush.horizontalGradient(
                colors = listOf(
                    Color.Transparent,
                    Color.Black.copy(alpha = if (dark) 0.28f else 0.10f),
                ),
            )
        }

        CompositionLocalProvider(
            LocalBackdropFreeze provides navFreeze,
            LocalTransitionMotion provides navMotion,
        ) {
            SpinnersActiveScope(activeProvider = { !navMotion.animating }) {
                for (slot in renderedSlots) {
                    key(slot.entry) {
                        val tr = activeTransition
                        val z = when (slot.role) {
                            NavSlotRole.SETTLED -> 0f
                            NavSlotRole.UNDER -> 0f
                            NavSlotRole.TOP -> 2f
                        }
                        Box(
                            Modifier
                                .fillMaxSize()
                                .zIndex(z)
                                .graphicsLayer {
                                    if (tr == null || slot.role == NavSlotRole.SETTLED) {
                                        translationX = 0f
                                        alpha = 1f
                                    } else if (reducedMotion) {
                                        val p = slideProgress.value.coerceIn(0f, 1f)
                                        translationX = 0f
                                        alpha = if (slot.isOutgoing) 1f - p else p
                                    } else {
                                        val p = slideProgress.value
                                        translationX = if (slot.role == NavSlotRole.TOP) {
                                            NavStackTransitionMath.topTranslationXPx(p, tr.direction, widthPx)
                                        } else {
                                            NavStackTransitionMath.underTranslationXPx(p, tr.direction, widthPx)
                                        }
                                        alpha = 1f
                                    }
                                }
                                .background(pageBackground),
                        ) {
                            if (wrapInColumn) {
                                Column(Modifier.fillMaxSize()) {
                                    pageContent(slot.entry.second)
                                }
                            } else {
                                pageContent(slot.entry.second)
                            }
                            // Lightweight GPU scrim over the under-page (replaces full-screen offscreen alpha saveLayer).
                            if (tr != null && !reducedMotion && slot.role == NavSlotRole.UNDER) {
                                Box(
                                    Modifier
                                        .fillMaxSize()
                                        .graphicsLayer {
                                            alpha = NavStackTransitionMath.underScrimAlpha(
                                                progress = slideProgress.value,
                                                direction = tr.direction,
                                                dark = dark,
                                            )
                                        }
                                        .background(Color.Black),
                                )
                            }
                            // Prevent accidental double-taps on a departing page mid-slide.
                            if (tr != null && slot.isOutgoing) {
                                Box(
                                    Modifier
                                        .fillMaxSize()
                                        .pointerInput(Unit) {
                                            awaitPointerEventScope {
                                                while (true) {
                                                    val event = awaitPointerEvent(PointerEventPass.Initial)
                                                    event.changes.forEach { it.consume() }
                                                }
                                            }
                                        },
                                )
                            }
                        }
                    }
                }

                // Crisp left-edge depth shadow following the sliding top page (0 FBOs, <0.03ms GPU).
                val trForShadow = activeTransition
                if (trForShadow != null && !reducedMotion) {
                    Box(
                        Modifier
                            .width(edgeShadowWidth)
                            .fillMaxHeight()
                            .zIndex(1f)
                            .graphicsLayer {
                                val p = slideProgress.value
                                translationX = NavStackTransitionMath.topTranslationXPx(
                                    progress = p,
                                    direction = trForShadow.direction,
                                    widthPx = widthPx,
                                ) - edgeShadowWidthPx
                                alpha = NavStackTransitionMath.edgeShadowAlpha(p)
                            }
                            .background(edgeShadowBrush),
                    )
                }
            }
        }

        overlay?.invoke(this, navFreeze)
    }
}
