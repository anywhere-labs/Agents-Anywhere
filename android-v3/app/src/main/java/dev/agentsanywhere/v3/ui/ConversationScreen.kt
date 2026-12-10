package dev.agentsanywhere.v3.ui

import android.provider.Settings
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import com.kyant.backdrop.backdrops.rememberLayerBackdrop
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassCapsule
import dev.agentsanywhere.v3.design.GlassCircleButton
import dev.agentsanywhere.v3.design.GlassMode
import dev.agentsanywhere.v3.design.GlassToolbarAction
import dev.agentsanywhere.v3.design.GlassToolbarGroup
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalGlassMode
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.OnGlass
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.claimTouches
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.platform.CustomTabsLauncher

/**
 * Layer-2 Conversation Screen:
 * - Full-bleed resident `MainWV` recorded into Kyant `layerBackdrop` for real Liquid Glass refraction
 * - Variable-blur `TopEdge` + native Liquid Glass TopBar (drawer, title, green lock, right panel, more)
 * - Native `ApprovalDock` (pinned above Composer) + Native `Composer` + scroll-to-bottom glass pill
 * - Native `ConversationPanelSheet` hosting lazy-created `SheetWV` + `TerminalExtraKeysBar`.
 */
@Composable
fun ConversationScreen(
    state: AppState,
    deviceId: String,
    sessionId: String,
    isSplitLayout: Boolean,
    onOpenDrawer: () -> Unit,
    onPickAttachment: () -> Unit,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val density = LocalDensity.current
    val context = LocalContext.current
    val config = LocalConfiguration.current
    val bridge = state.webPool.main
    val backdrop = if (LocalGlassMode.current == GlassMode.Blur) rememberLayerBackdrop() else null
    val topBarBackdrop = rememberLayerBackdrop()

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val headerHeight = statusTop + AAMetrics.toolbarHeight + 12.dp
    var bottomChromeDp by remember { mutableFloatStateOf(96f) }

    val reduceMotion = remember(config) {
        Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    }
    LaunchedEffect(dark, headerHeight, bottomChromeDp, config.fontScale, reduceMotion) {
        bridge.setTheme(
            dark = dark,
            topDp = headerHeight.value,
            bottomDp = bottomChromeDp,
            fontScale = config.fontScale,
            reduceMotion = reduceMotion,
            highContrast = false,
        )
    }

    val device = state.devices.firstOrNull { it.id == deviceId }
    val session = state.activeSession
    val summary = state.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
    val title = session?.title ?: summary?.title ?: "对话"
    val isEncrypted = state.tunnelPool.requiresE2ee(deviceId)
    val isPaired = state.trustStore.record(deviceId) != null
    val isRunning = session?.status == "running" || summary?.state == "running"
    val isOffline = device?.presence != "online" || state.activeConversationStale

    CompositionLocalProvider(LocalWebBackdrop provides backdrop) {
        Box(Modifier.fillMaxSize().background(c.background)) {
            // Full-bleed conversation thread WebView
            WebViewHost(
                bridge = bridge,
                owner = "chat:$deviceId:$sessionId",
                modifier = Modifier.fillMaxSize(),
                backdrop = backdrop,
            )

            // Top soft scroll-edge blur + Liquid Glass TopBar
            Box(Modifier.align(Alignment.TopCenter).fillMaxWidth()) {
                TopEdge(start = headerHeight + AAMetrics.topEdgeBelowHeader, exportTo = topBarBackdrop)
                OnGlass(topBarBackdrop) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .windowInsetsPadding(WindowInsets.statusBars)
                            .padding(horizontal = AAMetrics.toolbarHorizontalInset, vertical = 6.dp)
                            .claimTouches(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(AAMetrics.toolbarTitleGap),
                    ) {
                        if (!isSplitLayout) {
                            GlassCircleButton(
                                symbol = "PanelLeft",
                                label = "打开侧栏",
                                onClick = onOpenDrawer,
                            )
                        }
                        Column(Modifier.weight(1f)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                AAText(title, font = AAFonts.headline, color = c.label, maxLines = 1, modifier = Modifier.weight(1f, fill = false))
                                if (isEncrypted && isPaired) {
                                    AASymbol("Lock", size = AAMetrics.toolbarStatusIcon, tint = c.green)
                                }
                            }
                            val subtitle = buildString {
                                append(device?.name ?: deviceId)
                                if (isOffline) append(" · 离线只读")
                                else if (isRunning) append(" · 运行中")
                            }
                            AAText(subtitle, font = AAFonts.caption, color = c.controlSecondaryLabel, maxLines = 1)
                        }
                        GlassToolbarGroup { interaction ->
                            GlassToolbarAction(
                                symbol = "PanelRight",
                                label = "对话侧栏",
                                interaction = interaction,
                                onClick = { state.openPanelSheet(tab = "files") },
                            )
                            GlassToolbarAction(
                                symbol = "SquareTerminal",
                                label = "终端",
                                interaction = interaction,
                                onClick = { state.openPanelSheet(tab = "terminal") },
                            )
                        }
                    }
                }
            }

            // Bottom floating chrome: Scroll-to-bottom pill + ApprovalDock + Composer
            Column(
                Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
                    .onGloballyPositioned { coords ->
                        bottomChromeDp = with(density) { coords.size.height.toDp().value }
                    }
                    .padding(bottom = AAMetrics.composerBottomPadding),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(AAMetrics.dockToComposerGap),
            ) {
                AnimatedVisibility(
                    visible = !bridge.atBottom,
                    enter = fadeIn() + scaleIn(initialScale = 0.85f),
                    exit = fadeOut() + scaleOut(targetScale = 0.85f),
                ) {
                    GlassCapsule(
                        minHeight = AAMetrics.pillMinHeight,
                        horizontal = AAMetrics.pillHorizontalPadding,
                        modifier = Modifier.pressable(Press.Scale, label = "回到底部") { bridge.scrollToBottom() },
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            AASymbol("ArrowDown", size = AAMetrics.pillIcon, tint = c.label)
                            AAText("到底部", font = AAFonts.footnote, color = c.label)
                        }
                    }
                }

                if (state.activeInteractions.isNotEmpty() && !isOffline) {
                    ApprovalDock(
                        interactions = state.activeInteractions,
                        onAction = { interactionId, action ->
                            val openUrl = action.url
                            if (action.kind == "open_url" && !openUrl.isNullOrBlank()) {
                                CustomTabsLauncher.open(context, openUrl, darkTheme = dark)
                            } else {
                                state.respondInteraction(interactionId, action.id)
                            }
                        },
                    )
                }

                Composer(
                    running = isRunning,
                    disabled = isOffline,
                    selections = session?.selections.orEmpty(),
                    queued = state.activeQueued,
                    onSend = { text, delivery -> state.sendMessage(text, delivery) },
                    onInterrupt = { state.interruptActiveTurn() },
                    onPickAttachment = onPickAttachment,
                    onSelectOption = { sel ->
                        val options = sel.options.orEmpty()
                        if (options.isNotEmpty()) {
                            val currentIdx = options.indexOfFirst { it.value == sel.stringValue }
                            val next = options[(currentIdx + 1) % options.size]
                            state.updateSelection(sel.id, AapSelectionUpdate.Text(next.value))
                        } else if (sel.kind == "toggle") {
                            state.updateSelection(sel.id, AapSelectionUpdate.Toggle(!(sel.boolValue ?: false)))
                        }
                    },
                    onCancelQueued = { state.cancelQueued(it) },
                    onPromoteQueued = { state.promoteQueued(it) },
                )
            }
        }
    }
}

/**
 * Native Liquid Glass Sheet hosting the lazy-created auxiliary `SheetWV`
 * (file tree, code/markdown/image preview, Git Diff, xterm.js terminal + native extra keys bar, Slots).
 * Inside the sheet, `LocalWebBackdrop` is set to null (opaque semantic sheet surface) to conserve GPU memory.
 */
@Composable
fun ConversationPanelSheet(
    state: AppState,
    panel: PanelSheetState?,
) {
    val visible = panel != null
    AASheet(visible = visible, onDismiss = { state.closePanelSheet() }, allowsLarge = true) {
        val current = panel ?: return@AASheet
        val sheetBridge = remember(current.deviceId, current.sessionId) { state.acquireSheetBridge() }
        val dark = LocalDark.current
        val config = LocalConfiguration.current

        LaunchedEffect(dark, config.fontScale) {
            sheetBridge.setTheme(
                dark = dark,
                topDp = 0f,
                bottomDp = 0f,
                fontScale = config.fontScale,
                reduceMotion = false,
                highContrast = false,
            )
        }

        val tabs = listOf("files" to "文件", "diff" to "Diff", "terminal" to "终端", "subagent" to "任务")
        SheetHeader(title = tabs.firstOrNull { it.first == current.tab }?.second ?: "侧栏") {
            state.closePanelSheet()
        }

        // Native tab strip inside sheet
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for ((key, label) in tabs) {
                val active = current.tab == key
                Box(
                    Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(50))
                        .background(if (active) AA.colors.primaryControlBackground else AA.colors.groupedFill)
                        .pressable(Press.Dim) { state.openPanelSheet(tab = key) }
                        .padding(vertical = 8.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    AAText(
                        label,
                        font = AAFonts.footnote,
                        color = if (active) AA.colors.primaryControlForeground else AA.colors.label,
                    )
                }
            }
        }

        // Auxiliary lazy WebView (no nested backdrop blur)
        CompositionLocalProvider(LocalWebBackdrop provides null) {
            Box(Modifier.fillMaxWidth().weight(1f)) {
                WebViewHost(
                    bridge = sheetBridge,
                    owner = "panel:${current.deviceId}:${current.sessionId}",
                    modifier = Modifier.fillMaxSize(),
                    backdrop = null,
                )
            }
        }

        // Native terminal extra keys bar when Terminal tab is active
        if (current.tab == "terminal") {
            TerminalExtraKeysBar(
                onSendKey = { key, ctrl, alt, shift ->
                    sheetBridge.send(NativeToWebMessage.TermKey(key = key, ctrl = ctrl, alt = alt, shift = shift))
                },
            )
        }
    }
}

/** Native terminal extra keys bar: Esc / Tab / latching Ctrl / Ctrl+C / Arrow keys. */
@Composable
fun TerminalExtraKeysBar(
    onSendKey: (key: String, ctrl: Boolean, alt: Boolean, shift: Boolean) -> Unit,
) {
    val c = AA.colors
    var ctrlLatched by remember { mutableStateOf(false) }

    val keys = listOf(
        "Esc" to "escape",
        "Tab" to "tab",
        "Ctrl" to "__ctrl_latch__",
        "^C" to "__ctrl_c__",
        "↑" to "up",
        "↓" to "down",
        "←" to "left",
        "→" to "right",
        "Home" to "home",
        "End" to "end",
    )

    Row(
        Modifier
            .fillMaxWidth()
            .background(c.sheetBackgroundOpaque)
            .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        for ((label, code) in keys) {
            val isCtrlBtn = code == "__ctrl_latch__"
            val highlighted = isCtrlBtn && ctrlLatched
            Box(
                Modifier
                    .clip(RoundedCornerShape(10.dp))
                    .background(if (highlighted) c.primaryControlBackground else c.groupedFill)
                    .pressable(Press.Scale) {
                        when (code) {
                            "__ctrl_latch__" -> {
                                ctrlLatched = !ctrlLatched
                                onSendKey("ctrl", false, false, false)
                            }
                            "__ctrl_c__" -> {
                                ctrlLatched = false
                                onSendKey("c", true, false, false)
                            }
                            else -> {
                                onSendKey(code, ctrlLatched, false, false)
                                ctrlLatched = false
                            }
                        }
                    }
                    .padding(horizontal = 12.dp, vertical = 7.dp),
            ) {
                AAText(
                    label,
                    font = AAFonts.footnote,
                    color = if (highlighted) c.primaryControlForeground else c.label,
                )
            }
        }
    }
}
