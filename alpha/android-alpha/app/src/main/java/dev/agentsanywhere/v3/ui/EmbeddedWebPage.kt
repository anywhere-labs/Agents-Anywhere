package dev.agentsanywhere.v3.ui

import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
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
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.design.AABrandMetrics
import dev.anywherelabs.uikit.BackdropPolicy
import dev.anywherelabs.uikit.GlassIconButton
import dev.anywherelabs.uikit.GlassToolbarGroup
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.NavigationPage
import dev.anywherelabs.uikit.SoftEdge
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.imeAwareBottomPadding
import kotlinx.coroutines.flow.collectLatest
import kotlin.math.abs

/**
 * Layer-3 Generic Embedded WebView Page + Native Liquid Glass TopBar built on [NavigationPage].
 * Mirrors iOS `EmbeddedWebPageViewController`:
 * - Used by Device Detail (`/embed` kind=`device`) and Cloud Drive (`/embed` kind=`drive`).
 * - Top navigation bar, status dot/green lock, and top-right actions (`chrome.actions`) are 100%
 *   native Jetpack Compose Liquid Glass; WebView content scrolls cleanly beneath the frosted top edge.
 * - Shares measured [dev.anywherelabs.uikit.NavigationInsets] directly with the WebView bridge once
 *   `insets.measured` is `true`, eliminating hand-calculated `statusTop + toolbarHeight + 12.dp` math.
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
    val c = UIKit.colors
    val dark = LocalDark.current
    val context = LocalContext.current
    val config = LocalConfiguration.current
    val density = LocalDensity.current
    val bridge = state.webPool.main

    val hasTerminalBar = ownerKey.startsWith("device:") && state.mainHasActiveTerminals
    val terminalBarHeightDpState = remember { mutableFloatStateOf(0f) }

    val reduceMotion = remember(config) {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }

    // Consume system Back when embedded page has inner history (e.g. Drive subfolder)
    BackHandler(enabled = bridge.canGoBack) {
        bridge.triggerAction("nav.back")
    }

    val title = bridge.barTitle?.takeIf { it.isNotBlank() } ?: defaultTitle
    val subtitle = bridge.barSubtitle?.takeIf { it.isNotBlank() } ?: defaultSubtitle
    val actions = bridge.barActions
    val showChrome = !bridge.chromeModalOpen

    NavigationPage(
        backdrop = BackdropPolicy.Live,
        background = c.background,
        showTopBar = showChrome,
        topEdge = if (showChrome) SoftEdge.Automatic else SoftEdge.Disabled,
        leading = {
            if (bridge.canGoBack) {
                GlassIconButton(
                    symbol = "ChevronLeft",
                    label = "返回",
                    onClick = { bridge.triggerAction("nav.back") },
                )
            } else {
                GlassIconButton(
                    symbol = "TextAlignStart",
                    label = if (isSplitLayout) "切换侧栏" else "打开侧栏",
                    onClick = onOpenDrawer,
                )
            }
        },
        titleContent = if (showTitle) {
            {
                Column(Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (deviceDotColor != null) {
                            Box(Modifier.size(8.dp).clip(CircleShape).background(deviceDotColor))
                        }
                        UIKitText(
                            title,
                            font = UIKitFonts.headline,
                            color = c.label,
                            maxLines = 1,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (showGreenLock) {
                            UIKitSymbol("Lock", size = AABrandMetrics.toolbarStatusIcon, tint = c.green)
                        }
                    }
                    if (!subtitle.isNullOrBlank()) {
                        UIKitText(subtitle, font = UIKitFonts.caption, color = c.controlSecondaryLabel, maxLines = 1)
                    }
                }
            }
        } else {
            null
        },
        trailing = {
            if (trailingToolbar != null) {
                trailingToolbar()
            } else if (actions.size == 1) {
                val act = actions[0]
                GlassIconButton(
                    symbol = act.symbol,
                    label = act.label,
                    enabled = act.disabled != true,
                    onClick = { if (act.disabled != true) bridge.triggerAction(act.id) },
                )
            } else if (actions.size > 1) {
                GlassToolbarGroup {
                    for (act in actions.take(3)) {
                        Action(
                            symbol = act.symbol,
                            label = act.label,
                            enabled = act.disabled != true,
                        ) {
                            if (act.disabled != true) bridge.triggerAction(act.id)
                        }
                    }
                }
            }
        },
        banner = topBanner,
        floatingOverlay = if (hasTerminalBar) {
            {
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
        } else {
            null
        },
    ) { insets ->
        LaunchedEffect(dark, insets, hasTerminalBar, config.fontScale, reduceMotion, bridge.isReady) {
            if (!insets.measured) return@LaunchedEffect
            snapshotFlow { terminalBarHeightDpState.floatValue }.collectLatest { barH ->
                val bottomDp = if (hasTerminalBar) {
                    barH.takeIf { it > 0f } ?: (insets.safeBottom.value + 54f)
                } else {
                    insets.bottomContentInset.value
                }
                bridge.setTheme(
                    dark = dark,
                    topDp = insets.topContentInset.value,
                    bottomDp = bottomDp,
                    fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
                    reduceMotion = reduceMotion,
                    highContrast = false,
                )
                if (bridge.isReady) {
                    bridge.setSafeTop(insets.safeTop.value)
                }
            }
        }

        WebViewHost(
            bridge = bridge,
            owner = ownerKey,
            modifier = Modifier.fillMaxSize(),
            suppressWebViewImeInsets = hasTerminalBar,
            pauseWhenOccluded = true,
        )
    }
}
