package dev.anywherelabs.uikit

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * Controls whether a [GlassStage] allocates a stage-level [SharedBackdropPyramid] for real-time
 * optical refraction or routes all child glass surfaces directly to the 0-FBO analytical static path.
 */
enum class BackdropPolicy {
    /** Pure/static canvas (modal sheets, centered new-session, fallback): 0 backdrop FBOs. */
    Static,

    /** Dynamic scrolling/WebView/media canvas: 1 shared 3-level blur pyramid + dirty version tracking. */
    Live,
}

/**
 * Progressive scroll-edge blur configuration hosted inside [GlassStage].
 * When [explicitHeight] is `null`, the total blur span automatically tracks the measured
 * `topBar`/`bottomBar` height plus [skirtDp] and stays invisible (`alpha = 0f`) until Frame 0
 * measurement completes, preventing first-frame `RenderEffect` size thrashing.
 */
@Immutable
data class SoftEdgeConfig(
    val enabled: Boolean = true,
    val safeInset: Dp = 0.dp,
    val skirtDp: Dp = 40.dp,
    val tintColor: Color? = null,
    val visibilityAlpha: (() -> Float)? = null,
    val explicitHeight: Dp? = null,
)

/**
 * Scene-centric Liquid Glass host (the sole glass container abstraction in `:ui-kit` v2):
 * 1. **Single canvas fill**: paints [background] once inside the capture layer (eliminating stacked
 *    multi-layer full-screen overdraw while ensuring transparent WebViews never capture `alpha = 0`).
 * 2. **Structural cycle prevention**: `topBar`, `bottomBar`, and `floatingOverlay` live as physical
 *    siblings strictly OUTSIDE the `content` capture subtree — cyclic `RenderNode` sampling is impossible.
 * 3. **1 shared pyramid per stage**: all [TopEdge], [BottomEdge], and child [Modifier.glass] controls
 *    share one `1/2 -> 1/4 -> 1/8` blur pyramid driven by `contentVersion` & `LocalSurfaceState`.
 * 4. **Stage-relative coordinates**: child controls sample at `posInStage` so whole-stage slides
 *    (`AdaptiveSplitShell`, `NavigationStack`, `ModalSheet`) incur zero invalidations.
 */
@Composable
fun GlassStage(
    modifier: Modifier = Modifier,
    backdrop: BackdropPolicy = BackdropPolicy.Static,
    background: Color = UIKit.colors.background,
    topEdge: SoftEdgeConfig? = null,
    bottomEdge: SoftEdgeConfig? = null,
    topBar: (@Composable BoxScope.() -> Unit)? = null,
    bottomBar: (@Composable BoxScope.() -> Unit)? = null,
    floatingOverlay: (@Composable BoxScope.() -> Unit)? = null,
    content: @Composable BoxScope.(innerPadding: PaddingValues) -> Unit,
) {
    val glassMode = LocalGlassMode.current
    val surfaceState = LocalSurfaceState.current
    val density = LocalDensity.current
    val wantsLive = backdrop == BackdropPolicy.Live && glassMode == GlassMode.Blur
    // Reclaim pyramid + capture FBOs when this stage is Hidden or settled-Occluded behind a modal
    // sheet (e.g. ConversationScreen covered by SettingsSheet, closed Sidebar, NavigationStack back-stack).
    // If already occluded/hidden on Frame 0, never allocate; if transitioning from visible -> occluded,
    // wait 220ms so modal entry motion finishes smoothly before stepping down to 0-FBO static fallback.
    var reclaimedWhileOccluded by remember(surfaceState) {
        mutableStateOf(surfaceState.isOccludedOrHidden)
    }
    LaunchedEffect(surfaceState) {
        snapshotFlow { surfaceState.isOccludedOrHidden }.collectLatest { hiddenOrOccluded ->
            if (!hiddenOrOccluded) {
                reclaimedWhileOccluded = false
            } else if (!reclaimedWhileOccluded) {
                if (surfaceState.phase == SurfacePhase.Hidden) {
                    reclaimedWhileOccluded = true
                } else {
                    delay(220L)
                    reclaimedWhileOccluded = true
                }
            }
        }
    }
    val isLive = wantsLive && !reclaimedWhileOccluded
    val stageEnv = remember { GlassStageEnvironment() }

    if (!isLive) {
        DisposableEffect(stageEnv) {
            stageEnv.resetCacheState()
            onDispose {}
        }
    }
    DisposableEffect(stageEnv) {
        onDispose { stageEnv.resetCacheState() }
    }

    var topBarHeightPx by remember { mutableIntStateOf(0) }
    var bottomBarHeightPx by remember { mutableIntStateOf(0) }
    // Clear stale measured heights immediately if a caller dynamically removes topBar/bottomBar.
    if (topBar == null && topBarHeightPx != 0) topBarHeightPx = 0
    if (bottomBar == null && bottomBarHeightPx != 0) bottomBarHeightPx = 0
    val topBarHeightDp = with(density) { topBarHeightPx.toDp() }
    val bottomBarHeightDp = with(density) { bottomBarHeightPx.toDp() }
    val innerPadding = remember(topBarHeightDp, bottomBarHeightDp) {
        PaddingValues(top = topBarHeightDp, bottom = bottomBarHeightDp)
    }

    Box(modifier.fillMaxSize().clipToBounds()) {
        // Layer 0 (Sibling 0): Single background fill + scrolling/WebView content inside capture layer.
        // Plain `graphicsLayer()` creates a zero-FBO DisplayList OwnedLayer boundary so invalidations
        // in Layer 1 (button press, soft-edge redraw) NEVER re-run BackdropCaptureNode.draw().
        val captureMod = if (isLive) {
            Modifier
                .fillMaxSize()
                .graphicsLayer()
                .backdropCapture(
                    surface = stageEnv.surface,
                    backgroundColor = background,
                    fillBackground = true,
                )
        } else {
            Modifier
                .fillMaxSize()
                .background(background)
        }
        CompositionLocalProvider(
            LocalBackdropInvalidator provides if (wantsLive) stageEnv.surface else null,
            LocalGlassStageEnv provides null,
            LocalActiveEdgeBand provides null,
            LocalGlassStageBarInsets provides innerPadding,
        ) {
            Box(captureMod) {
                content(innerPadding)
            }
        }

        // Layer 1 (Siblings 1..N): Soft edges + bars + floating chrome strictly outside capture layer.
        // Plain `graphicsLayer()` isolates Layer 1's invalidation scope from Layer 0 so
        // `BackdropCaptureNode.draw()` notifying observers marks only Layer 1 dirty (zero idle loop).
        val activeEnv = if (isLive) stageEnv else null
        CompositionLocalProvider(
            LocalGlassStageEnv provides activeEnv,
            LocalGlassStageBarInsets provides innerPadding,
        ) {
            Box(Modifier.fillMaxSize().graphicsLayer()) {
            // Top SoftEdge + TopBar
            if ((topEdge != null && topEdge.enabled) || topBar != null) {
                Box(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                    if (topEdge != null && topEdge.enabled) {
                        val explicit = topEdge.explicitHeight
                        // Wait until auto-measured topBar finishes Frame 0 layout before mounting
                        // StageSoftEdge so Skia never allocates throwaway skirt-only scratch FBOs.
                        if (explicit != null || topBarHeightPx > 0) {
                            val edgeH = explicit ?: (topBarHeightDp + topEdge.skirtDp)
                            StageSoftEdge(
                                height = edgeH,
                                safeInset = topEdge.safeInset,
                                fromBottom = false,
                                tintColor = topEdge.tintColor ?: background,
                                visibilityAlpha = topEdge.visibilityAlpha,
                                edgeBand = stageEnv.topEdge,
                            )
                        } else {
                            DisposableEffect(stageEnv) {
                                stageEnv.topEdge.clear()
                                onDispose {}
                            }
                        }
                    } else {
                        DisposableEffect(stageEnv) {
                            stageEnv.topEdge.clear()
                            onDispose {}
                        }
                    }
                    if (topBar != null) {
                        CompositionLocalProvider(
                            LocalActiveEdgeBand provides if (topEdge?.enabled == true) stageEnv.topEdge else null,
                        ) {
                            Box(
                                Modifier
                                    .fillMaxWidth()
                                    .onSizeChanged { if (it.height != topBarHeightPx) topBarHeightPx = it.height },
                            ) {
                                topBar()
                            }
                        }
                    }
                }
            } else {
                DisposableEffect(stageEnv) {
                    stageEnv.topEdge.clear()
                    onDispose {}
                }
            }

            // Bottom SoftEdge + BottomBar
            if ((bottomEdge != null && bottomEdge.enabled) || bottomBar != null) {
                Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth()) {
                    if (bottomEdge != null && bottomEdge.enabled) {
                        val explicit = bottomEdge.explicitHeight
                        // Wait until auto-measured bottomBar finishes Frame 0 layout before mounting
                        // StageSoftEdge so Skia never allocates throwaway skirt-only scratch FBOs.
                        if (explicit != null || bottomBarHeightPx > 0) {
                            val edgeH = explicit ?: (bottomBarHeightDp + bottomEdge.skirtDp)
                            StageSoftEdge(
                                height = edgeH,
                                safeInset = bottomEdge.safeInset,
                                fromBottom = true,
                                tintColor = bottomEdge.tintColor ?: background,
                                visibilityAlpha = bottomEdge.visibilityAlpha,
                                edgeBand = stageEnv.bottomEdge,
                            )
                        } else {
                            DisposableEffect(stageEnv) {
                                stageEnv.bottomEdge.clear()
                                onDispose {}
                            }
                        }
                    } else {
                        DisposableEffect(stageEnv) {
                            stageEnv.bottomEdge.clear()
                            onDispose {}
                        }
                    }
                    if (bottomBar != null) {
                        CompositionLocalProvider(
                            LocalActiveEdgeBand provides if (bottomEdge?.enabled == true) stageEnv.bottomEdge else null,
                        ) {
                            Box(
                                Modifier
                                    .align(Alignment.BottomCenter)
                                    .fillMaxWidth()
                                    .onSizeChanged { if (it.height != bottomBarHeightPx) bottomBarHeightPx = it.height },
                            ) {
                                bottomBar()
                            }
                        }
                    }
                }
            } else {
                DisposableEffect(stageEnv) {
                    stageEnv.bottomEdge.clear()
                    onDispose {}
                }
            }

            // Floating overlay (e.g. ConversationFloatingPillRow, Composer, ApprovalDock, showcase composer row):
            // refracts raw scrolling content directly without soft-edge dimming.
            if (floatingOverlay != null) {
                CompositionLocalProvider(LocalActiveEdgeBand provides null) {
                    Box(Modifier.fillMaxSize()) {
                        floatingOverlay()
                    }
                }
            }
            }
        }
    }
}
