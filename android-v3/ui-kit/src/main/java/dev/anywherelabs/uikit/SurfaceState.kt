package dev.anywherelabs.uikit

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import kotlinx.coroutines.flow.first

/**
 * Hierarchical rendering lifecycle phase propagated automatically down container trees
 * (`UIKitRoot` → `AdaptiveSplitShell` / `ModalSheet` / `NavigationStack` → `GlassStage` / leaf views).
 *
 * Effective phase merges parent & child by max priority:
 * `Hidden (3) > Occluded (2) > Transitioning (1) > Active (0)`.
 */
enum class SurfacePhase(val priority: Int) {
    /** Interactive resting state: live backdrop updates, spinners, and WebView rendering run freely. */
    Active(0),

    /** Self or ancestor sliding/pushing: freeze shared pyramid, pause spinners, defer heavy commits. */
    Transitioning(1),

    /** Covered by an opaque/modal overlay: freeze pyramid, pause spinners, pause background WebViews. */
    Occluded(2),

    /** Offscreen (closed sidebar, departing stack slot): skip backdrop updates and active animations. */
    Hidden(3),
}

/**
 * Single hierarchical lifecycle state holder replacing legacy fragmented Locals
 * (`LocalBackdropFreeze`, `LocalTransitionMotion`, `LocalOverlayCount`, `LocalGlassOverlayCount`,
 * `LocalSpinnersActive`).
 */
@Stable
class SurfaceState(
    initialOwnPhase: SurfacePhase = SurfacePhase.Active,
    private val parent: SurfaceState? = null,
) {
    var ownPhase: SurfacePhase by mutableStateOf(initialOwnPhase)

    /** Effective lifecycle phase = max priority of self and parent chain. */
    val phase: SurfacePhase
        get() {
            val p = parent?.phase ?: SurfacePhase.Active
            return if (ownPhase.priority >= p.priority) ownPhase else p
        }

    val isActive: Boolean get() = phase == SurfacePhase.Active
    val isTransitioning: Boolean get() = phase == SurfacePhase.Transitioning
    val isFrozen: Boolean get() = phase != SurfacePhase.Active
    val isOccludedOrHidden: Boolean get() = phase.priority >= SurfacePhase.Occluded.priority

    /** Suspends until this surface (and every ancestor) returns to [SurfacePhase.Active]. */
    suspend fun awaitActive() {
        if (isActive) return
        snapshotFlow { isActive }.first { it }
    }
}

val LocalSurfaceState = staticCompositionLocalOf { SurfaceState() }

val LocalGlassMode = compositionLocalOf { GlassMode.Blur }
val LocalGlassFrost = compositionLocalOf { GlassSettings.DEFAULT_FROST }
val LocalGlassSoftEdge = compositionLocalOf { true }
val LocalGlassSheetEnabled = compositionLocalOf { false }

/**
 * Root-level overlay coordinator maintained by [UIKitRoot].
 * Tracks:
 * - [occludingCount]: modal overlays (`ModalSheet`, `GlassAlertDialog`, `MenuHost`, `GlassImageViewer`)
 *   that cover the underlying workspace and mark workspace [SurfaceState] as [SurfacePhase.Occluded].
 * - [translucentBackdropCount]: floating overlays (`GlassAlertDialog`, `MenuHost`, `GlassToastHost`)
 *   that can refract a live root backdrop when `sheetGlass == true`.
 */
@Stable
internal class GlobalOverlayCoordinator {
    var occludingCount by mutableIntStateOf(0)
    var translucentBackdropCount by mutableIntStateOf(0)
}

internal val LocalOverlayCoordinator = staticCompositionLocalOf<GlobalOverlayCoordinator?> { null }

/**
 * Registers a root-level overlay with [UIKitRoot]'s [GlobalOverlayCoordinator].
 * - [occludesWorkspace] = `true` (default): transitions underlying workspace [SurfaceState] to [SurfacePhase.Occluded].
 * - [requestsBackdrop] = `true`: activates on-demand root backdrop recording ONLY when `sheetGlass == true`.
 */
@Composable
fun RegisterModalOverlay(
    occludesWorkspace: Boolean = true,
    requestsBackdrop: Boolean = false,
) {
    val coordinator = LocalOverlayCoordinator.current ?: return
    DisposableEffect(coordinator, occludesWorkspace, requestsBackdrop) {
        if (occludesWorkspace) coordinator.occludingCount++
        if (requestsBackdrop) coordinator.translucentBackdropCount++
        onDispose {
            if (occludesWorkspace) coordinator.occludingCount = (coordinator.occludingCount - 1).coerceAtLeast(0)
            if (requestsBackdrop) coordinator.translucentBackdropCount = (coordinator.translucentBackdropCount - 1).coerceAtLeast(0)
        }
    }
}

/**
 * Top-level `:ui-kit` v2 application host unifying:
 * - [UIKitTheme] (palette, typography, symbols, strings, reduced motion, rubber-band overscroll)
 * - Glass configuration Locals (`LocalGlassMode`, `LocalGlassFrost`, `LocalGlassSoftEdge`, `LocalGlassSheetEnabled`)
 * - Root [SheetPortalHost] & [ModalPortalHost]
 * - Hierarchical [SurfaceState] coordination (workspace automatically enters [SurfacePhase.Occluded] while
 *   modal sheets/alerts/menus are visible; non-blocking toasts leave workspace [SurfacePhase.Active])
 * - Zero-idle-cost on-demand root backdrop capture ONLY when `sheetGlass == true` and a floating glass
 *   alert/menu/toast is actually mounted.
 *
 * Mount root-level floating hosts (`MenuHost`, `GlassToastHost`, custom overlay hosts) inside [overlays]
 * so they always sit above [SheetPortalHost] & [ModalPortalHost] and strictly outside root backdrop capture.
 */
@Composable
fun UIKitRoot(
    dark: Boolean,
    glassMode: GlassMode = GlassMode.Blur,
    glassFrost: Float = GlassSettings.DEFAULT_FROST,
    glassSoftEdge: Boolean = true,
    sheetGlass: Boolean = false,
    colors: UIKitColors = if (dark) UIKitDarkColors else UIKitLightColors,
    fontResolver: UiFontFamilyResolver? = null,
    symbolResolver: SymbolResolver? = null,
    strings: UIKitStrings? = null,
    reducedMotion: Boolean? = null,
    rubberBandOverscroll: Boolean = false,
    overlays: (@Composable BoxScope.() -> Unit)? = null,
    content: @Composable BoxScope.() -> Unit,
) {
    val coordinator = remember { GlobalOverlayCoordinator() }
    val sheetPortal = remember { SheetPortalState() }
    val modalPortal = remember { ModalPortalState() }
    val workspaceSurface = remember { SurfaceState(SurfacePhase.Active) }
    val overlaySurface = remember { SurfaceState(SurfacePhase.Active) }
    val rootStageEnv = remember { GlassStageEnvironment() }
    DisposableEffect(rootStageEnv) {
        onDispose { rootStageEnv.resetCacheState() }
    }

    LaunchedEffect(coordinator, workspaceSurface) {
        snapshotFlow { coordinator.occludingCount > 0 }.collect { occluded ->
            workspaceSurface.ownPhase = if (occluded) SurfacePhase.Occluded else SurfacePhase.Active
        }
    }

    UIKitTheme(
        dark = dark,
        colors = colors,
        fontResolver = fontResolver,
        symbolResolver = symbolResolver,
        strings = strings,
        reducedMotion = reducedMotion,
        rubberBandOverscroll = rubberBandOverscroll,
    ) {
        val c = UIKit.colors
        val recordRootBackdrop = glassMode == GlassMode.Blur &&
            sheetGlass &&
            coordinator.translucentBackdropCount > 0

        // Release root pyramid VRAM as soon as no translucent overlay needs it.
        if (!recordRootBackdrop) {
            DisposableEffect(rootStageEnv) {
                rootStageEnv.resetCacheState()
                onDispose {}
            }
        }

        CompositionLocalProvider(
            LocalGlassMode provides glassMode,
            LocalGlassFrost provides glassFrost,
            LocalGlassSoftEdge provides glassSoftEdge,
            LocalGlassSheetEnabled provides sheetGlass,
            LocalOverlayCoordinator provides coordinator,
            LocalSheetPortal provides sheetPortal,
            LocalModalPortal provides modalPortal,
            LocalGlassStageEnv provides null,
            LocalActiveEdgeBand provides null,
        ) {
            Box(Modifier.fillMaxSize()) {
                // Layer 0: Workspace + SheetPortalHost (captured on-demand ONLY when `sheetGlass && overlayVisible`).
                // No extra full-screen `.background()` here — each screen's `GlassStage` owns the sole canvas fill.
                val captureModifier = if (recordRootBackdrop) {
                    Modifier
                        .fillMaxSize()
                        .backdropCapture(
                            surface = rootStageEnv.surface,
                            backgroundColor = c.background,
                            fillBackground = false,
                        )
                } else {
                    Modifier.fillMaxSize()
                }
                Box(captureModifier) {
                    CompositionLocalProvider(LocalSurfaceState provides workspaceSurface) {
                        content()
                    }
                    // Sheets live at root z-order inside Layer 0 so alerts/menus/toasts over a sheet
                    // always sit above it and can refract it when `sheetGlass == true`.
                    SheetPortalHost(sheetPortal)
                }

                // Layer 1: Floating alerts, menus, toasts, and image viewers — strictly OUTSIDE root capture.
                CompositionLocalProvider(
                    LocalSurfaceState provides overlaySurface,
                    LocalGlassStageEnv provides if (recordRootBackdrop) rootStageEnv else null,
                    LocalActiveEdgeBand provides null,
                ) {
                    ModalPortalHost(modalPortal)
                    overlays?.invoke(this)
                }
            }
        }
    }
}
