package dev.agentsanywhere.v3.ui

import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AABrandMetrics
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassMode
import dev.agentsanywhere.v3.design.GlassToolbarAction
import dev.agentsanywhere.v3.design.GlassToolbarGroup
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.imeAwareBottomPadding
import dev.agentsanywhere.v3.design.rememberRestingBottomSafeInset
import dev.anywherelabs.uikit.TopEdge
import dev.anywherelabs.uikit.rememberSoftEdgeBackdrop
import kotlinx.coroutines.flow.collectLatest
import kotlin.math.abs

/**
 * Layer-3 Generic Embedded WebView Page + Native Liquid Glass TopBar.
 * Mirrors iOS `EmbeddedWebPageViewController`:
 * - Used by Device Detail (`/embed` kind=`device`) and Cloud Drive (`/embed` kind=`drive`).
 * - Top navigation bar, status dot/green lock, and top-right actions (`chrome.actions`) are 100%
 *   native Jetpack Compose Liquid Glass; WebView content scrolls cleanly beneath the frosted top edge.
 * - Handles inner WebView back stack via `bridge.canGoBack` + Android system Back gesture.
 */
@Composable
fun EmbeddedWebPage(
    state: AppState,
    ownerKey: String,
    defaultTitle: String = "",
    defaultSubtitle: String? = null,
    showTitle: Boolean = false,
    deviceDotColor: androidx.compose.ui.graphics.Color? = null,
    showGreenLock: Boolean = false,
    isSplitLayout: Boolean,
    onOpenDrawer: () -> Unit,
    trailingToolbar: (@Composable () -> Unit)? = null,
    topBanner: (@Composable () -> Unit)? = null,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val context = LocalContext.current
    val config = LocalConfiguration.current
    val density = LocalDensity.current
    val bridge = state.webPool.main
    val backdrop = if (LocalGlassMode.current == GlassMode.Blur) rememberLayerBackdrop() else null

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val restingBottomSafe = rememberRestingBottomSafeInset()
    val hasTerminalBar = ownerKey.startsWith("device:") && state.mainHasActiveTerminals
    val terminalBarHeightDpState = remember { mutableFloatStateOf(0f) }
    val headerHeight = statusTop + AAMetrics.toolbarHeight + 12.dp
    val hasTopBanner = topBanner != null
    val contentTopInset = headerHeight + if (hasTopBanner) 46.dp else 0.dp

    val reduceMotion = remember(config) {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
    LaunchedEffect(dark, contentTopInset, restingBottomSafe, hasTerminalBar, config.fontScale, reduceMotion, bridge.isReady) {
        snapshotFlow { terminalBarHeightDpState.floatValue }.collectLatest { barH ->
            val bottomDp = if (hasTerminalBar) {
                barH.takeIf { it > 0f } ?: (restingBottomSafe.value + 54f)
            } else {
                restingBottomSafe.value
            }
            bridge.setTheme(
                dark = dark,
                topDp = contentTopInset.value,
                bottomDp = bottomDp,
                fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
                reduceMotion = reduceMotion,
                highContrast = false,
            )
            if (bridge.isReady) {
                bridge.setSafeTop(statusTop.value)
            }
        }
    }

    // Consume system Back when embedded page has inner history (e.g. Drive subfolder)
    BackHandler(enabled = bridge.canGoBack) {
        bridge.triggerAction("nav.back")
    }

    val title = bridge.barTitle?.takeIf { it.isNotBlank() } ?: defaultTitle
    val subtitle = bridge.barSubtitle?.takeIf { it.isNotBlank() } ?: defaultSubtitle
    val actions = bridge.barActions

    CompositionLocalProvider(LocalWebBackdrop provides backdrop) {
        Box(Modifier.fillMaxSize().background(c.background)) {
            WebViewHost(
                bridge = bridge,
                owner = ownerKey,
                modifier = Modifier.fillMaxSize(),
                backdrop = backdrop,
                suppressWebViewImeInsets = hasTerminalBar,
            )

            if (!bridge.chromeModalOpen) {
                val topBarBackdrop = rememberSoftEdgeBackdrop(backdrop)
                Box(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                    TopEdge(
                        start = headerHeight + AAMetrics.topEdgeBelowHeader,
                        safeInset = statusTop,
                        compositeBackdrop = topBarBackdrop,
                    )
                    CompositionLocalProvider(LocalWebBackdrop provides (topBarBackdrop ?: backdrop)) {
                    Column(Modifier.fillMaxWidth()) {
                        run {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .windowInsetsPadding(WindowInsets.statusBars)
                                    .padding(horizontal = AAMetrics.toolbarHorizontalInset, vertical = 6.dp)
                                    .claimTouches(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(AAMetrics.toolbarTitleGap),
                            ) {
                                if (bridge.canGoBack) {
                                    GlassCircleButton(
                                        symbol = "ChevronLeft",
                                        label = "返回",
                                        onClick = { bridge.triggerAction("nav.back") },
                                    )
                                } else {
                                    GlassCircleButton(
                                        symbol = "TextAlignStart",
                                        label = if (isSplitLayout) "切换侧栏" else "打开侧栏",
                                        onClick = onOpenDrawer,
                                    )
                                }

                                if (showTitle) {
                                    Column(Modifier.weight(1f)) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            if (deviceDotColor != null) {
                                                Box(Modifier.size(8.dp).clip(CircleShape).background(deviceDotColor))
                                            }
                                            AAText(title, font = AAFonts.headline, color = c.label, maxLines = 1, modifier = Modifier.weight(1f, fill = false))
                                            if (showGreenLock) {
                                                AASymbol("Lock", size = AABrandMetrics.toolbarStatusIcon, tint = c.green)
                                            }
                                        }
                                        if (!subtitle.isNullOrBlank()) {
                                            AAText(subtitle, font = AAFonts.caption, color = c.controlSecondaryLabel, maxLines = 1)
                                        }
                                    }
                                } else {
                                    Spacer(Modifier.weight(1f))
                                }

                                if (trailingToolbar != null) {
                                    trailingToolbar()
                                } else if (actions.size == 1) {
                                    val act = actions[0]
                                    GlassCircleButton(
                                        symbol = act.symbol,
                                        label = act.label,
                                        onClick = { if (act.disabled != true) bridge.triggerAction(act.id) },
                                    )
                                } else if (actions.size > 1) {
                                    GlassToolbarGroup { interaction ->
                                        for (act in actions.take(3)) {
                                            GlassToolbarAction(
                                                symbol = act.symbol,
                                                label = act.label,
                                                interaction = interaction,
                                                enabled = act.disabled != true,
                                                onClick = { if (act.disabled != true) bridge.triggerAction(act.id) },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                        if (topBanner != null) {
                            Box(
                                Modifier
                                    .align(Alignment.CenterHorizontally)
                                    .padding(top = 6.dp, start = 18.dp, end = 18.dp),
                            ) {
                                topBanner()
                            }
                        }
                    }
                    }
                }
            }
            // Floating Liquid Glass Terminal Extra-Keys bar when viewing a live terminal on Device Detail
            if (hasTerminalBar) {
                Box(
                    Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .onGloballyPositioned { coords ->
                            val next = with(density) { coords.size.height.toDp().value }
                            if (abs(terminalBarHeightDpState.floatValue - next) >= 1f) {
                                terminalBarHeightDpState.floatValue = next
                            }
                        }
                        .imeAwareBottomPadding(restingGap = 10.dp, imeGap = 8.dp)
                        .padding(start = 14.dp, end = 14.dp, top = 10.dp)
                        .claimTouches(),
                ) {
                    TerminalExtraKeysBar(
                        onSendKey = { key, ctrl, alt, shift ->
                            bridge.send(NativeToWebMessage.TermKey(key = key, ctrl = ctrl, alt = alt, shift = shift))
                        },
                    )
                }
            }
        }
    }
}
