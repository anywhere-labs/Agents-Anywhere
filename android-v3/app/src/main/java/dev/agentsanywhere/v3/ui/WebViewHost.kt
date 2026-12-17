package dev.agentsanywhere.v3.ui

import android.content.Context
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import com.kyant.backdrop.backdrops.LayerBackdrop
import com.kyant.backdrop.backdrops.layerBackdrop
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.LocalNestedGlass
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass

private class WebViewContainerFrameLayout(context: Context) : FrameLayout(context) {
    var installedImeCallback: WindowInsetsAnimationCompat.Callback? = null
}

/**
 * Hosts a [NativeWebViewBridge] inside Compose edge-to-edge with zero pointer interception.
 * When [backdrop] is provided, records the WebView's hardware layer for Kyant Liquid Glass
 * sampling above it (TopBar, ApprovalDock, Composer).
 */
@Composable
fun WebViewHost(
    bridge: NativeWebViewBridge,
    owner: Any,
    modifier: Modifier = Modifier,
    backdrop: LayerBackdrop? = null,
    imeAnimationCallback: WindowInsetsAnimationCompat.Callback? = null,
    suppressWebViewImeInsets: Boolean = false,
) {
    DisposableEffect(bridge, owner) {
        bridge.host = owner
        onDispose {
            if (bridge.host == owner) {
                bridge.host = null
                bridge.onHostDetached()
            }
        }
    }

    // IMPORTANT:
    // 1. `layerBackdrop(backdrop)` MUST wrap ONLY the WebView canvas — never wrap `Phase.Failed`'s
    //    `.glass()` overlay, or Kyant's backdrop creates a cyclic RenderNode graph that overflows
    //    HWUI's `RenderNode::prepareTreeImpl` stack.
    // 2. `.background(AA.colors.background)` MUST sit INSIDE `.layerBackdrop(backdrop)` because
    //    `NativeWebViewBridge` sets `WebView` transparent (for zero-flash theme switches). Without an
    //    opaque background inside the recorded GraphicsLayer, `backdrop` records alpha=0 pixels around
    //    every letter, causing `TopEdge` variable blur and Liquid Glass capsules (`Composer`, `[+]`,
    //    `[↓ 到底部]`, toolbar buttons) to composite semi-transparently and leak the sharp live WebView
    //    straight through!
    Box(
        modifier.onGloballyPositioned { coords ->
            if (bridge.host == owner) {
                val pos = coords.positionInRoot()
                val next = pos.x to pos.y
                if (bridge.hostOriginInRootPx != next) {
                    bridge.hostOriginInRootPx = next
                }
            }
        },
    ) {
        Box(
            Modifier
                .fillMaxSize()
                .let { if (backdrop != null) it.layerBackdrop(backdrop) else it }
                .background(AA.colors.background),
        ) {
            // Keep `SheetWV` (`backdrop == null`) free of any extra Compose GraphicsLayer once ready so
            // Chromium's cc compositor draws directly into the window hierarchy with zero extra RenderNodes.
            val androidViewModifier = if (backdrop != null || !bridge.isReady) {
                Modifier
                    .fillMaxSize()
                    .graphicsLayer { alpha = if (bridge.isReady) 1f else 0f }
            } else {
                Modifier.fillMaxSize()
            }
            AndroidView(
                factory = { context -> WebViewContainerFrameLayout(context).apply { clipChildren = true } },
                modifier = androidViewModifier,
                update = { frame ->
                    bridge.setSuppressWebViewImeInsets(suppressWebViewImeInsets)
                    // Only reinstall `WindowInsetsAnimationCompat.Callback` when the callback instance
                    // actually changes; re-calling `setWindowInsetsAnimationCallback` on recomposition
                    // allocates a fresh `ProxyCallback` and can drop an in-flight IME `onEnd`!
                    if (frame.installedImeCallback !== imeAnimationCallback) {
                        frame.installedImeCallback = imeAnimationCallback
                        ViewCompat.setWindowInsetsAnimationCallback(frame, imeAnimationCallback)
                    }
                    val view = bridge.webView
                    @Suppress("UNUSED_VARIABLE") val gen = bridge.generation
                    if (bridge.host == owner && view != null && view.parent !== frame) {
                        (view.parent as? ViewGroup)?.removeView(view)
                        frame.removeAllViews()
                        frame.addView(
                            view,
                            FrameLayout.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT,
                            ),
                        )
                        bridge.onHostAttached()
                    }
                },
            )
        }
        when (val phase = bridge.phase) {
            NativeWebViewBridge.Phase.Ready -> Unit
            NativeWebViewBridge.Phase.Loading -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    AASpinner(20.dp)
                }
            }
            is NativeWebViewBridge.Phase.Failed -> {
                Box(Modifier.fillMaxSize().claimTouches().padding(24.dp), contentAlignment = Alignment.Center) {
                    Column(
                        Modifier
                            .widthIn(max = 340.dp)
                            .glass(continuousRect(28.dp))
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CompositionLocalProvider(LocalNestedGlass provides true) {
                            AASymbol("TriangleAlert", size = 28.dp, tint = AA.colors.orange)
                            AAText("页面暂时无法显示", font = AAFonts.headline)
                            AAText(
                                phase.message,
                                font = AAFonts.subheadline,
                                color = AA.colors.secondaryLabel,
                                align = TextAlign.Center,
                            )
                            GlassButton("重试", onClick = { bridge.load() })
                        }
                    }
                }
            }
        }
    }
}
