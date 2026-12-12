package dev.agentsanywhere.v3.ui

import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.kyant.backdrop.backdrops.LayerBackdrop
import com.kyant.backdrop.backdrops.layerBackdrop
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.glass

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
) {
    DisposableEffect(bridge, owner) {
        bridge.host = owner
        onDispose { if (bridge.host == owner) bridge.host = null }
    }

    val webModifier = Modifier
        .fillMaxSize()
        .let { if (backdrop != null) it.layerBackdrop(backdrop) else it }

    // IMPORTANT: `layerBackdrop(backdrop)` MUST wrap ONLY the AndroidView layer — never wrap
    // `Phase.Failed`'s `.glass()` overlay, or Kyant's backdrop creates a cyclic RenderNode graph
    // that overflows HWUI's `RenderNode::prepareTreeImpl` stack.
    Box(modifier) {
        AndroidView(
            factory = { context -> FrameLayout(context) },
            modifier = webModifier.graphicsLayer { alpha = if (bridge.isReady) 1f else 0f },
            update = { frame ->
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
        when (val phase = bridge.phase) {
            NativeWebViewBridge.Phase.Ready -> Unit
            NativeWebViewBridge.Phase.Loading -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    AASpinner(20.dp)
                }
            }
            is NativeWebViewBridge.Phase.Failed -> {
                Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                    Column(
                        Modifier
                            .widthIn(max = 340.dp)
                            .glass(continuousRect(28.dp))
                            .padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        AASymbol("TriangleAlert", size = 28.dp, tint = AA.colors.orange)
                        AAText("渲染器异常", font = AAFonts.headline)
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
