package dev.anywherelabs.uikit

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Stable
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import kotlin.math.roundToInt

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

    val backStack: List<T> get() = entries
    val current: T get() = entries.last()
    val depth: Int get() = (entries.size - 1).coerceAtLeast(0)
    val canPop: Boolean get() = entries.size > 1

    fun push(page: T) {
        if (entries.lastOrNull() != page) {
            entries.add(page)
        }
    }

    fun pop(): Boolean {
        if (entries.size <= 1) return false
        entries.removeAt(entries.lastIndex)
        return true
    }

    fun popToRoot() {
        while (entries.size > 1) {
            entries.removeAt(entries.lastIndex)
        }
    }

    fun replaceTop(page: T) {
        entries[entries.lastIndex] = page
    }

    fun reset(pages: List<T>) {
        require(pages.isNotEmpty()) { "NavigationStackState.reset requires at least one root page." }
        if (entries.size == pages.size && entries.indices.all { entries[it] == pages[it] }) return
        entries.clear()
        entries.addAll(pages)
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
    }
}

@Composable
fun <T> rememberNavigationStack(root: T, vararg initialPushed: T): NavigationStackState<T> =
    remember {
        NavigationStackState(buildList {
            add(root)
            addAll(initialPushed)
        })
    }

/**
 * Stateful iOS `NavigationStack` inside a [ModalSheet]:
 * automatically wires Android system [BackHandler] when [NavigationStackState.canPop] is true,
 * drives spring parallax push/pop transitions, and keeps the top-right Liquid Glass `[×]` (or custom
 * [trailingContent]) live-refracting over sliding pages via `navContentBackdrop`.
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
    SheetNavigationStack(
        currentPage = stack.current,
        depth = stack.depth,
        onClose = onClose,
        modifier = modifier,
        showCloseButton = showCloseButton,
        trailingContent = trailingContent,
        pageContent = pageContent,
    )
}

/**
 * Stateless iOS `UINavigationController` / `NavigationStack` inside a [ModalSheet]:
 * - **Push** (`depth` grows): new page slides full-width from the right edge (`+fullWidth → 0`) ON TOP
 *   of the previous page (which shifts left `-0.30 * fullWidth` with subtle dim).
 * - **Pop** (`depth` shrinks): top page slides full-width off to the right (`0 → +fullWidth`) ON TOP
 *   of the returning page sliding back in from `-0.30 * fullWidth → 0`.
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
    val c = UIKit.colors
    val reducedMotion = LocalReducedMotion.current
    val pushSpring = iosSpring<IntOffset>(
        response = UIKitMotion.navPushSpring.response,
        dampingRatio = UIKitMotion.navPushSpring.dampingRatio,
        visibilityThreshold = IntOffset(1, 1),
    )
    val popSpring = iosSpring<IntOffset>(
        response = UIKitMotion.navPopSpring.response,
        dampingRatio = UIKitMotion.navPopSpring.dampingRatio,
        visibilityThreshold = IntOffset(1, 1),
    )
    val fadeSpec = UIKitMotion.iosTween<Float>(200)
    val reducedFadeSpec = UIKitMotion.iosTween<Float>(UIKitMotion.reducedMotionFadeMs)

    val sheetFreeze = LocalBackdropFreeze.current

    Box(modifier.fillMaxSize()) {
        AnimatedContent(
            targetState = Pair(depth, currentPage),
            modifier = Modifier.fillMaxSize(),
            transitionSpec = {
                if (reducedMotion) {
                    ContentTransform(
                        targetContentEnter = fadeIn(animationSpec = reducedFadeSpec),
                        initialContentExit = fadeOut(animationSpec = reducedFadeSpec),
                        targetContentZIndex = targetState.first.toFloat(),
                    )
                } else {
                    val pushing = targetState.first >= initialState.first
                    if (pushing) {
                        val enter = slideInHorizontally(animationSpec = pushSpring) { fullWidth -> fullWidth }
                        val exit = slideOutHorizontally(animationSpec = pushSpring) { fullWidth -> -(fullWidth * 0.30f).roundToInt() } +
                            fadeOut(animationSpec = fadeSpec, targetAlpha = 0.72f)
                        ContentTransform(
                            targetContentEnter = enter,
                            initialContentExit = exit,
                            targetContentZIndex = targetState.first.toFloat(),
                        )
                    } else {
                        val enter = slideInHorizontally(animationSpec = popSpring) { fullWidth -> -(fullWidth * 0.30f).roundToInt() } +
                            fadeIn(animationSpec = fadeSpec, initialAlpha = 0.72f)
                        val exit = slideOutHorizontally(animationSpec = popSpring) { fullWidth -> fullWidth }
                        ContentTransform(
                            targetContentEnter = enter,
                            initialContentExit = exit,
                            targetContentZIndex = targetState.first.toFloat(),
                        )
                    }
                }
            },
            label = "sheetNavStack",
        ) { (_, page) ->
            Column(Modifier.fillMaxSize().background(c.sheetBackgroundOpaque)) {
                pageContent(page)
            }
        }

        if (trailingContent != null || showCloseButton) {
            val corners = LocalSheetCornerMetrics.current
            val notifyDismissing = LocalSheetNotifyDismissing.current
            val hitBoxEdgeOffset = ((48.dp - UIKitMetrics.toolbarButtonDiameter) * 0.5f).coerceAtLeast(0.dp)
            // Keep `LocalWebBackdrop` inherited (`null` inside `ModalSheet`) so pinned `[×]` and trailing
            // glass controls use zero-FBO analytical `staticLiquidGlass` without recording a full-screen
            // offscreen copy of the entire navigation stack on every open & animation frame.
            CompositionLocalProvider(
                LocalBackdropFreeze provides sheetFreeze,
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
    }
}
