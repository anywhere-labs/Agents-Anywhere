package dev.anywherelabs.uikit

import androidx.compose.foundation.focusGroup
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
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.hideFromAccessibility
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import java.util.concurrent.atomic.AtomicLong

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
 * Read-only hierarchical rendering lifecycle view exposed to pages and leaf views via [LocalSurfaceState].
 *
 * Write access belongs exclusively to container hosts via [MutableSurfaceState], preventing leaf
 * screens from accidentally mutating shared backdrop or occlusion state.
 */
@Stable
interface SurfaceState {
    /** Effective lifecycle phase = max priority of self and parent chain. */
    val phase: SurfacePhase

    val isActive: Boolean get() = phase == SurfacePhase.Active
    val isTransitioning: Boolean get() = phase == SurfacePhase.Transitioning
    val isFrozen: Boolean get() = phase != SurfacePhase.Active
    val isOccludedOrHidden: Boolean get() = phase.priority >= SurfacePhase.Occluded.priority

    /** Suspends until this surface (and every ancestor) returns to [SurfacePhase.Active]. */
    suspend fun awaitActive()

    /**
     * Waits until this surface is [SurfacePhase.Active], verifies the calling coroutine is still
     * active (not cancelled), and then runs [commit]. Ideal for pairing with caller-owned async loads
     * so data fetches start immediately during slide-in while UI state updates wait for the spring to settle.
     */
    suspend fun commitWhenActive(commit: () -> Unit)
}

/**
 * Host-owned writable [SurfaceState] implementation used by container primitives
 * (`UIKitRoot`, `AdaptiveSplitShell`, `ModalSheet`, `NavigationStack`, custom split/drawer panes).
 */
@Stable
class MutableSurfaceState(
    initialOwnPhase: SurfacePhase = SurfacePhase.Active,
    private val parent: SurfaceState? = null,
) : SurfaceState {
    var ownPhase: SurfacePhase by mutableStateOf(initialOwnPhase)

    override val phase: SurfacePhase
        get() {
            val p = parent?.phase ?: SurfacePhase.Active
            return if (ownPhase.priority >= p.priority) ownPhase else p
        }

    override suspend fun awaitActive() {
        if (isActive) return
        snapshotFlow { isActive }.first { it }
    }

    override suspend fun commitWhenActive(commit: () -> Unit) {
        awaitActive()
        currentCoroutineContext().ensureActive()
        commit()
    }
}

val LocalSurfaceState = staticCompositionLocalOf<SurfaceState> { MutableSurfaceState() }

/**
 * Runs [block] ONCE per [keys] as soon as the enclosing [LocalSurfaceState] reaches [SurfacePhase.Active].
 * Automatically cancels if the composable leaves composition or [keys] change before or during [block].
 */
@Composable
fun LaunchedWhenActive(
    vararg keys: Any?,
    block: suspend CoroutineScope.() -> Unit,
) {
    val surfaceState = LocalSurfaceState.current
    LaunchedEffect(surfaceState, *keys) {
        surfaceState.awaitActive()
        currentCoroutineContext().ensureActive()
        block()
    }
}

/**
 * Starts [block] every time the enclosing [LocalSurfaceState] enters [SurfacePhase.Active] and cancels
 * it immediately whenever the surface leaves [SurfacePhase.Active] (transitioning, occluded, hidden)
 * or leaves composition. Ideal for live subscriptions, polling, and animations tied to foreground visibility.
 */
@Composable
fun RepeatOnActive(
    vararg keys: Any?,
    block: suspend CoroutineScope.() -> Unit,
) {
    val surfaceState = LocalSurfaceState.current
    LaunchedEffect(surfaceState, *keys) {
        snapshotFlow { surfaceState.isActive }
            .distinctUntilChanged()
            .collectLatest { active ->
                if (active) {
                    coroutineScope {
                        block()
                    }
                }
            }
    }
}

val LocalGlassMode = compositionLocalOf { GlassMode.Blur }
val LocalGlassFrost = compositionLocalOf { GlassSettings.DEFAULT_FROST }
val LocalGlassSoftEdge = compositionLocalOf { true }
val LocalGlassSheetEnabled = compositionLocalOf { false }

/**
 * `true` when a higher modal layer (`ModalSheet`, `GlassAlertDialog`, `MenuHost`, `GlassImageViewer`)
 * currently owns keyboard focus and TalkBack traversal above this subtree.
 *
 * Intentionally decoupled from rendering occlusion ([SurfaceState.isOccludedOrHidden]): a translucent
 * alert or menu may still allow underlying content to render while strictly blocking keyboard Tab/Enter
 * and screen-reader traversal from leaking behind the modal.
 */
val LocalModalInputBlocked = compositionLocalOf { false }

/**
 * Pure JVM-testable modal focus stack policy managed by [UIKitRoot] independently of rendering visibility:
 * - Stack empty -> workspace owns focus & accessibility.
 * - Stack non-empty -> ONLY the top-most modal id owns focus & accessibility; workspace and all lower
 *   stacked modals are blocked until the top modal pops.
 */
internal class ModalFocusStack {
    private val ids = ArrayList<Long>()

    val activeTopId: Long? get() = ids.lastOrNull()
    val isWorkspaceBlocked: Boolean get() = ids.isNotEmpty()
    val depth: Int get() = ids.size

    fun push(id: Long) {
        if (!ids.contains(id)) {
            ids.add(id)
        }
    }

    fun pop(id: Long) {
        ids.remove(id)
    }

    fun isTop(id: Long): Boolean = ids.lastOrNull() == id
}

@Stable
internal class ModalFocusCoordinator {
    private val nextId = AtomicLong(1L)
    private val stack = mutableStateListOf<Long>()
    private val requesters = HashMap<Long, FocusRequester>()

    val activeTopId: Long? get() = stack.lastOrNull()
    val isWorkspaceBlocked: Boolean get() = stack.isNotEmpty()
    val activeTopFocusRequester: FocusRequester?
        get() = stack.lastOrNull()?.let { requesters[it] }

    fun allocateId(): Long = nextId.getAndIncrement()

    fun push(id: Long, requester: FocusRequester? = null) {
        if (requester != null) {
            requesters[id] = requester
        }
        if (!stack.contains(id)) {
            stack.add(id)
        }
    }

    fun pop(id: Long) {
        stack.remove(id)
        requesters.remove(id)
    }

    fun isTop(id: Long): Boolean = stack.lastOrNull() == id
}

internal val LocalModalFocusCoordinator = staticCompositionLocalOf<ModalFocusCoordinator?> { null }

/**
 * Blocks Compose keyboard focus traversal (`Tab` / D-Pad / `Enter`) AND TalkBack / screen-reader
 * semantics for a covered layer while [blocked] is `true`, without interfering with rendering.
 * When a keyboard user presses `Tab` from a cleared focus state, redirects straight to the
 * active top modal's [FocusRequester] instead of entering the covered subtree.
 */
internal fun Modifier.modalFocusBarrier(
    blocked: Boolean,
    redirectTo: (() -> FocusRequester?)? = null,
): Modifier =
    if (!blocked) {
        this
    } else {
        this
            .focusProperties {
                canFocus = false
                onEnter = {
                    cancelFocusChange()
                    redirectTo?.invoke()?.let { requester ->
                        runCatching { requester.requestFocus() }
                    }
                }
            }
            .focusGroup()
            .clearAndSetSemantics { hideFromAccessibility() }
    }

/**
 * Registers a modal layer on [UIKitRoot]'s independent [ModalFocusCoordinator] stack while [active]
 * is `true`. Only the top-most modal receives keyboard focus and TalkBack traversal; lower modals
 * and the workspace are automatically isolated via [modalFocusBarrier] and [LocalModalInputBlocked].
 */
@Composable
internal fun ModalFocusLayer(
    active: Boolean = true,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val coordinator = LocalModalFocusCoordinator.current
    val tokenId = remember(coordinator) { coordinator?.allocateId() ?: 0L }
    val layerFocusRequester = remember { FocusRequester() }
    DisposableEffect(coordinator, tokenId, active, layerFocusRequester) {
        if (coordinator != null && active) {
            coordinator.push(tokenId, layerFocusRequester)
        }
        onDispose {
            if (coordinator != null) {
                coordinator.pop(tokenId)
            }
        }
    }
    val blocked = coordinator != null && active && !coordinator.isTop(tokenId)
    CompositionLocalProvider(LocalModalInputBlocked provides blocked) {
        Box(
            modifier
                .fillMaxSize()
                .focusRequester(layerFocusRequester)
                .then(
                    if (blocked) {
                        Modifier.modalFocusBarrier(blocked = true) { coordinator.activeTopFocusRequester }
                    } else {
                        Modifier.focusGroup()
                    },
                ),
            content = content,
        )
    }
}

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
 * Top-level `:ui-kit` application host unifying:
 * - [UIKitTheme] (palette, typography, symbols, strings, reduced motion, rubber-band overscroll)
 * - Glass configuration Locals (`LocalGlassMode`, `LocalGlassFrost`, `LocalGlassSoftEdge`, `LocalGlassSheetEnabled`)
 * - Root [SheetPortalHost] & [ModalPortalHost]
 * - Independent modal keyboard-focus & TalkBack isolation stack ([LocalModalInputBlocked])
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
    val focusCoordinator = remember { ModalFocusCoordinator() }
    val sheetPortal = remember { SheetPortalState() }
    val modalPortal = remember { ModalPortalState() }
    val workspaceSurface = remember { MutableSurfaceState(SurfacePhase.Active) }
    val overlaySurface = remember { MutableSurfaceState(SurfacePhase.Active) }
    val rootStageEnv = remember { GlassStageEnvironment() }
    val focusManager = LocalFocusManager.current

    DisposableEffect(rootStageEnv) {
        onDispose { rootStageEnv.resetCacheState() }
    }

    LaunchedEffect(coordinator, workspaceSurface) {
        snapshotFlow { coordinator.occludingCount > 0 }.collect { occluded ->
            workspaceSurface.ownPhase = if (occluded) SurfacePhase.Occluded else SurfacePhase.Active
        }
    }

    // Clear leaked keyboard/IME focus whenever the top-most modal focus layer changes (e.g. opening
    // a ModalSheet over a focused WebView/TextField, stacking an Alert over a Sheet, or dismissing back).
    LaunchedEffect(focusCoordinator, focusManager) {
        snapshotFlow { focusCoordinator.activeTopId }
            .distinctUntilChanged()
            .drop(1)
            .collect {
                focusManager.clearFocus(force = true)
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

        val workspaceInputBlocked = focusCoordinator.isWorkspaceBlocked

        CompositionLocalProvider(
            LocalGlassMode provides glassMode,
            LocalGlassFrost provides glassFrost,
            LocalGlassSoftEdge provides glassSoftEdge,
            LocalGlassSheetEnabled provides sheetGlass,
            LocalOverlayCoordinator provides coordinator,
            LocalModalFocusCoordinator provides focusCoordinator,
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
                    CompositionLocalProvider(
                        LocalSurfaceState provides workspaceSurface,
                        LocalModalInputBlocked provides workspaceInputBlocked,
                    ) {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .modalFocusBarrier(workspaceInputBlocked) { focusCoordinator.activeTopFocusRequester },
                        ) {
                            content()
                        }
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
