package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalConversationStore
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalSettingsStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.bridge.ConversationBottomInsetPolicy
import dev.agentsanywhere.v3.bridge.ImeGlideAction
import dev.agentsanywhere.v3.bridge.WebViewImeGlideEngine
import dev.agentsanywhere.v3.bridge.stripCompatImeInsets
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.composer.ComposerPlaceholderPolicy
import dev.agentsanywhere.v3.core.composer.ComposerSessionAccess
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.design.AABrandMetrics
import dev.agentsanywhere.v3.design.AgentIcon
import dev.anywherelabs.uikit.BackdropPolicy
import dev.anywherelabs.uikit.BottomSafeAreaPolicy
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.GlassCircleButton
import dev.anywherelabs.uikit.GlassStage
import dev.anywherelabs.uikit.GlassToolbarAction
import dev.anywherelabs.uikit.GlassToolbarGroup
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.LocalSheetCornerMetrics
import dev.anywherelabs.uikit.LocalSheetNotifyDismissing
import dev.anywherelabs.uikit.MenuItem
import dev.anywherelabs.uikit.MenuRequest
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.SoftEdgeConfig
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.UIKitMotion
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.anywherelabs.uikit.claimTouches
import dev.anywherelabs.uikit.glass
import dev.anywherelabs.uikit.imeAwareBottomPadding
import dev.anywherelabs.uikit.iosSpring
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.rememberRestingBottomSafeInset
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import kotlinx.coroutines.flow.collectLatest
import kotlin.math.abs

/**
 * 1:1 Android counterpart to iOS `ConversationChrome.swift`:
 * - Full-bleed single persistent `MainWV` recorded into Kyant `layerBackdrop` for Liquid Glass refraction
 * - Variable-blur `TopEdge` + native Liquid Glass TopBar (`PageLeadingTitleView` with spinner/status/green lock)
 * - Top status banner overlay (error / reconnecting + retry / offline cached notice)
 * - Bottom chrome stack:
 *   1. `ConversationFloatingPillRow` (expandable Todo checklist pill + circular-shrinking Scroll-to-Bottom)
 *   2. `QueuedMessageBar` (`6a2e873cd`, exact 14dp margin / 48dp height / 24dp radius / 34dp circular actions)
 *   3. Non-blocking `ApprovalDock` (when blocking == null)
 *   4. Blocking `ApprovalDock` IN PLACE of `Composer` (Plan A thumb-arc, decoupled `canInteract`)
 *      OR 120Hz morphing Plan B `Composer` (collapsed split-capsule ↔ expanded card + `/` + `@` + OptionsSheet).
 */
@Composable
fun ConversationScreen(
    deviceId: String,
    sessionId: String,
    isSplitLayout: Boolean,
    onOpenDrawer: () -> Unit,
    onPickPhotos: () -> Unit,
    onPickFiles: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val settings = LocalSettingsStore.current
    val conversation = LocalConversationStore.current
    val c = UIKit.colors
    val dark = LocalDark.current
    val density = LocalDensity.current
    val context = LocalContext.current
    val config = LocalConfiguration.current
    val hostView = LocalView.current
    val bridge = assembly.webPool.main

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val restingBottomSafe = rememberRestingBottomSafeInset()
    val headerHeight = statusTop + UIKitMetrics.toolbarHeight + 12.dp
    // Resting floor = resting bottom safe area + resting 12dp gap + 48dp collapsed Composer pill.
    val restingBottomInsetFloorDp = restingBottomSafe.value + 60f
    val densityScale = density.density
    val isCompactPortrait = BottomSafeAreaPolicy.isCompactPortraitPhone(
        screenWidthDp = config.screenWidthDp,
        screenHeightDp = config.screenHeightDp,
    )
    // Hold persistent docked bottom chrome height, pure inner bar height (excluding IME/nav padding),
    // and transient Composer popover overhead inside mutableFloatStates so 120Hz IME glides, Composer
    // morph springs, `[↓ 到底部]` show/hide, and Todo expansion trigger ZERO recompositions.
    val dockedChromeDpState = remember { mutableFloatStateOf(restingBottomInsetFloorDp) }
    val dockedBarContentDpState = remember { mutableFloatStateOf(48f) }
    val composerPopoverDpState = remember { mutableFloatStateOf(0f) }
    val imeGlideEngine = remember(deviceId, sessionId) {
        WebViewImeGlideEngine(initialBottomDp = restingBottomInsetFloorDp)
    }
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val pendingDeferredShrinkRef = remember { arrayOfNulls<Runnable>(1) }
    val pendingLayoutSyncRef = remember { arrayOfNulls<Runnable>(1) }
    val pendingImeWatchdogRef = remember { arrayOfNulls<Runnable>(1) }
    val pendingImeEndRef = remember { arrayOfNulls<Runnable>(1) }
    var isTodoExpanded by remember(sessionId, navigation.debugTodoExpanded) { mutableStateOf(navigation.debugTodoExpanded) }

    val latestHostView = remember { mutableStateOf(hostView) }
    latestHostView.value = hostView

    fun isLiveImeVisible(): Boolean {
        if (imeGlideEngine.isImeAnimating) return true
        val insets = ViewCompat.getRootWindowInsets(latestHostView.value) ?: return false
        return insets.isVisible(WindowInsetsCompat.Type.ime()) ||
            insets.getInsets(WindowInsetsCompat.Type.ime()).bottom > 0
    }

    fun currentPersistentBottomDp(imeVisibleOverride: Boolean? = null): Float {
        val measured = ConversationBottomInsetPolicy.effectiveBottomInsetDp(
            dockedColumnHeightDp = dockedChromeDpState.floatValue,
            floatingPopoverHeightDp = composerPopoverDpState.floatValue,
            minFloorDp = restingBottomInsetFloorDp,
        )
        val forecastFloor = restingBottomInsetFloorDp + (if (conversation.activeQueued.isNotEmpty()) 56f else 0f)
        return bridge.effectiveConversationBottomInsetDp(
            measuredChromeDp = measured,
            restingCollapsedChromeDp = forecastFloor,
            imeVisible = imeVisibleOverride ?: isLiveImeVisible(),
        )
    }

    /** Pure docked bar height (QueuedMessageBar + ApprovalDock + Composer) excluding nav/IME padding & popovers. */
    fun currentBarContentDp(): Float = ConversationBottomInsetPolicy.effectiveBottomInsetDp(
        dockedColumnHeightDp = dockedBarContentDpState.floatValue,
        floatingPopoverHeightDp = composerPopoverDpState.floatValue,
        minFloorDp = 48f,
    )

    fun cancelDeferredShrink() {
        pendingDeferredShrinkRef[0]?.let { mainHandler.removeCallbacks(it) }
        pendingDeferredShrinkRef[0] = null
    }

    fun cancelPendingLayoutSync() {
        pendingLayoutSyncRef[0]?.let { mainHandler.removeCallbacks(it) }
        pendingLayoutSyncRef[0] = null
    }

    fun cancelImeWatchdog() {
        pendingImeWatchdogRef[0]?.let { mainHandler.removeCallbacks(it) }
        pendingImeWatchdogRef[0] = null
    }

    fun cancelPendingImeEnd() {
        pendingImeEndRef[0]?.let { mainHandler.removeCallbacks(it) }
        pendingImeEndRef[0] = null
    }

    fun dispatchGlideAction(action: ImeGlideAction?) {
        if (action == null) return
        if (action.cancelDeferredShrink) {
            cancelDeferredShrink()
        }
        bridge.applyImeGlideAction(action)
        val deferMs = action.scheduleDeferredShrinkMs
        if (deferMs != null && deferMs > 0L) {
            cancelDeferredShrink()
            val r = Runnable {
                pendingDeferredShrinkRef[0] = null
                val imeVisibleNow = isLiveImeVisible()
                val forcePin = bridge.isSendFollowActive && !imeVisibleNow
                val settled = imeGlideEngine.onDeferredSettle(
                    finalBottomPx = currentPersistentBottomDp(imeVisibleOverride = imeVisibleNow) * densityScale,
                    currentScrollYPx = bridge.currentScrollYPx(),
                    atBottom = bridge.atBottom,
                    density = densityScale,
                    forcePinToBottom = forcePin,
                )
                if (settled != null) {
                    bridge.applyImeGlideAction(settled)
                }
                if (forcePin && bridge.isReady) {
                    bridge.send(NativeToWebMessage.Scroll("bottom"))
                }
            }
            pendingDeferredShrinkRef[0] = r
            mainHandler.postDelayed(r, deferMs)
        }
    }

    /**
     * Coalesces parent docked `Column` and child `Composer` popover `onGloballyPositioned` callbacks
     * within the SAME layout pass so opening/closing `@` or `/` popovers cancels out to `0.0dp`
     * before ever reaching [imeGlideEngine].
     */
    fun scheduleLayoutSync() {
        if (pendingLayoutSyncRef[0] != null) return
        val r = Runnable {
            pendingLayoutSyncRef[0] = null
            val persistentDp = currentPersistentBottomDp()
            dispatchGlideAction(
                imeGlideEngine.onLiveBottomPxChanged(
                    liveBottomPx = persistentDp * densityScale,
                    currentScrollYPx = bridge.currentScrollYPx(),
                    atBottom = bridge.atBottom,
                    density = densityScale,
                ),
            )
        }
        pendingLayoutSyncRef[0] = r
        mainHandler.post(r)
    }

    // Track manual WebView drags AND leaving bottom while keyboard/Composer is expanded so closing
    // the keyboard later NEVER yanks the reader out of history (iOS Invariant 3).
    DisposableEffect(bridge, imeGlideEngine) {
        bridge.onUserTouchDrag = { imeGlideEngine.onUserTouchedOrLeftBottom() }
        onDispose {
            bridge.onUserTouchDrag = null
            bridge.imeTransitionActive = false
            cancelDeferredShrink()
            cancelPendingLayoutSync()
            cancelImeWatchdog()
            cancelPendingImeEnd()
        }
    }
    LaunchedEffect(bridge.atBottom, deviceId, sessionId) {
        if (!bridge.atBottom) {
            imeGlideEngine.onUserTouchedOrLeftBottom()
        }
    }

    // True 120Hz `WindowInsetsAnimationCompat` callback installed directly on `WebViewHost`'s
    // FrameLayout (`DISPATCH_MODE_CONTINUE_ON_SUBTREE`, zero conflict with Compose's decorView
    // listener): pre-expands `--aa-inset-bottom` on frame 0 (`onStart`), drives synchronous native
    // `webView.scrollTo` every VSYNC frame (`onProgress` + docked layout sync), and defers CSS
    // shrink until `onEnd` (1:1 iOS `WebViewPool.swift:422-495`).
    val latestRestingSafeDp = remember { mutableFloatStateOf(restingBottomSafe.value) }
    val latestDensityScale = remember { mutableFloatStateOf(densityScale) }
    val latestIsCompactPortrait = remember { mutableStateOf(isCompactPortrait) }
    latestRestingSafeDp.floatValue = restingBottomSafe.value
    latestDensityScale.floatValue = densityScale
    latestIsCompactPortrait.value = isCompactPortrait

    fun armImeWatchdog() {
        cancelImeWatchdog()
        val r = Runnable {
            pendingImeWatchdogRef[0] = null
            if (!imeGlideEngine.isImeAnimating) return@Runnable
            bridge.imeTransitionActive = false
            val d = latestDensityScale.floatValue
            val rootImePx = ViewCompat.getRootWindowInsets(latestHostView.value)
                ?.getInsets(WindowInsetsCompat.Type.ime())?.bottom ?: 0
            val finalImeVisible = rootImePx > 0
            val forcePin = bridge.isSendFollowActive && !finalImeVisible
            val finalDp = currentPersistentBottomDp(imeVisibleOverride = finalImeVisible)
            dispatchGlideAction(
                imeGlideEngine.onImeAnimationEnd(
                    finalBottomPx = finalDp * d,
                    currentScrollYPx = bridge.currentScrollYPx(),
                    atBottom = bridge.atBottom,
                    density = d,
                    forcePinToBottom = forcePin,
                ),
            )
            if (forcePin && bridge.isReady) {
                bridge.send(NativeToWebMessage.Scroll("bottom"))
            }
        }
        pendingImeWatchdogRef[0] = r
        mainHandler.postDelayed(r, 900L)
    }

    val imeAnimationCallback = remember(bridge, imeGlideEngine) {
        object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
            private var startImePx = 0
            private var currentOpening = true

            override fun onPrepare(animation: WindowInsetsAnimationCompat) {
                if ((animation.typeMask and WindowInsetsCompat.Type.ime()) == 0) return
                // Read real root IME insets from Compose's `hostView` (NOT `bridge.webView`, which
                // intentionally strips IME insets for Chromium M139+).
                val liveRootIme = ViewCompat.getRootWindowInsets(latestHostView.value)
                    ?.getInsets(WindowInsetsCompat.Type.ime())?.bottom
                if (liveRootIme != null) startImePx = liveRootIme
            }

            override fun onStart(
                animation: WindowInsetsAnimationCompat,
                bounds: WindowInsetsAnimationCompat.BoundsCompat,
            ): WindowInsetsAnimationCompat.BoundsCompat {
                if ((animation.typeMask and WindowInsetsCompat.Type.ime()) == 0) return bounds
                cancelPendingImeEnd()
                val d = latestDensityScale.floatValue
                val upperImePx = bounds.upperBound.bottom
                val lowerImePx = bounds.lowerBound.bottom
                val rootVisible = ViewCompat.getRootWindowInsets(latestHostView.value)
                    ?.isVisible(WindowInsetsCompat.Type.ime())
                val opening = rootVisible ?: (startImePx < upperImePx)
                currentOpening = opening
                val barDp = currentBarContentDp()
                val targetImePx = if (opening) upperImePx else lowerImePx
                val targetPadDp = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
                    navBottomDp = latestRestingSafeDp.floatValue,
                    imeBottomDp = targetImePx / d,
                    isCompactPortraitPhone = latestIsCompactPortrait.value,
                )
                // When opening from collapsed resting Composer (~48dp), predict expanded Composer (~112dp)
                // so Frame-0 pre-expand covers BOTH keyboard + Composer morph in one CSS update.
                val predictedBarDp = if (opening) maxOf(barDp, 112f) else barDp
                val predictedTotalBottomDp = targetPadDp + predictedBarDp
                // When closing, pass `imeVisibleOverride = true` so the starting baseline reflects
                // the true open-keyboard height (never prematurely collapsed to resting floor by send forecast).
                val curBottomPx = currentPersistentBottomDp(imeVisibleOverride = !opening) * d
                bridge.imeTransitionActive = true
                armImeWatchdog()
                dispatchGlideAction(
                    imeGlideEngine.onImeAnimationStart(
                        opening = opening,
                        currentBottomPx = curBottomPx,
                        predictedTargetBottomDp = predictedTotalBottomDp,
                        currentScrollYPx = bridge.currentScrollYPx(),
                        atBottom = bridge.atBottom,
                        density = d,
                    ),
                )
                return bounds
            }

            override fun onProgress(
                insets: WindowInsetsCompat,
                runningAnimations: MutableList<WindowInsetsAnimationCompat>,
            ): WindowInsetsCompat {
                val hasIme = runningAnimations.any { (it.typeMask and WindowInsetsCompat.Type.ime()) != 0 }
                if (!hasIme) return insets
                val d = latestDensityScale.floatValue
                val liveImePx = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
                startImePx = liveImePx
                val livePadDp = BottomSafeAreaPolicy.imeAwareBottomPaddingDp(
                    navBottomDp = latestRestingSafeDp.floatValue,
                    imeBottomDp = liveImePx / d,
                    isCompactPortraitPhone = latestIsCompactPortrait.value,
                )
                val barDp = currentBarContentDp()
                val measuredTotalDp = currentPersistentBottomDp(imeVisibleOverride = liveImePx > 0)
                val liveTotalDp = if (currentOpening) {
                    maxOf(measuredTotalDp, livePadDp + barDp)
                } else {
                    minOf(measuredTotalDp, livePadDp + barDp)
                }
                armImeWatchdog()
                dispatchGlideAction(
                    imeGlideEngine.onLiveBottomPxChanged(
                        liveBottomPx = liveTotalDp * d,
                        currentScrollYPx = bridge.currentScrollYPx(),
                        atBottom = bridge.atBottom,
                        density = d,
                    ),
                )
                // Forward IME-stripped insets to `frame`'s sole child (`WebView`) so Chromium never
                // double-applies keyboard height during `WindowInsetsAnimation` frames either.
                return stripCompatImeInsets(insets)
            }

            override fun onEnd(animation: WindowInsetsAnimationCompat) {
                if ((animation.typeMask and WindowInsetsCompat.Type.ime()) == 0) return
                cancelImeWatchdog()
                cancelPendingImeEnd()
                val d = latestDensityScale.floatValue
                // Wait 1 frame so Compose finishes placing final resting/expanded docked bar height.
                val endRunnable = Runnable {
                    pendingImeEndRef[0] = null
                    bridge.imeTransitionActive = false
                    val liveRootIme = ViewCompat.getRootWindowInsets(latestHostView.value)
                        ?.getInsets(WindowInsetsCompat.Type.ime())?.bottom
                    if (liveRootIme != null) startImePx = liveRootIme
                    val finalImeVisible = (liveRootIme ?: 0) > 0
                    val forcePin = bridge.isSendFollowActive && !finalImeVisible
                    val finalDp = currentPersistentBottomDp(imeVisibleOverride = finalImeVisible)
                    dispatchGlideAction(
                        imeGlideEngine.onImeAnimationEnd(
                            finalBottomPx = finalDp * d,
                            currentScrollYPx = bridge.currentScrollYPx(),
                            atBottom = bridge.atBottom,
                            density = d,
                            forcePinToBottom = forcePin,
                        ),
                    )
                    if (forcePin && bridge.isReady) {
                        bridge.send(NativeToWebMessage.Scroll("bottom"))
                    }
                }
                pendingImeEndRef[0] = endRunnable
                mainHandler.post(endRunnable)
            }
        }
    }

    val reduceMotion = remember(config) {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }

    // Reset glide engine cleanly on session switch.
    LaunchedEffect(deviceId, sessionId, restingBottomInsetFloorDp) {
        bridge.imeTransitionActive = false
        imeGlideEngine.reset(currentPersistentBottomDp(), densityScale)
    }
    LaunchedEffect(bridge.sendCollapseForecastActive) {
        // When the soft keyboard is dismissing, `imeAnimationCallback` owns the closing glide;
        // only trigger a non-IME layout collapse sync when no soft keyboard is on screen.
        if (bridge.sendCollapseForecastActive && !isLiveImeVisible()) {
            scheduleLayoutSync()
        }
    }

    // Static theme / typography / safe-top / detail preference sync — NEVER re-runs on scroll or IME ticks.
    LaunchedEffect(
        dark,
        headerHeight,
        statusTop,
        config.fontScale,
        settings.chatFontSize,
        settings.chatDetail,
        settings.subagentDetail,
        settings.sendWhileRunning,
        reduceMotion,
        bridge.isReady,
    ) {
        // Always feed `imeGlideEngine.committedCssBottomDp` so static theme/pref updates never
        // overwrite an in-flight pre-expanded or deferred-shrink `--aa-inset-bottom`.
        bridge.setTheme(
            dark = dark,
            topDp = headerHeight.value,
            bottomDp = imeGlideEngine.committedCssBottomDp,
            fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(
                systemFontScale = config.fontScale,
                multiplier = settings.chatFontScaleMultiplier,
            ),
            reduceMotion = reduceMotion,
            highContrast = false,
        )
        if (bridge.isReady) {
            bridge.setSafeTop(statusTop.value)
            bridge.send(NativeToWebMessage.ChromePrefs(assembly.bridgeCoordinator.chromePrefsPayload()))
        }
    }

    // Watch checklist slot when Todo card expands
    val checklistSlotId = conversation.primaryChecklistSlot?.id
    LaunchedEffect(isTodoExpanded, checklistSlotId) {
        if (isTodoExpanded && checklistSlotId != null) {
            assembly.conversationRuntime.startWatchingTodoSlot(checklistSlotId)
        } else {
            assembly.conversationRuntime.stopWatchingTodoSlot()
        }
    }
    LaunchedEffect(conversation.showsTodoPill) {
        if (!conversation.showsTodoPill && isTodoExpanded) isTodoExpanded = false
    }

    val device = workspace.devices.firstOrNull { it.id == deviceId }
    val session = conversation.activeSession
    val summary = workspace.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
    val title = SessionTitles.conversationTitle(session?.title, summary?.title)?.takeIf { it.isNotBlank() } ?: l10n("对话")
    val agentId = session?.agent?.id?.takeIf { it.isNotBlank() } ?: summary?.agent?.takeIf { it.isNotBlank() }
    val resolvedAgentName = session?.agent?.title?.takeIf { it.isNotBlank() }
        ?: agentId?.let { agentDisplayName(it, null) }
    val agentLabel = resolvedAgentName ?: "Agent"
    val deviceSwatchColor = semanticDeviceColor(deviceId, assembly.deviceTopology.resolveDeviceColor(deviceId))
    val isEncrypted = kernel.tunnels.requiresE2ee(deviceId) || device?.modeHint == "encrypted"
    val isPaired = assembly.deviceTopology.isDevicePaired(deviceId)
    val isDeviceNormalDowngraded = device != null && assembly.deviceTopology.isDeviceNormalDowngraded(device)
    val isDeviceDowngraded = device != null && assembly.deviceTopology.isDeviceDowngraded(device)
    val isUnpairedEncrypted = isEncrypted && !isPaired
    val isRunning = session?.status == "running" || summary?.state == "running"
    val isDeviceOnline = if (device != null) device.presence == "online" else !workspace.devicesLoaded
    val effectiveSyncPhase = conversation.debugSyncPhaseOverride ?: conversation.activeConversationSyncPhase
    val showsOfflineCachedNotice = !isDeviceOnline || conversation.activeConversationStale
    val isOffline = showsOfflineCachedNotice

    val blockingInteraction = if (isOffline) null else conversation.activeInteractions.firstOrNull { it.blocking }
    val nonBlockingInteraction = if (isOffline || blockingInteraction != null) null else conversation.activeInteractions.firstOrNull { !it.blocking }
    // Decouple ApprovalDock `canInteract` from `canSend` (1:1 with iOS `ConversationModel.canInteract`):
    // AAP v0.1 `SessionCapabilities` has no standard `"interact"` key, so absent `"interact"` defaults to enabled.
    val canInteract = ComposerSessionAccess.canInteract(
        session = session,
        isOffline = isOffline,
        isDeviceDowngraded = isDeviceDowngraded,
        isUnpairedEncrypted = isUnpairedEncrypted,
    )
    val canQueue = session?.capabilityAvailable("queue") ?: true
    val canSteer = session?.capabilityAvailable("steer") ?: false
    val isWaitingInteraction = session?.status == "waiting_interaction" || conversation.activeInteractions.isNotEmpty()
    val isSessionReadOnly = ComposerSessionAccess.isSessionReadOnly(
        session = session,
        isRunning = isRunning,
        isWaitingInteraction = isWaitingInteraction,
        canQueue = canQueue,
        canSteer = canSteer,
    )
    val composerDisabled = isOffline || isDeviceDowngraded || isUnpairedEncrypted || isSessionReadOnly
    val canEditSelections = ComposerSessionAccess.canEditSelections(
        session = session,
        isOffline = isOffline,
        isDeviceDowngraded = isDeviceDowngraded,
        isUnpairedEncrypted = isUnpairedEncrypted,
        isSessionReadOnly = isSessionReadOnly,
    )
    val composerDisabledPlaceholder = when {
        isDeviceNormalDowngraded -> l10n("设备已切回标准保护，请先更新信任")
        isDeviceDowngraded -> l10n("请确认更新信任后再连接")
        isUnpairedEncrypted -> l10n("请先完成设备配对")
        isOffline -> l10n("设备离线")
        isSessionReadOnly -> l10n("当前对话只读")
        else -> l10n("设备离线")
    }
    val composerPlaceholderCandidates = remember(resolvedAgentName) {
        ComposerPlaceholderPolicy.readyCandidates(resolvedAgentName)
    }
    val canRename = session?.capabilityAvailable("rename") ?: true
    val canFork = session?.capabilityAvailable("fork") ?: false
    val canCompact = session?.actions?.any { it.id == "compact" && it.disabled != true } == true
    val canReload = !isRunning && isDeviceOnline && (session?.actions?.any { it.id == "reload" && it.disabled != true } == true)
    val isPinned = summary?.pinned == true
    val isHidden = summary?.archived == true
    val canHide = isDeviceOnline && (!isEncrypted || isPaired)
    val isLivePinned = settings.isLiveUpdatePinned(deviceId, sessionId)
    var moreBtnAnchor by remember { mutableStateOf(Rect.Zero) }
    val haptics = LocalHapticFeedback.current

    LaunchedEffect(blockingInteraction != null) {
        if (blockingInteraction != null) isTodoExpanded = false
    }

    GlassStage(
        backdrop = BackdropPolicy.Live,
        background = c.background,
        topEdge = SoftEdgeConfig(
            safeInset = statusTop,
            explicitHeight = headerHeight + UIKitMetrics.topEdgeBelowHeader,
            tintColor = c.background,
        ),
        topBar = {
            Column(Modifier.fillMaxWidth()) {
                    run {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .windowInsetsPadding(WindowInsets.statusBars)
                                .padding(horizontal = UIKitMetrics.toolbarHorizontalInset, vertical = 6.dp)
                                .claimTouches(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(UIKitMetrics.toolbarTitleGap),
                        ) {
                            GlassCircleButton(
                                symbol = "TextAlignStart",
                                label = if (isSplitLayout) l10n("切换侧栏") else l10n("打开侧栏"),
                                onClick = onOpenDrawer,
                            )
                            // 1:1 desktop `conversation-header.tsx` (L175-201) + iOS `PageLeadingTitleView`:
                            // Leading Agent icon + 6dp device-color dot (1dp top-bar background ring),
                            // or 8dp device-color dot when no agent is resolved yet.
                            Row(
                                Modifier.weight(1f),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                ConversationHeaderIdentityIcon(
                                    agentId = agentId,
                                    deviceSwatchColor = deviceSwatchColor,
                                    ringColor = c.background,
                                )
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        UIKitText(
                                            title,
                                            font = UIKitFonts.headline,
                                            color = c.label,
                                            maxLines = 1,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        if (isEncrypted && isPaired) {
                                            UIKitSymbol("Lock", size = AABrandMetrics.toolbarStatusIcon, tint = c.green)
                                        }
                                    }
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        when {
                                            isRunning && blockingInteraction == null -> UIKitSpinner(11.dp, color = c.controlSecondaryLabel)
                                            blockingInteraction != null -> UIKitSymbol("Hand", size = 11.dp, tint = c.orange)
                                            isOffline -> UIKitSymbol("WifiOff", size = 11.dp, tint = c.controlSecondaryLabel)
                                        }
                                        val statusText = when {
                                            isOffline -> l10n("设备离线")
                                            blockingInteraction != null -> l10n("等待回应")
                                            isRunning -> l10n("正在处理任务")
                                            else -> null
                                        }
                                        val sub = listOfNotNull(agentLabel, assembly.deviceTopology.resolveDeviceName(deviceId), statusText).joinToString(" · ")
                                        UIKitText(sub, font = UIKitFonts.caption, color = c.controlSecondaryLabel, maxLines = 1)
                                    }
                                }
                            }
                            // 1:1 iOS `EmbeddedWebPageViewController`: [PanelBottom (工作区面板) | Ellipsis (对话菜单)]
                            GlassToolbarGroup { interaction ->
                                GlassToolbarAction(
                                    symbol = "PanelBottom",
                                    label = l10n("工作区面板"),
                                    interaction = interaction,
                                    iconSize = 19.dp,
                                    onClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        navigation.openPanelSheet(tab = "restore")
                                    },
                                )
                                GlassToolbarAction(
                                    symbol = "Ellipsis",
                                    label = l10n("对话菜单"),
                                    interaction = interaction,
                                    iconSize = 20.dp,
                                    modifier = Modifier.onGloballyPositioned { moreBtnAnchor = it.boundsInRoot() },
                                    onClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        navigation.activeMenu = MenuRequest(
                                            anchor = moreBtnAnchor,
                                            alignEnd = true,
                                            items = listOf(
                                                MenuItem(l10n("重命名"), "Pencil", enabled = canRename) {
                                                    navigation.openRenameConversationPrompt(deviceId, sessionId, title)
                                                },
                                                MenuItem(if (isPinned) l10n("取消置顶") else l10n("置顶"), if (isPinned) "PinOff" else "Pin") {
                                                    assembly.sidebarProjection.togglePinSession(deviceId, sessionId, !isPinned)
                                                },
                                                MenuItem(
                                                    if (isLivePinned) l10n("取消固定实时通知") else l10n("固定到实时通知"),
                                                    if (isLivePinned) "BellOff" else "Bell",
                                                ) {
                                                    settings.togglePinLiveUpdate(deviceId, sessionId)
                                                },
                                                MenuItem(l10n("分叉"), "GitFork", enabled = canFork) {
                                                    assembly.conversationActions.forkActiveSession()
                                                },
                                                MenuItem(
                                                    if (canCompact) l10n("压缩上下文") else l10n("此 Agent 不支持压缩上下文"),
                                                    "Shrink",
                                                    enabled = canCompact,
                                                ) {
                                                    assembly.conversationActions.compactActiveContext()
                                                },
                                                MenuItem(
                                                    if (isRunning) l10n("停止会话后可重载") else l10n("重载"),
                                                    "RefreshCw",
                                                    enabled = canReload,
                                                ) {
                                                    assembly.conversationActions.reloadActiveSession()
                                                },
                                                MenuItem(l10n("详情"), "Info", divider = true) {
                                                    navigation.sessionDetailsOpen = true
                                                },
                                                MenuItem(l10n("复制对话 ID"), "Copy") {
                                                    assembly.bridgeCoordinator.copyToClipboard(sessionId)
                                                    navigation.showToast(l10n("已复制对话 ID"), "success")
                                                },
                                                MenuItem(l10n("导出上下文"), "FileOutput") {
                                                    navigation.exportContextOpen = true
                                                },
                                                MenuItem(l10n("导出已加载的消息 (JSON)"), "Download") {
                                                    assembly.conversationActions.exportLoadedMessagesJson()
                                                },
                                                MenuItem(l10n("打开设备"), "Laptop") {
                                                    navigation.openDevice(deviceId)
                                                },
                                                MenuItem(
                                                    if (isHidden) l10n("恢复显示") else l10n("隐藏对话"),
                                                    if (isHidden) "Eye" else "EyeOff",
                                                    divider = true,
                                                    enabled = canHide,
                                                ) {
                                                    if (isHidden) {
                                                        assembly.sidebarProjection.restoreSession(deviceId, sessionId, restorePinned = isPinned)
                                                    } else {
                                                        assembly.sidebarProjection.hideSession(deviceId, sessionId)
                                                    }
                                                },
                                            ),
                                        )
                                    },
                                )
                            }
                        }
                    }

                    // Top status banner overlay (1:1 mirror of iOS `ConversationBannerOverlay` in `8c18f8eca`):
                    // Floats directly 8dp beneath the TopBar; Reconnecting and Syncing share ONE persistent glass
                    // capsule node so width animates smoothly, spinner rotation never resets, text crossfades,
                    // and Retry button fades cleanly in/out.
                    val isNormalDowngraded = device != null && assembly.deviceTopology.isDeviceNormalDowngraded(device)
                    val bannerError = conversation.activeConversationErrorBanner
                    val activeBannerKind = when {
                        isNormalDowngraded -> 4
                        bannerError != null -> 1
                        isDeviceOnline && effectiveSyncPhase.isVisibleBanner -> 2
                        showsOfflineCachedNotice -> 3
                        else -> 0
                    }
                    var renderedBannerKind by remember { mutableStateOf(activeBannerKind) }
                    var renderedError by remember { mutableStateOf(bannerError) }
                    var renderedSyncPhase by remember { mutableStateOf(effectiveSyncPhase) }
                    if (activeBannerKind != 0) {
                        renderedBannerKind = activeBannerKind
                        if (bannerError != null) renderedError = bannerError
                        if (effectiveSyncPhase.isVisibleBanner) renderedSyncPhase = effectiveSyncPhase
                    }
                    val bannerFadeIn = if (reduceMotion) tween<Float>(0) else UIKitMotion.iosTween<Float>(180)
                    val bannerFadeOut = if (reduceMotion) tween<Float>(0) else UIKitMotion.iosTween<Float>(130)
                    AnimatedVisibility(
                        visible = activeBannerKind != 0,
                        enter = fadeIn(bannerFadeIn) + slideInVertically(iosSpring(0.24f, 0.94f)) { if (reduceMotion) 0 else -it / 2 },
                        exit = fadeOut(bannerFadeOut) + slideOutVertically(UIKitMotion.iosTween(130)) { if (reduceMotion) 0 else -it / 2 },
                        modifier = Modifier.align(Alignment.CenterHorizontally).padding(top = 6.dp, start = 18.dp, end = 18.dp),
                    ) {
                        val capsuleAnim = if (reduceMotion) {
                            Modifier
                        } else {
                            Modifier.animateContentSize(
                                animationSpec = iosSpring(response = 0.24f, dampingRatio = 0.94f),
                            )
                        }
                        Box(
                            Modifier
                                .claimTouches()
                                .glass(ContinuousCapsule)
                                .padding(horizontal = 16.dp, vertical = 9.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            when (renderedBannerKind) {
                                4 -> Row(
                                    modifier = capsuleAnim,
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    UIKitSymbol("ShieldAlert", size = 15.dp, tint = c.orange)
                                    UIKitText(
                                        l10n("已切回标准保护，已拦截连接"),
                                        font = UIKitFonts.footnote,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 2,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    UIKitText(
                                        l10n("以标准保护重新连接"),
                                        font = UIKitFonts.footnote,
                                        weight = 600,
                                        color = c.orange,
                                        maxLines = 1,
                                        modifier = Modifier.pressable(Press.Dim) {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            assembly.deviceTrust.requestNormalFallbackConfirm(deviceId)
                                        },
                                    )
                                }
                                1 -> Row(
                                    modifier = capsuleAnim,
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    UIKitSymbol("TriangleAlert", size = 15.dp, tint = c.orange)
                                    UIKitText(
                                        renderedError.orEmpty(),
                                        font = UIKitFonts.subheadline,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 2,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    Box(Modifier.pressable(Press.Dim) { conversation.activeConversationErrorBanner = null }) {
                                        UIKitSymbol("X", size = 14.dp, tint = c.controlSecondaryLabel)
                                    }
                                }
                                2 -> Row(
                                    modifier = capsuleAnim,
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    // Continuous spinner shared across Reconnecting -> Syncing(true) -> Syncing(false)
                                    UIKitSpinner(14.dp)
                                    AnimatedContent(
                                        targetState = renderedSyncPhase.bannerText,
                                        transitionSpec = {
                                            if (reduceMotion) {
                                                fadeIn(tween(0)) togetherWith fadeOut(tween(0))
                                            } else {
                                                fadeIn(UIKitMotion.iosTween(160)) togetherWith fadeOut(UIKitMotion.iosTween(120))
                                            }
                                        },
                                        label = "sync_banner_text",
                                    ) { text ->
                                        UIKitText(
                                            text,
                                            font = UIKitFonts.footnote,
                                            weight = 500,
                                            color = c.label,
                                            maxLines = 1,
                                        )
                                    }
                                    AnimatedVisibility(
                                        visible = renderedSyncPhase.showsRetryAction,
                                        enter = if (reduceMotion) {
                                            fadeIn(tween(0))
                                        } else {
                                            fadeIn(UIKitMotion.iosTween(160)) + expandHorizontally(
                                                animationSpec = iosSpring(0.24f, 0.94f),
                                                expandFrom = Alignment.End,
                                            )
                                        },
                                        exit = if (reduceMotion) {
                                            fadeOut(tween(0))
                                        } else {
                                            fadeOut(UIKitMotion.iosTween(120)) + shrinkHorizontally(
                                                animationSpec = UIKitMotion.iosTween(120),
                                                shrinkTowards = Alignment.End,
                                            )
                                        },
                                    ) {
                                        UIKitText(
                                            l10n("重试"),
                                            font = UIKitFonts.footnote,
                                            weight = 600,
                                            color = c.controlSecondaryLabel,
                                            modifier = Modifier.pressable(Press.Dim) {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                assembly.conversationRuntime.reconnectActiveConversation(force = true)
                                            },
                                        )
                                    }
                                }
                                else -> Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    UIKitSymbol("WifiOff", size = 15.dp, tint = c.controlSecondaryLabel)
                                    UIKitText(
                                        l10n("设备离线，正在显示缓存的对话，只能查看。"),
                                        font = UIKitFonts.footnote,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 2,
                                    )
                                }
                            }
                        }
                    }
            }
        },
        floatingOverlay = {
            // Bottom floating chrome split cleanly into TWO measurement zones (1:1 iOS `ConversationChrome`):
            // 1. `ConversationFloatingPillRow` (`[↓ 到底部]` + Todo pill/card): floats ABOVE the docked bar
            //    and is NEVER measured into WebView `--aa-inset-bottom`, preventing post-bottom -38dp/-240dp
            //    shrinkage and `[↓ 到底部]` oscillation.
            // 2. Persistent docked bar (`QueuedMessageBar` + `ApprovalDock` + `Composer` + `imeAwareBottomPadding`):
            //    measured outside `.imeAwareBottomPadding()` and minus transient Composer `/` `@` popover height.
            Column(
                Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                ConversationFloatingPillRow(
                    showsTodo = conversation.showsTodoPill,
                    progress = conversation.checklistProgress,
                    entries = conversation.activeTodoEntries,
                    isLoadingTodo = conversation.activeTodoLoading,
                    todoError = conversation.activeTodoError,
                    showsScrollToBottom = !bridge.atBottom || navigation.debugForceScrollToBottom,
                    isTodoExpanded = isTodoExpanded,
                    onToggleTodoExpanded = { isTodoExpanded = !isTodoExpanded },
                    onRetryTodo = { checklistSlotId?.let { assembly.conversationRuntime.startWatchingTodoSlot(it) } },
                    onScrollToBottom = { bridge.scrollToBottom() },
                )

                Column(
                    Modifier
                        .fillMaxWidth()
                        .onGloballyPositioned { coords ->
                            val next = with(density) { coords.size.height.toDp().value }
                            if (abs(dockedChromeDpState.floatValue - next) >= 0.5f) {
                                dockedChromeDpState.floatValue = next
                                scheduleLayoutSync()
                            }
                        }
                        .imeAwareBottomPadding()
                        .onGloballyPositioned { coords ->
                            // Measured strictly inside `.imeAwareBottomPadding()` so `dockedBarContentDpState`
                            // tracks pure docked chrome height without IME/nav padding.
                            val nextBar = with(density) { coords.size.height.toDp().value }
                            if (abs(dockedBarContentDpState.floatValue - nextBar) >= 0.5f) {
                                dockedBarContentDpState.floatValue = nextBar
                            }
                        },
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (conversation.activeQueued.isNotEmpty()) {
                        QueuedMessageBar(
                            items = conversation.activeQueued,
                            canSteer = canSteer,
                            onSteer = { assembly.conversationActions.promoteQueued(it.id, "steer") },
                            onEdit = { assembly.conversationActions.recallQueuedForEdit(it) },
                            onCancel = { assembly.conversationActions.cancelQueued(it.id) },
                            onCopy = {
                                assembly.bridgeCoordinator.copyToClipboard(it)
                                navigation.showToast(l10n("已复制"))
                            },
                            onOpenMenu = { navigation.activeMenu = it },
                        )
                    }

                    if (nonBlockingInteraction != null) {
                        ApprovalDock(
                            interaction = nonBlockingInteraction,
                            toolContext = assembly.conversationRuntime.toolContextFor(nonBlockingInteraction),
                            agentLabel = agentLabel,
                            totalCount = conversation.activeInteractions.size,
                            isBlocking = false,
                            enabled = canInteract,
                            onInteract = { id, actId, input -> assembly.conversationActions.respondInteraction(id, actId, input) },
                            onOpenUrl = { url -> CustomTabsLauncher.open(context, url, darkTheme = dark) },
                            onOpenSlot = { slotId -> navigation.openPanelSheet(tab = "subagent", slotId = slotId) },
                            onCopy = {
                                assembly.bridgeCoordinator.copyToClipboard(it)
                                navigation.showToast(l10n("已复制命令"))
                            },
                        )
                    }

                    // Plan A: Blocking ApprovalDock morphs cleanly IN PLACE of Composer!
                    // Disable SizeTransform clipping so Composer's `[+]` Press.Scale swell and bottom shadow never clip.
                    AnimatedContent(
                        targetState = blockingInteraction,
                        transitionSpec = {
                            ((slideInVertically(iosSpring(0.25f, 0.92f)) { it / 4 } + fadeIn(UIKitMotion.iosTween(170))) togetherWith
                                fadeOut(UIKitMotion.iosTween(120))) using SizeTransform(clip = false)
                        },
                        label = "primaryBottomDock",
                    ) { blocking ->
                        if (blocking != null) {
                            ApprovalDock(
                                interaction = blocking,
                                toolContext = assembly.conversationRuntime.toolContextFor(blocking),
                                agentLabel = agentLabel,
                                totalCount = conversation.activeInteractions.size,
                                isBlocking = true,
                                enabled = canInteract,
                                onInteract = { id, actId, input -> assembly.conversationActions.respondInteraction(id, actId, input) },
                                onOpenUrl = { url -> CustomTabsLauncher.open(context, url, darkTheme = dark) },
                                onOpenSlot = { slotId -> navigation.openPanelSheet(tab = "subagent", slotId = slotId) },
                                onCopy = {
                                    assembly.bridgeCoordinator.copyToClipboard(it)
                                    navigation.showToast(l10n("已复制命令"))
                                },
                            )
                        } else if (session?.isProviderUnavailable == true && session.providerLock != null) {
                            ProviderLockedBar(
                                agentLabel = agentLabel,
                                lock = session.providerLock!!,
                                continuing = conversation.isContinuingWithProvider,
                                enabled = !isOffline && !isDeviceDowngraded && !isUnpairedEncrypted,
                                onOpenMenu = { req -> navigation.activeMenu = req },
                                onContinue = { providerId, providerName ->
                                    assembly.conversationActions.continueActiveSessionWithProvider(providerId, providerName)
                                },
                            )
                        } else {
                            Composer(
                                agentLabel = agentLabel,
                                running = isRunning,
                                sending = conversation.isSendingMessage,
                                uploading = conversation.isUploadingAttachment,
                                disabled = composerDisabled,
                                placeholderCandidates = composerPlaceholderCandidates,
                                disabledPlaceholder = composerDisabledPlaceholder,
                                canQueue = canQueue,
                                canSteer = canSteer,
                                canCompact = canCompact,
                                canEditSelections = canEditSelections,
                                selections = session?.selections.orEmpty(),
                                commands = session?.commands.orEmpty(),
                                usage = session?.usage,
                                recalledDraft = conversation.pendingRecalledDraft,
                                onConsumeRecalledDraft = { conversation.pendingRecalledDraft = null },
                                pickedAttachments = conversation.pendingPickedAttachments,
                                onConsumePickedAttachments = { conversation.pendingPickedAttachments = emptyList() },
                                onSend = { text, atts, delivery -> assembly.conversationActions.sendMessage(text, atts, delivery) },
                                onBeforeSend = { bridge.beginSendFollowToBottom() },
                                onSendWithRestore = { text, atts, delivery, restore ->
                                    assembly.conversationActions.sendMessage(text, atts, delivery, restoreOnFailure = restore)
                                },
                                onInterrupt = { assembly.conversationActions.interruptActiveTurn() },
                                onPickPhotos = onPickPhotos,
                                onPickFiles = onPickFiles,
                                onSearchWorkspaceFiles = { q ->
                                    val cwd = session?.cwd.orEmpty()
                                    if (cwd.isBlank()) emptyList() else assembly.deviceRpcActions.searchDeviceFiles(deviceId, cwd, q)
                                },
                                onUpdateSelection = { selId, upd -> assembly.conversationActions.updateSelection(selId, upd) },
                                onExecuteSlashCommand = { cmd, args -> assembly.conversationActions.executeSlashCommand(cmd, args) },
                                onCompactContext = { assembly.conversationActions.compactActiveContext() },
                                onFloatingPopoverHeightDp = { h ->
                                    if (abs(composerPopoverDpState.floatValue - h) >= 0.5f) {
                                        composerPopoverDpState.floatValue = h
                                        scheduleLayoutSync()
                                    }
                                },
                                deviceId = deviceId,
                                deviceName = assembly.deviceTopology.resolveDeviceName(deviceId),
                                sessionId = sessionId,
                                agentId = session?.agent?.id,
                                cwd = session?.cwd,
                                draftKey = "conv:$deviceId:$sessionId",
                            )
                        }
                    }
                }
            }
        },
    ) {
        // Full-bleed conversation thread WebView with 120Hz `WindowInsetsAnimationCompat` glide.
        // `suppressWebViewImeInsets = true` prevents Chromium M139+ from shrinking visual/layout
        // viewports for IME on top of native `--aa-inset-bottom` (zero keyboard double-counting).
        WebViewHost(
            bridge = bridge,
            owner = "chat:$deviceId:$sessionId",
            modifier = Modifier.fillMaxSize(),
            imeAnimationCallback = imeAnimationCallback,
            suppressWebViewImeInsets = true,
            pauseWhenOccluded = true,
        )
    }
}

/**
 * 1:1 Android counterpart to iOS `ConversationPanelSheet.swift`:
 * - Opaque Web `--background` canvas (`#FFFFFF` / `#000000`) with zero duplicate native title/tab bar.
 * - Top-right floats a native Liquid Glass `[+  ×]` `GlassToolbarGroup` on the EXACT same horizontal
 *   row as Web's `<SidePanel>` `[data-slot="panel-tabbar"]`, synchronized via `--aa-inset-top`,
 *   `--aa-panel-tabbar-height`, and `--aa-panel-controls-clearance`.
 * - Bottom floats the iOS Liquid Glass capsule `TerminalExtraKeysBar` above `navigationBars + ime`
 *   whenever the active tab (synced live from `chrome.actions` subtitle) is `"terminal"`.
 */
@Composable
fun ConversationPanelSheet(
    panel: PanelSheetState?,
) {
    val assembly = LocalAppShell.current
    val settings = LocalSettingsStore.current
    val visible = panel != null
    ModalSheet(
        visible = visible,
        onDismiss = { assembly.bridgeCoordinator.closePanelSheet() },
        allowsLarge = true,
        allowsMedium = true,
        tabletWide = true,
        opaqueCanvas = true,
        showGrabberHeader = false,
        initialLarge = settings.panelSheetPrefersLarge,
        onDetentChanged = { settings.updatePanelSheetPrefersLarge(it) },
    ) {
        val current = panel ?: return@ModalSheet
        val notifyDismissing = LocalSheetNotifyDismissing.current
        val sheetBridge = rememberDeferredSheetBridge(current.deviceId, current.sessionId)
        val dark = LocalDark.current
        val config = LocalConfiguration.current
        val density = LocalDensity.current
        val haptics = LocalHapticFeedback.current

        val activeTab = sheetBridge?.barSubtitle?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: current.tab
        val showTerminalExtraKeys = activeTab == "terminal"
        val isTabletFloatingCard = config.screenWidthDp >= 600
        val restingBottomSafe = rememberRestingBottomSafeInset()
        val imeBottomDp = with(density) { WindowInsets.ime.getBottom(density).toDp().value }
        val tabletCardBottomInsetDp = if (isTabletFloatingCard) {
            val cardBottomClearance = restingBottomSafe.value + 16f
            (imeBottomDp - cardBottomClearance).coerceAtLeast(0f) + 12f
        } else {
            0f
        }
        val sheetCorners = LocalSheetCornerMetrics.current
        val terminalBarHeightDpState = remember { mutableFloatStateOf(0f) }
        val panelTopDp = sheetCorners.topInset.value
        val panelEndDp = sheetCorners.endInset
        var controlsClearanceDp by remember(panelEndDp) { mutableFloatStateOf((104f + panelEndDp.value).coerceAtLeast(116f)) }
        val panelTabHeightDp = UIKitMetrics.toolbarButtonDiameter.value // 44dp matching [+ ×] pill height

        LaunchedEffect(sheetBridge, current) {
            sheetBridge?.navigate(assembly.bridgeCoordinator.panelBridgeRoute(current))
        }

        LaunchedEffect(
            sheetBridge,
            dark,
            config.fontScale,
            restingBottomSafe,
            isTabletFloatingCard,
            showTerminalExtraKeys,
            panelTopDp,
            settings.chatDetail,
            settings.subagentDetail,
            settings.sendWhileRunning,
            sheetBridge?.isReady,
        ) {
            val bridge = sheetBridge ?: return@LaunchedEffect
            snapshotFlow { terminalBarHeightDpState.floatValue }.collectLatest { barH ->
                val baseSafeDp = if (isTabletFloatingCard) 0f else restingBottomSafe.value
                val bottomDp = if (showTerminalExtraKeys) {
                    barH.takeIf { it > 0f } ?: (baseSafeDp + 54f)
                } else {
                    baseSafeDp
                }
                bridge.setTheme(
                    dark = dark,
                    topDp = panelTopDp,
                    bottomDp = bottomDp,
                    fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
                    reduceMotion = false,
                    highContrast = false,
                )
                if (bridge.isReady) {
                    bridge.send(NativeToWebMessage.ChromePrefs(assembly.bridgeCoordinator.chromePrefsPayload()))
                    bridge.setPanelHeaderMetrics(
                        topDp = panelTopDp,
                        heightDp = panelTabHeightDp,
                        clearanceDp = controlsClearanceDp,
                    )
                }
            }
        }
        LaunchedEffect(sheetBridge, panelTopDp, controlsClearanceDp, sheetBridge?.isReady) {
            val bridge = sheetBridge ?: return@LaunchedEffect
            if (bridge.isReady) {
                bridge.setPanelHeaderMetrics(
                    topDp = panelTopDp,
                    heightDp = panelTabHeightDp,
                    clearanceDp = controlsClearanceDp,
                )
            }
        }

        // ModalSheet already provides `LocalGlassStageEnv = null` so `[+ ×]` and `TerminalExtraKeysBar`
        // use zero-FBO analytical Static glass without recording `SheetWV`.
        Box(Modifier.fillMaxSize()) {
            if (sheetBridge != null) {
                WebViewHost(
                    bridge = sheetBridge,
                    owner = "panel:${current.deviceId}:${current.sessionId}",
                    modifier = Modifier.fillMaxSize(),
                    suppressWebViewImeInsets = showTerminalExtraKeys,
                )
            }

            // Top-right floating Liquid Glass [+ ×] pill concentric with the top-right sheet corner
            // and aligned pixel-for-pixel with Web's panel tab strip.
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = sheetCorners.topInset, end = panelEndDp)
                    .onGloballyPositioned { coords ->
                        val wDp = with(density) { coords.size.width.toDp().value }
                        controlsClearanceDp = (wDp + panelEndDp.value + 12f).coerceAtLeast(108f)
                    }
                    .claimTouches(),
            ) {
                GlassToolbarGroup { interaction ->
                    GlassToolbarAction("Plus", l10n("新建标签页"), interaction) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        sheetBridge?.triggerAction("panel.new_tab")
                    }
                    GlassToolbarAction("xmark", l10n("关闭面板"), interaction) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        notifyDismissing?.invoke()
                        assembly.bridgeCoordinator.closePanelSheet()
                    }
                }
            }

            // Bottom floating Liquid Glass capsule TerminalExtraKeysBar (1:1 `TerminalExtraKeysBar.swift`)
            if (showTerminalExtraKeys) {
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
                        .let { mod ->
                            if (isTabletFloatingCard) mod.padding(bottom = tabletCardBottomInsetDp.dp)
                            else mod.imeAwareBottomPadding(restingGap = 10.dp, imeGap = 8.dp)
                        }
                        .padding(start = 12.dp, end = 12.dp, top = 8.dp)
                        .claimTouches(),
                ) {
                    TerminalExtraKeysBar(
                        onSendKey = { key, ctrl, alt, shift ->
                            sheetBridge?.send(NativeToWebMessage.TermKey(key = key, ctrl = ctrl, alt = alt, shift = shift))
                        },
                    )
                }
            }
        }
    }
}

/**
 * 1:1 Android counterpart to iOS `TerminalExtraKeysBar.swift`:
 * Floating Liquid Glass capsule (`glass(RoundedCornerShape(50))`) with horizontal fade mask and
 * pill-shaped monospace keys (`Ctrl`, `^C`, `Esc`, `Tab`, `↑`, `↓`, `←`, `→`, `Home`, `End`, `PgUp`, `PgDn`).
 */
@Composable
fun TerminalExtraKeysBar(
    onSendKey: (key: String, ctrl: Boolean, alt: Boolean, shift: Boolean) -> Unit,
) {
    val c = UIKit.colors
    val haptics = LocalHapticFeedback.current
    var ctrlLatched by remember { mutableStateOf(false) }

    val keys = listOf(
        "Esc" to "escape",
        "Tab" to "tab",
        "↑" to "up",
        "↓" to "down",
        "←" to "left",
        "→" to "right",
        "Home" to "home",
        "End" to "end",
        "PgUp" to "page_up",
        "PgDn" to "page_down",
    )

    Box(
        Modifier
            .fillMaxWidth()
            .glass(ContinuousCapsule)
            .padding(horizontal = 6.dp),
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .clip(ContinuousCapsule)
                .graphicsLayer { compositingStrategy = CompositingStrategy.Offscreen }
                .drawWithContent {
                    drawContent()
                    drawRect(
                        brush = Brush.horizontalGradient(
                            0f to Color.Transparent,
                            0.03f to Color.Black,
                            0.94f to Color.Black,
                            1f to Color.Transparent,
                        ),
                        blendMode = BlendMode.DstIn,
                    )
                }
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 8.dp, vertical = 7.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // Ctrl latch pill
            Box(
                Modifier
                    .height(30.dp)
                    .pressable(Press.Scale) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        ctrlLatched = !ctrlLatched
                        onSendKey("ctrl", false, false, false)
                    }
                    .clip(ContinuousCapsule)
                    .background(if (ctrlLatched) c.primaryControlBackground else c.fillTertiary)
                    .padding(horizontal = 11.dp),
                contentAlignment = Alignment.Center,
            ) {
                UIKitText(
                    "Ctrl",
                    font = UIKitFonts.caption,
                    weight = 600,
                    mono = true,
                    color = if (ctrlLatched) c.primaryControlForeground else c.label,
                )
            }

            // ^C shortcut pill
            Box(
                Modifier
                    .height(30.dp)
                    .pressable(Press.Scale) {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        ctrlLatched = false
                        onSendKey("c", true, false, false)
                    }
                    .clip(ContinuousCapsule)
                    .background(c.fillTertiary)
                    .padding(horizontal = 11.dp),
                contentAlignment = Alignment.Center,
            ) {
                UIKitText("^C", font = UIKitFonts.caption, weight = 600, mono = true, color = c.label)
            }

            for ((label, code) in keys) {
                Box(
                    Modifier
                        .height(30.dp)
                        .pressable(Press.Scale) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onSendKey(code, ctrlLatched, false, false)
                            if (ctrlLatched) ctrlLatched = false
                        }
                        .clip(ContinuousCapsule)
                        .background(c.fillTertiary)
                        .padding(horizontal = 11.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    UIKitText(label, font = UIKitFonts.caption, weight = 500, mono = true, color = c.label)
                }
            }
        }
    }
}

/**
 * Matches desktop `conversation-header.tsx` (L175-201):
 * - With agent: foreground primary Agent icon with a 6dp device-color dot + 1dp top-bar background ring at bottom-right.
 * - Without agent: degrades to an 8dp device-color dot.
 */
@Composable
private fun ConversationHeaderIdentityIcon(
    agentId: String?,
    deviceSwatchColor: Color,
    ringColor: Color,
) {
    val c = UIKit.colors
    if (agentId != null) {
        Box(
            Modifier.size(20.dp),
            contentAlignment = Alignment.Center,
        ) {
            AgentIcon(agentId, size = 18.dp, tint = c.label)
            Box(
                Modifier
                    .align(Alignment.BottomEnd)
                    .offset(x = 2.dp, y = 1.dp)
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(ringColor)
                    .padding(1.dp)
                    .clip(CircleShape)
                    .background(deviceSwatchColor),
            )
        }
    } else {
        Box(
            Modifier.size(16.dp),
            contentAlignment = Alignment.Center,
        ) {
            Box(
                Modifier
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(deviceSwatchColor),
            )
        }
    }
}
