package dev.anywherelabs.uikit

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.statusBars
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest

/**
 * Controls whether a [GlassStage] allocates on-demand stage-level band pyramids for real-time
 * optical refraction or routes all child glass surfaces directly to the 0-FBO analytical static path.
 */
enum class BackdropPolicy {
    /** Pure/static canvas (modal sheets, centered new-session, fallback): 0 backdrop FBOs. */
    Static,

    /** Dynamic scrolling/WebView/media canvas: on-demand 0..2 band blur pyramid + dirty version tracking. */
    Live,
}

/**
 * Layer-3 scene-centric Liquid Glass host (underlying primitive behind [NavigationPage]):
 * 1. **Single canvas fill**: paints [background] once inside the capture layer (eliminating stacked
 *    multi-layer full-screen overdraw while ensuring transparent WebViews never capture `alpha = 0`).
 * 2. **Structural cycle prevention**: `topBar`, `bottomBar`, and `floatingOverlay` live as physical
 *    siblings strictly OUTSIDE the `content` capture subtree — cyclic `RenderNode` sampling is impossible.
 * 3. **Automatic on-demand band pyramid**: registered Live glass controls & active [SoftEdge] strips
 *    share 0..2 quantized `1/2 -> 1/4 -> 1/8` bands (0 FBOs when zero live consumers are active).
 * 4. **Stage-relative coordinates**: child controls sample at center-invariant `posInStage` so whole-stage
 *    slides (`AdaptiveSplitShell`, `NavigationStack`, `ModalSheet`) and button presses incur 0 invalidations.
 */
@Composable
fun GlassStage(
    modifier: Modifier = Modifier,
    backdrop: BackdropPolicy = BackdropPolicy.Static,
    background: Color = UIKit.colors.background,
    topEdge: SoftEdge = SoftEdge.Disabled,
    bottomEdge: SoftEdge = SoftEdge.Disabled,
    topBar: (@Composable BoxScope.() -> Unit)? = null,
    bottomBar: (@Composable BoxScope.() -> Unit)? = null,
    floatingOverlay: (@Composable BoxScope.() -> Unit)? = null,
    content: @Composable BoxScope.(innerPadding: PaddingValues) -> Unit,
) {
    val glassMode = LocalGlassMode.current
    val surfaceState = LocalSurfaceState.current
    val density = LocalDensity.current
    val defaultStatusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val defaultNavBottom = rememberRestingBottomSafeInset()
    val wantsLive = backdrop == BackdropPolicy.Live && glassMode == GlassMode.Blur

    // Reclaim pyramid + capture FBOs when this stage is Hidden or settled-Occluded behind a modal
    // sheet (e.g. ConversationScreen covered by SettingsSheet, closed Sidebar, NavigationStack back-stack).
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

    val topEdgeActive = topEdge !is SoftEdge.Disabled
    val bottomEdgeActive = bottomEdge !is SoftEdge.Disabled

    Box(modifier.fillMaxSize().clipToBounds()) {
        // Layer 0 (Sibling 0): Single background fill + scrolling/WebView content inside capture layer.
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
        val activeEnv = if (isLive) stageEnv else null
        CompositionLocalProvider(
            LocalGlassStageEnv provides activeEnv,
            LocalGlassStageBarInsets provides innerPadding,
        ) {
            Box(Modifier.fillMaxSize().graphicsLayer()) {
                // Top SoftEdge + TopBar
                if (topEdgeActive || topBar != null) {
                    Box(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                        StageSoftEdgeHost(
                            edge = topEdge,
                            measuredBarHeightPx = topBarHeightPx,
                            measuredBarHeightDp = topBarHeightDp,
                            defaultSafeInset = defaultStatusTop,
                            fromBottom = false,
                            defaultTint = background,
                            edgeBand = stageEnv.topEdge,
                        )
                        if (topBar != null) {
                            CompositionLocalProvider(
                                LocalActiveEdgeBand provides if (topEdgeActive) stageEnv.topEdge else null,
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
                if (bottomEdgeActive || bottomBar != null) {
                    Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth()) {
                        StageSoftEdgeHost(
                            edge = bottomEdge,
                            measuredBarHeightPx = bottomBarHeightPx,
                            measuredBarHeightDp = bottomBarHeightDp,
                            defaultSafeInset = defaultNavBottom,
                            fromBottom = true,
                            defaultTint = background,
                            edgeBand = stageEnv.bottomEdge,
                        )
                        if (bottomBar != null) {
                            CompositionLocalProvider(
                                LocalActiveEdgeBand provides if (bottomEdgeActive) stageEnv.bottomEdge else null,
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

@Composable
private fun StageSoftEdgeHost(
    edge: SoftEdge,
    measuredBarHeightPx: Int,
    measuredBarHeightDp: Dp,
    defaultSafeInset: Dp,
    fromBottom: Boolean,
    defaultTint: Color,
    edgeBand: EdgeOverlayBand,
) {
    val density = LocalDensity.current.density
    when (edge) {
        SoftEdge.Disabled -> {
            DisposableEffect(edgeBand) {
                edgeBand.clear()
                onDispose {}
            }
        }
        SoftEdge.Automatic -> {
            if (measuredBarHeightPx > 0) {
                StageSoftEdge(
                    height = measuredBarHeightDp + IOSSoftEdge.SKIRT_DP.dp,
                    safeInset = defaultSafeInset,
                    fromBottom = fromBottom,
                    tintColor = defaultTint,
                    visibilityAlpha = null,
                    edgeBand = edgeBand,
                )
            } else {
                DisposableEffect(edgeBand) {
                    edgeBand.clear()
                    onDispose {}
                }
            }
        }
        is SoftEdge.Custom -> {
            val edgeHeight: Dp? = when (val span = edge.span) {
                is EdgeSpan.Fixed -> span.height
                is EdgeSpan.BarPlusExtension -> if (measuredBarHeightPx > 0) measuredBarHeightDp + span.extension else null
            }
            if (edgeHeight != null && edgeHeight > 0.dp) {
                val intensity = edge.intensity.coerceIn(0f, 1f)
                val alphaLambda: (() -> Float)? = if (edge.activation is EdgeActivation.Always && intensity >= 0.999f) {
                    null
                } else {
                    remember(edge.activation, density, intensity) {
                        { SoftEdgeActivationMath.evaluate(edge.activation, density, intensity) }
                    }
                }
                StageSoftEdge(
                    height = edgeHeight,
                    safeInset = edge.safeInset ?: defaultSafeInset,
                    fromBottom = fromBottom,
                    tintColor = edge.tintColor ?: defaultTint,
                    visibilityAlpha = alphaLambda,
                    edgeBand = edgeBand,
                )
            } else {
                DisposableEffect(edgeBand) {
                    edgeBand.clear()
                    onDispose {}
                }
            }
        }
    }
}
