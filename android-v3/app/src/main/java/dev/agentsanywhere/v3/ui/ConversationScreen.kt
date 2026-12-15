package dev.agentsanywhere.v3.ui

import android.provider.Settings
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
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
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
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.composer.ComposerPlaceholderPolicy
import dev.agentsanywhere.v3.core.composer.ComposerSessionAccess
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AAMotion
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.iosSpring
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AgentIcon
import dev.agentsanywhere.v3.design.ContinuousCapsule
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassMode
import dev.agentsanywhere.v3.design.GlassToolbarAction
import dev.agentsanywhere.v3.design.GlassToolbarGroup
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.MenuItem
import dev.agentsanywhere.v3.design.MenuRequest
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.glass
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import kotlinx.coroutines.delay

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
    state: AppState,
    deviceId: String,
    sessionId: String,
    isSplitLayout: Boolean,
    onOpenDrawer: () -> Unit,
    onPickPhotos: () -> Unit,
    onPickFiles: () -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val density = LocalDensity.current
    val context = LocalContext.current
    val config = LocalConfiguration.current
    val bridge = state.webPool.main
    val backdrop = if (LocalGlassMode.current == GlassMode.Blur) rememberLayerBackdrop() else null

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    val imeBottom = WindowInsets.ime.asPaddingValues().calculateBottomPadding()
    val imeVisible = imeBottom > 4.dp
    val headerHeight = statusTop + AAMetrics.toolbarHeight + 12.dp
    var bottomChromeDp by remember { mutableFloatStateOf(96f) }
    var isTodoExpanded by remember(sessionId, state.debugTodoExpanded) { mutableStateOf(state.debugTodoExpanded) }

    val reduceMotion = remember(config) {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }

    val restingCollapsedChromeDp = navBottom.value +
        dev.agentsanywhere.v3.core.bridge.SendFollowBottomController.RESTING_COLLAPSED_BAR_DP +
        (if (state.activeQueued.isNotEmpty()) 56f else 0f)
    val effectiveBottomInsetDp = bridge.effectiveConversationBottomInsetDp(
        measuredChromeDp = bottomChromeDp,
        restingCollapsedChromeDp = restingCollapsedChromeDp,
        imeVisible = imeVisible,
    )

    // Debounce `chrome.theme` inset updates during rapid IME keyboard motion to keep 120Hz frame pacing smooth,
    // while applying frame-0 send-collapse forecasts immediately so collapse & scroll-to-bottom glide in one pass.
    LaunchedEffect(
        dark,
        headerHeight,
        effectiveBottomInsetDp,
        bridge.sendCollapseForecastActive,
        config.fontScale,
        state.chatFontSize,
        state.chatDetail,
        state.subagentDetail,
        state.sendWhileRunning,
        reduceMotion,
        bridge.isReady,
    ) {
        if (!bridge.sendCollapseForecastActive) {
            delay(16L)
        }
        bridge.setTheme(
            dark = dark,
            topDp = headerHeight.value,
            bottomDp = effectiveBottomInsetDp,
            fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(
                systemFontScale = config.fontScale,
                multiplier = state.chatFontScaleMultiplier,
            ),
            reduceMotion = reduceMotion,
            highContrast = false,
        )
        if (bridge.isReady) {
            bridge.setSafeTop(statusTop.value)
            bridge.send(NativeToWebMessage.ChromePrefs(state.chromePrefsPayload()))
        }
    }

    // Watch checklist slot when Todo card expands
    val checklistSlotId = state.primaryChecklistSlot?.id
    LaunchedEffect(isTodoExpanded, checklistSlotId) {
        if (isTodoExpanded && checklistSlotId != null) {
            state.startWatchingTodoSlot(checklistSlotId)
        } else {
            state.stopWatchingTodoSlot()
        }
    }
    LaunchedEffect(state.showsTodoPill) {
        if (!state.showsTodoPill && isTodoExpanded) isTodoExpanded = false
    }

    val device = state.devices.firstOrNull { it.id == deviceId }
    val session = state.activeSession
    val summary = state.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
    val title = SessionTitles.conversationTitle(session?.title, summary?.title)?.takeIf { it.isNotBlank() } ?: "对话"
    val agentId = session?.agent?.id?.takeIf { it.isNotBlank() } ?: summary?.agent?.takeIf { it.isNotBlank() }
    val resolvedAgentName = session?.agent?.title?.takeIf { it.isNotBlank() }
        ?: agentId?.let { agentDisplayName(it, null) }
    val agentLabel = resolvedAgentName ?: "Agent"
    val deviceSwatchColor = semanticDeviceColor(deviceId, state.resolveDeviceColor(deviceId))
    val isEncrypted = state.tunnelPool.requiresE2ee(deviceId) || device?.modeHint == "encrypted"
    val isPaired = state.isDevicePaired(deviceId)
    val isDeviceNormalDowngraded = device != null && state.isDeviceNormalDowngraded(device)
    val isDeviceDowngraded = device != null && state.isDeviceDowngraded(device)
    val isUnpairedEncrypted = isEncrypted && !isPaired
    val isRunning = session?.status == "running" || summary?.state == "running"
    val isDeviceOnline = if (device != null) device.presence == "online" else !state.devicesLoaded
    val effectiveSyncPhase = state.debugSyncPhaseOverride ?: state.activeConversationSyncPhase
    val showsOfflineCachedNotice = !isDeviceOnline || state.activeConversationStale
    val isOffline = showsOfflineCachedNotice

    val blockingInteraction = if (isOffline) null else state.activeInteractions.firstOrNull { it.blocking }
    val nonBlockingInteraction = if (isOffline || blockingInteraction != null) null else state.activeInteractions.firstOrNull { !it.blocking }
    // Decouple ApprovalDock `canInteract` from `canSend` (playbook §5.2)
    val canInteract = isDeviceOnline && !isDeviceDowngraded && !isUnpairedEncrypted && (session?.capabilityAvailable("interact") ?: true)
    val canQueue = session?.capabilityAvailable("queue") ?: true
    val canSteer = session?.capabilityAvailable("steer") ?: false
    val isWaitingInteraction = session?.status == "waiting_interaction" || state.activeInteractions.isNotEmpty()
    val isSessionReadOnly = ComposerSessionAccess.isSessionReadOnly(
        session = session,
        isRunning = isRunning,
        isWaitingInteraction = isWaitingInteraction,
        canQueue = canQueue,
        canSteer = canSteer,
    )
    val composerDisabled = isOffline || isDeviceDowngraded || isUnpairedEncrypted || isSessionReadOnly
    val composerDisabledPlaceholder = when {
        isDeviceNormalDowngraded -> "设备已切回标准保护，请先更新信任"
        isDeviceDowngraded -> "请确认更新信任后再连接"
        isUnpairedEncrypted -> "请先完成设备配对"
        isOffline -> "设备离线"
        isSessionReadOnly -> "当前对话只读"
        else -> "设备离线"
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
    val isLivePinned = state.isLiveUpdatePinned(deviceId, sessionId)
    var moreBtnAnchor by remember { mutableStateOf(Rect.Zero) }
    val haptics = LocalHapticFeedback.current

    LaunchedEffect(blockingInteraction != null) {
        if (blockingInteraction != null) isTodoExpanded = false
    }

    CompositionLocalProvider(LocalWebBackdrop provides backdrop) {
        Box(Modifier.fillMaxSize().background(c.background)) {
            // Full-bleed conversation thread WebView
            WebViewHost(
                bridge = bridge,
                owner = "chat:$deviceId:$sessionId",
                modifier = Modifier.fillMaxSize(),
                backdrop = backdrop,
            )

            // Top soft scroll-edge blur + Native Liquid Glass TopBar + Status Banner
            // Floating Liquid Glass buttons sample `LocalWebBackdrop` (`backdrop`) directly so scrolled
            // text, code blocks, and images refract crisply through the toolbar capsules without double-scrimming.
            Box(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                TopEdge(start = headerHeight + AAMetrics.topEdgeBelowHeader, safeInset = statusTop)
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
                            GlassCircleButton(
                                symbol = "TextAlignStart",
                                label = if (isSplitLayout) "切换侧栏" else "打开侧栏",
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
                                        AAText(
                                            title,
                                            font = AAFonts.headline,
                                            color = c.label,
                                            maxLines = 1,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        if (isEncrypted && isPaired) {
                                            AASymbol("Lock", size = AAMetrics.toolbarStatusIcon, tint = c.green)
                                        }
                                    }
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        when {
                                            isRunning && blockingInteraction == null -> AASpinner(11.dp, color = c.controlSecondaryLabel)
                                            blockingInteraction != null -> AASymbol("Hand", size = 11.dp, tint = c.orange)
                                            isOffline -> AASymbol("WifiOff", size = 11.dp, tint = c.controlSecondaryLabel)
                                        }
                                        val statusText = when {
                                            isOffline -> "设备离线"
                                            blockingInteraction != null -> "等待回应"
                                            isRunning -> "正在处理任务"
                                            else -> null
                                        }
                                        val sub = listOfNotNull(agentLabel, state.resolveDeviceName(deviceId), statusText).joinToString(" · ")
                                        AAText(sub, font = AAFonts.caption, color = c.controlSecondaryLabel, maxLines = 1)
                                    }
                                }
                            }
                            // 1:1 iOS `EmbeddedWebPageViewController`: [PanelBottom (工作区面板) | Ellipsis (对话菜单)]
                            GlassToolbarGroup { interaction ->
                                GlassToolbarAction(
                                    symbol = "PanelBottom",
                                    label = "工作区面板",
                                    interaction = interaction,
                                    iconSize = 19.dp,
                                    onClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        state.openPanelSheet(tab = "restore")
                                    },
                                )
                                GlassToolbarAction(
                                    symbol = "Ellipsis",
                                    label = "对话菜单",
                                    interaction = interaction,
                                    iconSize = 20.dp,
                                    modifier = Modifier.onGloballyPositioned { moreBtnAnchor = it.boundsInRoot() },
                                    onClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        state.activeMenu = MenuRequest(
                                            anchor = moreBtnAnchor,
                                            alignEnd = true,
                                            items = listOf(
                                                MenuItem("重命名", "Pencil", enabled = canRename) {
                                                    state.openRenameConversationPrompt(deviceId, sessionId, title)
                                                },
                                                MenuItem(if (isPinned) "取消置顶" else "置顶", if (isPinned) "PinOff" else "Pin") {
                                                    state.togglePinSession(deviceId, sessionId, !isPinned)
                                                },
                                                MenuItem(
                                                    if (isLivePinned) "取消固定实时通知" else "固定到实时通知",
                                                    if (isLivePinned) "BellOff" else "Bell",
                                                ) {
                                                    state.togglePinLiveUpdate(deviceId, sessionId)
                                                },
                                                MenuItem("分叉", "GitFork", enabled = canFork) {
                                                    state.forkActiveSession()
                                                },
                                                MenuItem(
                                                    if (canCompact) "压缩上下文" else "此 Agent 不支持压缩上下文",
                                                    "Shrink",
                                                    enabled = canCompact,
                                                ) {
                                                    state.compactActiveContext()
                                                },
                                                MenuItem(
                                                    if (isRunning) "停止会话后可重载" else "重载",
                                                    "RefreshCw",
                                                    enabled = canReload,
                                                ) {
                                                    state.reloadActiveSession()
                                                },
                                                MenuItem("详情", "Info", divider = true) {
                                                    state.sessionDetailsOpen = true
                                                },
                                                MenuItem("复制对话 ID", "Copy") {
                                                    state.copyToClipboard(sessionId)
                                                    state.showToast("已复制对话 ID", "success")
                                                },
                                                MenuItem("导出上下文", "FileOutput") {
                                                    state.exportContextOpen = true
                                                },
                                                MenuItem("导出已加载的消息 (JSON)", "Download") {
                                                    state.exportLoadedMessagesJson()
                                                },
                                                MenuItem("打开设备", "Laptop") {
                                                    state.openDevice(deviceId)
                                                },
                                                MenuItem(
                                                    if (isHidden) "恢复显示" else "隐藏对话",
                                                    if (isHidden) "Eye" else "EyeOff",
                                                    divider = true,
                                                    enabled = canHide,
                                                ) {
                                                    if (isHidden) {
                                                        state.restoreSession(deviceId, sessionId, restorePinned = isPinned)
                                                    } else {
                                                        state.hideSession(deviceId, sessionId)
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
                    val isNormalDowngraded = device != null && state.isDeviceNormalDowngraded(device)
                    val bannerError = state.activeConversationErrorBanner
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
                    val bannerFadeIn = if (reduceMotion) tween<Float>(0) else AAMotion.iosTween<Float>(180)
                    val bannerFadeOut = if (reduceMotion) tween<Float>(0) else AAMotion.iosTween<Float>(130)
                    AnimatedVisibility(
                        visible = activeBannerKind != 0,
                        enter = fadeIn(bannerFadeIn) + slideInVertically(iosSpring(0.24f, 0.94f)) { if (reduceMotion) 0 else -it / 2 },
                        exit = fadeOut(bannerFadeOut) + slideOutVertically(AAMotion.iosTween(130)) { if (reduceMotion) 0 else -it / 2 },
                        modifier = Modifier.align(Alignment.CenterHorizontally).padding(top = 6.dp, start = 18.dp, end = 18.dp),
                    ) {
                        val capsuleAnim = if (reduceMotion) {
                            Modifier
                        } else {
                            Modifier.animateContentSize(
                                animationSpec = iosSpring(AAMotion.panelSpring.response, AAMotion.panelSpring.dampingRatio),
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
                                    AASymbol("ShieldAlert", size = 15.dp, tint = c.orange)
                                    AAText(
                                        "已切回标准保护，已拦截连接",
                                        font = AAFonts.footnote,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 2,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    AAText(
                                        "以标准保护重新连接",
                                        font = AAFonts.footnote,
                                        weight = 600,
                                        color = c.orange,
                                        maxLines = 1,
                                        modifier = Modifier.pressable(Press.Dim) {
                                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                            state.requestNormalFallbackConfirm(deviceId)
                                        },
                                    )
                                }
                                1 -> Row(
                                    modifier = capsuleAnim,
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    AASymbol("TriangleAlert", size = 15.dp, tint = c.orange)
                                    AAText(
                                        renderedError.orEmpty(),
                                        font = AAFonts.subheadline,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 2,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    Box(Modifier.pressable(Press.Dim) { state.activeConversationErrorBanner = null }) {
                                        AASymbol("X", size = 14.dp, tint = c.controlSecondaryLabel)
                                    }
                                }
                                2 -> Row(
                                    modifier = capsuleAnim,
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    // Continuous spinner shared across Reconnecting -> Syncing(true) -> Syncing(false)
                                    AASpinner(14.dp)
                                    AnimatedContent(
                                        targetState = renderedSyncPhase.bannerText,
                                        transitionSpec = {
                                            if (reduceMotion) {
                                                fadeIn(tween(0)) togetherWith fadeOut(tween(0))
                                            } else {
                                                fadeIn(AAMotion.iosTween(160)) togetherWith fadeOut(AAMotion.iosTween(120))
                                            }
                                        },
                                        label = "sync_banner_text",
                                    ) { text ->
                                        AAText(
                                            text,
                                            font = AAFonts.footnote,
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
                                            fadeIn(AAMotion.iosTween(160)) + expandHorizontally(
                                                animationSpec = iosSpring(0.24f, 0.94f),
                                                expandFrom = Alignment.End,
                                            )
                                        },
                                        exit = if (reduceMotion) {
                                            fadeOut(tween(0))
                                        } else {
                                            fadeOut(AAMotion.iosTween(120)) + shrinkHorizontally(
                                                animationSpec = AAMotion.iosTween(120),
                                                shrinkTowards = Alignment.End,
                                            )
                                        },
                                    ) {
                                        AAText(
                                            "重试",
                                            font = AAFonts.footnote,
                                            weight = 600,
                                            color = c.controlSecondaryLabel,
                                            modifier = Modifier.pressable(Press.Dim) {
                                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                state.reconnectActiveConversation(force = true)
                                            },
                                        )
                                    }
                                }
                                else -> Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    AASymbol("WifiOff", size = 15.dp, tint = c.controlSecondaryLabel)
                                    AAText(
                                        "设备离线，正在显示缓存的对话，只能查看。",
                                        font = AAFonts.footnote,
                                        weight = 500,
                                        color = c.label,
                                        maxLines = 2,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Bottom floating chrome: Todo + ScrollToBottom -> QueuedMessageBar -> Non-blocking Dock -> Blocking Dock OR Composer
            Column(
                Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
                    .onGloballyPositioned { coords ->
                        bottomChromeDp = with(density) { coords.size.height.toDp().value }
                    }
                    .padding(bottom = 10.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                ConversationFloatingPillRow(
                    showsTodo = state.showsTodoPill,
                    progress = state.checklistProgress,
                    entries = state.activeTodoEntries,
                    isLoadingTodo = state.activeTodoLoading,
                    todoError = state.activeTodoError,
                    showsScrollToBottom = !bridge.atBottom || state.debugForceScrollToBottom,
                    isTodoExpanded = isTodoExpanded,
                    onToggleTodoExpanded = { isTodoExpanded = !isTodoExpanded },
                    onRetryTodo = { checklistSlotId?.let { state.startWatchingTodoSlot(it) } },
                    onScrollToBottom = { bridge.scrollToBottom() },
                )

                if (state.activeQueued.isNotEmpty()) {
                    QueuedMessageBar(
                        items = state.activeQueued,
                        canSteer = canSteer,
                        onSteer = { state.promoteQueued(it.id, "steer") },
                        onEdit = { state.recallQueuedForEdit(it) },
                        onCancel = { state.cancelQueued(it.id) },
                        onCopy = {
                            state.copyToClipboard(it)
                            state.showToast("已复制")
                        },
                    )
                }

                if (nonBlockingInteraction != null) {
                    ApprovalDock(
                        interaction = nonBlockingInteraction,
                        toolContext = state.toolContextFor(nonBlockingInteraction),
                        agentLabel = agentLabel,
                        totalCount = state.activeInteractions.size,
                        isBlocking = false,
                        enabled = canInteract,
                        onInteract = { id, actId, input -> state.respondInteraction(id, actId, input) },
                        onOpenUrl = { url -> CustomTabsLauncher.open(context, url, darkTheme = dark) },
                        onOpenSlot = { slotId -> state.openPanelSheet(tab = "subagent", slotId = slotId) },
                        onCopy = {
                            state.copyToClipboard(it)
                            state.showToast("已复制命令")
                        },
                    )
                }

                // Plan A: Blocking ApprovalDock morphs cleanly IN PLACE of Composer!
                // Disable SizeTransform clipping so Composer's `[+]` Press.Scale swell and bottom shadow never clip.
                AnimatedContent(
                    targetState = blockingInteraction,
                    transitionSpec = {
                        ((slideInVertically(iosSpring(0.25f, 0.92f)) { it / 4 } + fadeIn(AAMotion.iosTween(170))) togetherWith
                            fadeOut(AAMotion.iosTween(120))) using SizeTransform(clip = false)
                    },
                    label = "primaryBottomDock",
                ) { blocking ->
                    if (blocking != null) {
                        ApprovalDock(
                            interaction = blocking,
                            toolContext = state.toolContextFor(blocking),
                            agentLabel = agentLabel,
                            totalCount = state.activeInteractions.size,
                            isBlocking = true,
                            enabled = canInteract,
                            onInteract = { id, actId, input -> state.respondInteraction(id, actId, input) },
                            onOpenUrl = { url -> CustomTabsLauncher.open(context, url, darkTheme = dark) },
                            onOpenSlot = { slotId -> state.openPanelSheet(tab = "subagent", slotId = slotId) },
                            onCopy = {
                                state.copyToClipboard(it)
                                state.showToast("已复制命令")
                            },
                        )
                    } else {
                        Composer(
                            agentLabel = agentLabel,
                            running = isRunning,
                            sending = state.isSendingMessage,
                            uploading = state.isUploadingAttachment,
                            disabled = composerDisabled,
                            placeholderCandidates = composerPlaceholderCandidates,
                            disabledPlaceholder = composerDisabledPlaceholder,
                            canQueue = canQueue,
                            canSteer = canSteer,
                            canCompact = canCompact,
                            selections = session?.selections.orEmpty(),
                            commands = session?.commands.orEmpty(),
                            usage = session?.usage,
                            recalledDraft = state.pendingRecalledDraft,
                            onConsumeRecalledDraft = { state.pendingRecalledDraft = null },
                            pickedAttachments = state.pendingPickedAttachments,
                            onConsumePickedAttachments = { state.pendingPickedAttachments = emptyList() },
                            onSend = { text, atts, delivery -> state.sendMessage(text, atts, delivery) },
                            onBeforeSend = { bridge.beginSendFollowToBottom() },
                            onSendWithRestore = { text, atts, delivery, restore ->
                                state.sendMessage(text, atts, delivery, restoreOnFailure = restore)
                            },
                            onInterrupt = { state.interruptActiveTurn() },
                            onPickPhotos = onPickPhotos,
                            onPickFiles = onPickFiles,
                            onSearchWorkspaceFiles = { q ->
                                val cwd = session?.cwd.orEmpty()
                                if (cwd.isBlank()) emptyList() else state.searchDeviceFiles(deviceId, cwd, q)
                            },
                            onUpdateSelection = { selId, upd -> state.updateSelection(selId, upd) },
                            onExecuteSlashCommand = { cmd, args -> state.executeSlashCommand(cmd, args) },
                            onCompactContext = { state.compactActiveContext() },
                            state = state,
                            deviceId = deviceId,
                            sessionId = sessionId,
                            agentId = session?.agent?.id,
                            cwd = session?.cwd,
                            draftKey = "conv:$deviceId:$sessionId",
                        )
                    }
                }
            }
        }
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
    state: AppState,
    panel: PanelSheetState?,
) {
    val visible = panel != null
    AASheet(
        visible = visible,
        onDismiss = { state.closePanelSheet() },
        allowsLarge = true,
        allowsMedium = true,
        tabletWide = true,
        opaqueCanvas = true,
        showGrabberHeader = false,
        initialLarge = state.panelSheetPrefersLarge,
        onDetentChanged = { state.updatePanelSheetPrefersLarge(it) },
    ) {
        val current = panel ?: return@AASheet
        val sheetBridge = remember(current.deviceId, current.sessionId) { state.acquireSheetBridge() }
        val dark = LocalDark.current
        val config = LocalConfiguration.current
        val density = LocalDensity.current
        val haptics = LocalHapticFeedback.current
        val panelBackdrop = if (LocalGlassMode.current == GlassMode.Blur) rememberLayerBackdrop() else null

        val activeTab = sheetBridge.barSubtitle?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: current.tab
        val showTerminalExtraKeys = activeTab == "terminal"
        val navBottom = WindowInsets.navigationBars.union(WindowInsets.ime).asPaddingValues().calculateBottomPadding()
        var controlsClearanceDp by remember { mutableFloatStateOf(116f) }
        val panelTopDp = 16f
        val panelTabHeightDp = AAMetrics.toolbarButtonDiameter.value // 44dp matching [+ ×] pill height

        LaunchedEffect(
            dark,
            config.fontScale,
            navBottom,
            showTerminalExtraKeys,
            state.chatDetail,
            state.subagentDetail,
            state.sendWhileRunning,
            sheetBridge.isReady,
        ) {
            val extraBarDp = if (showTerminalExtraKeys) 54f else 0f
            sheetBridge.setTheme(
                dark = dark,
                topDp = panelTopDp,
                bottomDp = navBottom.value + extraBarDp,
                fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
                reduceMotion = false,
                highContrast = false,
            )
            if (sheetBridge.isReady) {
                sheetBridge.send(NativeToWebMessage.ChromePrefs(state.chromePrefsPayload()))
                sheetBridge.setPanelHeaderMetrics(
                    topDp = panelTopDp,
                    heightDp = panelTabHeightDp,
                    clearanceDp = controlsClearanceDp,
                )
            }
        }
        LaunchedEffect(controlsClearanceDp, sheetBridge.isReady) {
            if (sheetBridge.isReady) {
                sheetBridge.setPanelHeaderMetrics(
                    topDp = panelTopDp,
                    heightDp = panelTabHeightDp,
                    clearanceDp = controlsClearanceDp,
                )
            }
        }

        CompositionLocalProvider(LocalWebBackdrop provides panelBackdrop) {
            Box(Modifier.fillMaxSize().background(AA.colors.background)) {
                WebViewHost(
                    bridge = sheetBridge,
                    owner = "panel:${current.deviceId}:${current.sessionId}",
                    modifier = Modifier.fillMaxSize(),
                    backdrop = panelBackdrop,
                )

                // Top-right floating Liquid Glass [+ ×] pill aligned pixel-for-pixel with Web's panel tab strip.
                Box(
                    Modifier
                        .align(Alignment.TopEnd)
                        .padding(top = panelTopDp.dp, end = 12.dp)
                        .onGloballyPositioned { coords ->
                            val wDp = with(density) { coords.size.width.toDp().value }
                            controlsClearanceDp = (wDp + 24f).coerceAtLeast(108f)
                        }
                        .claimTouches(),
                ) {
                    GlassToolbarGroup { interaction ->
                        GlassToolbarAction("Plus", "新建标签页", interaction) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            sheetBridge.triggerAction("panel.new_tab")
                        }
                        GlassToolbarAction("xmark", "关闭面板", interaction) {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            state.closePanelSheet()
                        }
                    }
                }

                // Bottom floating Liquid Glass capsule TerminalExtraKeysBar (1:1 `TerminalExtraKeysBar.swift`)
                if (showTerminalExtraKeys) {
                    Box(
                        Modifier
                            .align(Alignment.BottomCenter)
                            .fillMaxWidth()
                            .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
                            .padding(horizontal = 12.dp, vertical = 8.dp)
                            .claimTouches(),
                    ) {
                        TerminalExtraKeysBar(
                            onSendKey = { key, ctrl, alt, shift ->
                                sheetBridge.send(NativeToWebMessage.TermKey(key = key, ctrl = ctrl, alt = alt, shift = shift))
                            },
                        )
                    }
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
    val c = AA.colors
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
                AAText(
                    "Ctrl",
                    font = AAFonts.caption,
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
                AAText("^C", font = AAFonts.caption, weight = 600, mono = true, color = c.label)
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
                    AAText(label, font = AAFonts.caption, weight = 500, mono = true, color = c.label)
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
    val c = AA.colors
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
