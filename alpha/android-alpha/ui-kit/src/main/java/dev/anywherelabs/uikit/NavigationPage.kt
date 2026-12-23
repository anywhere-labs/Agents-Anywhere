package dev.anywherelabs.uikit

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Single source of truth for top/bottom navigation chrome clearance produced by [NavigationPage].
 *
 * Guarantees consistent geometry across Compose scroll lists and hybrid `WebView` pages:
 * - [contentPadding] covers the active top bar + banner (or [safeTop] when the top bar is hidden)
 *   and active bottom bar (or [safeBottom] when absent), and **never** includes the 40dp soft-edge skirt.
 * - [measured] becomes `true` once active bars have completed Frame 0 layout so WebView bridges can
 *   avoid submitting premature `0.dp` insets.
 */
@Immutable
data class NavigationInsets(
    val contentPadding: PaddingValues,
    val safeTop: Dp,
    val safeBottom: Dp,
    val topBarHeight: Dp,
    val bannerHeight: Dp,
    val bottomBarHeight: Dp,
    val measured: Boolean,
) {
    /** Total top content clearance (`max(safeTop, topBarHeight + bannerHeight)`). */
    val topContentInset: Dp get() = contentPadding.calculateTopPadding()

    /** Total bottom content clearance (`max(safeBottom, bottomBarHeight)`). */
    val bottomContentInset: Dp get() = contentPadding.calculateBottomPadding()
}

/** Pure JVM-testable geometry policy backing [NavigationPage] & [NavigationInsets]. */
internal object NavigationInsetsPolicy {
    fun compute(
        safeTop: Dp,
        safeBottom: Dp,
        hasTopBar: Boolean,
        measuredTopBarHeight: Dp,
        hasBanner: Boolean,
        measuredBannerHeight: Dp,
        hasBottomBar: Boolean,
        measuredBottomBarHeight: Dp,
    ): NavigationInsets {
        val clampedSafeTop = safeTop.coerceAtLeast(0.dp)
        val clampedSafeBottom = safeBottom.coerceAtLeast(0.dp)
        val topBarH = if (hasTopBar) measuredTopBarHeight.coerceAtLeast(0.dp) else 0.dp
        val bannerH = if (hasTopBar && hasBanner) measuredBannerHeight.coerceAtLeast(0.dp) else 0.dp
        val bottomBarH = if (hasBottomBar) measuredBottomBarHeight.coerceAtLeast(0.dp) else 0.dp

        val topReady = !hasTopBar || topBarH > 0.dp
        val bannerReady = !(hasTopBar && hasBanner) || bannerH > 0.dp
        val bottomReady = !hasBottomBar || bottomBarH > 0.dp
        val measured = topReady && bannerReady && bottomReady

        // When topBar is shown, its container already applies `windowInsetsPadding(statusBars)`,
        // so `topBarH` includes `safeTop`. Still coerceAtLeast(safeTop) so Frame 0 never underlaps status bar.
        val topInset = maxOf(clampedSafeTop, topBarH + bannerH)
        val bottomInset = maxOf(clampedSafeBottom, bottomBarH)

        return NavigationInsets(
            contentPadding = PaddingValues(top = topInset, bottom = bottomInset),
            safeTop = clampedSafeTop,
            safeBottom = clampedSafeBottom,
            topBarHeight = topBarH,
            bannerHeight = bannerH,
            bottomBarHeight = bottomBarH,
            measured = measured,
        )
    }
}

/**
 * Layer-1 standard navigation page built on [GlassStage].
 *
 * Eliminates hand-calculated `statusTop + toolbarHeight + 12.dp + 40.dp` math and double-padding bugs:
 * - Automatically applies status-bar insets, standardized toolbar horizontal/vertical padding, and
 *   `.claimTouches()` so taps on navigation chrome never bleed into underlying content.
 * - Measures actual top bar, optional [banner], and optional [bottomBar] heights and delivers one
 *   canonical [NavigationInsets] object to [content] (usable directly by both `LazyColumn` and `WebView`).
 * - Configures progressive [SoftEdge] blur automatically above scrolling content (40dp skirt excluded
 *   from [NavigationInsets.contentPadding]).
 * - Complex custom layouts (e.g. a chat workspace with custom floating composers) may drop down to
 *   Layer-3 [GlassStage] directly.
 */
@Composable
fun NavigationPage(
    modifier: Modifier = Modifier,
    title: String? = null,
    subtitle: String? = null,
    titleContent: (@Composable RowScope.() -> Unit)? = null,
    leading: (@Composable () -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    banner: (@Composable () -> Unit)? = null,
    bottomBar: (@Composable BoxScope.() -> Unit)? = null,
    floatingOverlay: (@Composable BoxScope.() -> Unit)? = null,
    showTopBar: Boolean = true,
    backdrop: BackdropPolicy = BackdropPolicy.Live,
    background: Color = UIKit.colors.background,
    topEdge: SoftEdge = if (showTopBar) SoftEdge.Automatic else SoftEdge.Disabled,
    bottomEdge: SoftEdge = if (bottomBar != null) SoftEdge.Automatic else SoftEdge.Disabled,
    content: @Composable BoxScope.(insets: NavigationInsets) -> Unit,
) {
    val c = UIKit.colors
    val density = LocalDensity.current
    val safeTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val safeBottom = rememberRestingBottomSafeInset()

    var topRowHeightPx by remember { mutableIntStateOf(0) }
    var bannerHeightPx by remember { mutableIntStateOf(0) }
    var bottomBarHeightPx by remember { mutableIntStateOf(0) }
    if (!showTopBar && topRowHeightPx != 0) topRowHeightPx = 0
    if ((!showTopBar || banner == null) && bannerHeightPx != 0) bannerHeightPx = 0
    if (bottomBar == null && bottomBarHeightPx != 0) bottomBarHeightPx = 0

    val topBarHeightDp = with(density) { topRowHeightPx.toDp() }
    val bannerHeightDp = with(density) { bannerHeightPx.toDp() }
    val bottomBarHeightDp = with(density) { bottomBarHeightPx.toDp() }

    val insets = remember(
        safeTop,
        safeBottom,
        showTopBar,
        topBarHeightDp,
        banner != null,
        bannerHeightDp,
        bottomBar != null,
        bottomBarHeightDp,
    ) {
        NavigationInsetsPolicy.compute(
            safeTop = safeTop,
            safeBottom = safeBottom,
            hasTopBar = showTopBar,
            measuredTopBarHeight = topBarHeightDp,
            hasBanner = banner != null,
            measuredBannerHeight = bannerHeightDp,
            hasBottomBar = bottomBar != null,
            measuredBottomBarHeight = bottomBarHeightDp,
        )
    }

    GlassStage(
        modifier = modifier,
        backdrop = backdrop,
        background = background,
        topEdge = topEdge,
        bottomEdge = bottomEdge,
        topBar = if (showTopBar) {
            {
                Column(Modifier.fillMaxWidth()) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .onSizeChanged { if (it.height != topRowHeightPx) topRowHeightPx = it.height }
                            .windowInsetsPadding(WindowInsets.statusBars)
                            .defaultMinSize(minHeight = UIKitMetrics.toolbarHeight)
                            .padding(horizontal = UIKitMetrics.toolbarHorizontalInset, vertical = 6.dp)
                            .claimTouches(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(UIKitMetrics.toolbarTitleGap),
                    ) {
                        leading?.invoke()
                        when {
                            titleContent != null -> {
                                Row(
                                    Modifier.weight(1f),
                                    verticalAlignment = Alignment.CenterVertically,
                                    content = titleContent,
                                )
                            }
                            !title.isNullOrBlank() || !subtitle.isNullOrBlank() -> {
                                Column(Modifier.weight(1f)) {
                                    if (!title.isNullOrBlank()) {
                                        UIKitText(
                                            title,
                                            font = UIKitFonts.headline,
                                            color = c.label,
                                            maxLines = 1,
                                        )
                                    }
                                    if (!subtitle.isNullOrBlank()) {
                                        UIKitText(
                                            subtitle,
                                            font = UIKitFonts.caption,
                                            color = c.controlSecondaryLabel,
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                            else -> {
                                Spacer(Modifier.weight(1f))
                            }
                        }
                        trailing?.invoke()
                    }
                    if (banner != null) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .onSizeChanged { if (it.height != bannerHeightPx) bannerHeightPx = it.height }
                                .padding(top = 6.dp, start = 18.dp, end = 18.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            banner()
                        }
                    }
                }
            }
        } else {
            null
        },
        bottomBar = if (bottomBar != null) {
            {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .onSizeChanged { if (it.height != bottomBarHeightPx) bottomBarHeightPx = it.height },
                ) {
                    bottomBar()
                }
            }
        } else {
            null
        },
        floatingOverlay = floatingOverlay,
    ) {
        content(insets)
    }
}
