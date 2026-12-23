package dev.agentsanywhere.v3.ui

import android.content.Context
import android.graphics.Canvas
import android.view.View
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
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.anywherelabs.uikit.BackdropInvalidator
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassButtonStyle
import dev.anywherelabs.uikit.LocalBackdropInvalidator
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.LocalModalInputBlocked
import dev.anywherelabs.uikit.LocalSurfaceState
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.glass
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest

private class WebViewContainerFrameLayout(context: Context) : FrameLayout(context) {
    var installedImeCallback: WindowInsetsAnimationCompat.Callback? = null
    var backdropInvalidator: BackdropInvalidator? = null
    private var modalInputBlocked = false
    private var savedDescendantFocusability: Int = descendantFocusability
    private var savedImportantForAccessibility: Int = importantForAccessibility

    fun setModalInputBlocked(blocked: Boolean) {
        if (modalInputBlocked == blocked) return
        modalInputBlocked = blocked
        if (blocked) {
            savedDescendantFocusability = descendantFocusability
            savedImportantForAccessibility = importantForAccessibility
            descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
            for (i in 0 until childCount) {
                val child = getChildAt(i)
                if (child.hasFocus()) child.clearFocus()
            }
            if (hasFocus()) clearFocus()
        } else {
            descendantFocusability = savedDescendantFocusability
            importantForAccessibility = savedImportantForAccessibility
        }
    }

    override fun dispatchDraw(canvas: Canvas) {
        super.dispatchDraw(canvas)
        backdropInvalidator?.invalidateContent()
    }
}

/**
 * Acquires the on-demand auxiliary Sheet WebView strictly AFTER any enclosing `ModalSheet` or
 * `SheetNavigationStack` slide-in spring settles (`LocalSurfaceState.awaitActive()`), preventing
 * cold Chromium `WebView` creation from stalling Frame 0 of the slide animation.
 */
@Composable
fun rememberDeferredSheetBridge(
    state: AppState,
    vararg keys: Any?,
): NativeWebViewBridge? {
    val surfaceState = LocalSurfaceState.current
    var bridge by remember(*keys) { mutableStateOf(state.webPool.sheetIfCreated) }
    LaunchedEffect(state, surfaceState, *keys) {
        if (bridge != null) return@LaunchedEffect
        val existing = state.webPool.sheetIfCreated
        if (existing != null) {
            bridge = existing
            return@LaunchedEffect
        }
        surfaceState.awaitActive()
        bridge = state.acquireSheetBridge()
    }
    return bridge
}

/**
 * Hosts a [NativeWebViewBridge] inside Compose edge-to-edge with zero pointer interception.
 * - Automatically hooks into enclosing [GlassStage]'s [LocalBackdropInvalidator] via
 *   `WebViewContainerFrameLayout.dispatchDraw` so shared pyramid & glass controls update at 120Hz
 *   during WebView scroll and burn 0 frames when idle.
 * - When [pauseWhenOccluded] is `true`, automatically subscribes to [LocalSurfaceState.isOccludedOrHidden]
 *   and pauses Chromium rendering after a 150ms grace window (preserving live theme/font paints and
 *   keeping background conversation frames at 0 fps underneath sheets/alerts/menus).
 * - Owns zero full-screen `.background()` fill (enclosing [GlassStage] or [ModalSheet] owns the sole fill).
 */
@Composable
fun WebViewHost(
    bridge: NativeWebViewBridge,
    owner: Any,
    modifier: Modifier = Modifier,
    imeAnimationCallback: WindowInsetsAnimationCompat.Callback? = null,
    suppressWebViewImeInsets: Boolean = false,
    pauseWhenOccluded: Boolean = false,
) {
    val backdropInvalidator = LocalBackdropInvalidator.current
    val surfaceState = LocalSurfaceState.current
    val modalInputBlocked = LocalModalInputBlocked.current
    val dark = LocalDark.current
    val fontScale = LocalConfiguration.current.fontScale
    val latestDark by rememberUpdatedState(dark)
    val latestFontScale by rememberUpdatedState(fontScale)

    DisposableEffect(bridge, owner) {
        bridge.host = owner
        onDispose {
            if (bridge.host == owner) {
                bridge.host = null
                bridge.onHostDetached()
            }
            if (pauseWhenOccluded) {
                bridge.setRenderingPaused(false)
            }
        }
    }

    if (pauseWhenOccluded) {
        LaunchedEffect(bridge, surfaceState) {
            snapshotFlow {
                Triple(
                    surfaceState.isOccludedOrHidden && bridge.isReady,
                    latestDark,
                    latestFontScale,
                )
            }.collectLatest { (shouldPause, _, _) ->
                if (!shouldPause) {
                    bridge.setRenderingPaused(false)
                } else {
                    // Let initial backdrop capture or live theme/font updates finish painting into
                    // Chromium's surface before pausing background rendering underneath the overlay.
                    bridge.setRenderingPaused(false)
                    delay(150L)
                    bridge.setRenderingPaused(true)
                }
            }
        }
    }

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
        val androidViewModifier = if (!bridge.isReady) {
            Modifier
                .fillMaxSize()
                .graphicsLayer { alpha = 0f }
        } else {
            Modifier.fillMaxSize()
        }
        AndroidView(
            factory = { context -> WebViewContainerFrameLayout(context).apply { clipChildren = true } },
            modifier = androidViewModifier,
            update = { frame ->
                frame.backdropInvalidator = backdropInvalidator
                frame.setModalInputBlocked(modalInputBlocked)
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
        when (val phase = bridge.phase) {
            NativeWebViewBridge.Phase.Ready -> Unit
            NativeWebViewBridge.Phase.Loading -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    UIKitSpinner(20.dp)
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
                        UIKitSymbol("TriangleAlert", size = 28.dp, tint = UIKit.colors.orange)
                        UIKitText("页面暂时无法显示", font = UIKitFonts.headline)
                        UIKitText(
                            phase.message,
                            font = UIKitFonts.subheadline,
                            color = UIKit.colors.secondaryLabel,
                            align = TextAlign.Center,
                        )
                        GlassButton("重试", style = GlassButtonStyle.Subtle) { bridge.load() }
                    }
                }
            }
        }
    }
}
