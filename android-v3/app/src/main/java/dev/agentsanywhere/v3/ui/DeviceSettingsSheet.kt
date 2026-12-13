package dev.agentsanywhere.v3.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASheetNavStack
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AgentIcon
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetLargeTitleHeader
import dev.agentsanywhere.v3.design.SheetSubpageHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable

/**
 * 1:1 Android counterpart to iOS `DeviceSettingsSheet.swift` (`5f44a9843`):
 * - Root: clean native section list (`通用`, `远程与加密`, `外部控制`, `已隐藏`) with device header.
 * - `已隐藏`: 100% NATIVE Compose view reading directly from `AppState.hiddenItemsForDevice`
 *   (`SidebarTree.collectHiddenItemsForDevice`) so both standard & E2EE devices recover hidden
 *   projects and conversations cleanly (NEVER routed to Web embed where `sessions: []`!).
 * - `通用` / `远程与加密` / `外部控制`: on-demand headless WebView form destroyed immediately on dismiss.
 */
@Composable
fun DeviceSettingsSheet(
    state: AppState,
    request: DeviceSettingsRequest?,
) {
    AASheet(
        visible = request != null,
        onDismiss = {
            state.closeDeviceSettingsSheet()
            state.refreshNow()
        },
        allowsLarge = true,
        initialLarge = true,
    ) {
        val current = request ?: return@AASheet
        val c = AA.colors
        val device = state.devices.firstOrNull { it.id == current.deviceId }
        val deviceName = state.resolveDeviceName(current.deviceId)
        val isEncrypted = device?.modeHint == "encrypted"
        val isPaired = state.isDevicePaired(current.deviceId)
        val isNormalDowngraded = device != null && state.isDeviceNormalDowngraded(device)
        val deviceOnline = device?.presence == "online"
        val deviceAccessible = device != null && state.isDeviceAccessible(device)
        val pairedClientsRev = state.pairedClientsRevision(current.deviceId)

        val visibleSections = remember(isEncrypted) {
            if (isEncrypted) {
                listOf(DeviceSettingsSection.GENERAL, DeviceSettingsSection.ENCRYPTION, DeviceSettingsSection.HIDDEN)
            } else {
                listOf(
                    DeviceSettingsSection.GENERAL,
                    DeviceSettingsSection.ENCRYPTION,
                    DeviceSettingsSection.PERMISSIONS,
                    DeviceSettingsSection.HIDDEN,
                )
            }
        }

        var activeSection by remember(current.deviceId, current.initialSection) {
            mutableStateOf(current.initialSection?.takeIf { it in visibleSections })
        }

        LaunchedEffect(current.deviceId) {
            if (deviceAccessible) {
                state.refreshDeviceProjects(current.deviceId)
            }
        }

        BackHandler(enabled = activeSection != null) {
            activeSection = null
        }

        val hiddenItems = state.hiddenItemsForDevice(current.deviceId)
        val hiddenCount = hiddenItems.hiddenProjects.size + hiddenItems.hiddenSessions.size

        AASheetNavStack(
            currentPage = activeSection,
            depth = if (activeSection == null) 0 else 1,
            onClose = { state.closeDeviceSettingsSheet() },
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) { section ->
            if (section == null) {
                SheetLargeTitleHeader(title = "设备设置", showCloseButton = false)
            } else {
                SheetSubpageHeader(title = section.title, onBack = { activeSection = null })
            }
            when (section) {
                null -> {
                    Column(
                        Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 20.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        // Device name + semantic dot header
                        Row(
                            Modifier.padding(horizontal = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                Modifier
                                    .size(8.dp)
                                    .clip(CircleShape)
                                    .background(if (deviceOnline) semanticDeviceColor(current.deviceId, device.color) else c.tertiaryLabel),
                            )
                            AAText(deviceName, font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, maxLines = 1)
                            if (isNormalDowngraded) {
                                AASymbol("ShieldAlert", size = 14.dp, tint = c.orange)
                            } else if (isEncrypted) {
                                AASymbol(
                                    if (isPaired) "Lock" else "ShieldAlert",
                                    size = 13.dp,
                                    tint = if (isPaired) c.green else c.orange,
                                )
                            }
                        }

                        if (isNormalDowngraded) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                    .background(c.orange.copy(alpha = 0.12f))
                                    .padding(16.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Row(
                                    verticalAlignment = Alignment.Top,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    AASymbol("ShieldAlert", size = 17.dp, tint = c.orange, modifier = Modifier.padding(top = 2.dp))
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                        AAText("保护级别已切换为标准保护", font = AAFonts.subheadline, weight = 600, color = c.label)
                                        AAText(
                                            "此设备已关闭端到端加密，但本机仍要求加密连接。如确认是你本人的操作，可更新信任后重新连接。",
                                            font = AAFonts.footnote,
                                            color = c.secondaryLabel,
                                        )
                                    }
                                }
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(40.dp)
                                        .clip(RoundedCornerShape(50))
                                        .background(c.orange.copy(alpha = 0.18f))
                                        .pressable(Press.Dim) { state.requestNormalFallbackConfirm(current.deviceId) },
                                    horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    AASymbol("ShieldAlert", size = 15.dp, tint = c.orange)
                                    AAText("以标准保护重新连接", font = AAFonts.subheadline, weight = 600, color = c.orange)
                                }
                            }
                        }

                        // Grouped native section list matching iOS `DeviceSettingsSheet`
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                .background(c.sheetCard),
                        ) {
                            visibleSections.forEachIndexed { idx, sec ->
                                if (idx > 0) {
                                    AAHairline(indent = 56.dp)
                                }
                                val iconName = if (sec == DeviceSettingsSection.ENCRYPTION && isEncrypted) "Lock" else sec.symbol
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(54.dp)
                                        .pressable(Press.Dim) { activeSection = sec }
                                        .padding(horizontal = 18.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    AASymbol(iconName, size = 19.dp, tint = c.secondaryLabel)
                                    AAText(sec.title, font = AAFonts.body, color = c.label, modifier = Modifier.weight(1f))
                                    if (sec == DeviceSettingsSection.HIDDEN && hiddenCount > 0) {
                                        AAText("$hiddenCount", font = AAFonts.subheadline, color = c.secondaryLabel)
                                    }
                                    AASymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                                }
                            }
                        }

                        if (isPaired) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                    .background(c.sheetCard),
                            ) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(54.dp)
                                        .pressable(Press.Dim) { state.requestUnpairDeviceConfirm(current.deviceId) }
                                        .padding(horizontal = 18.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    AASymbol("Unlink", size = 18.dp, tint = c.red)
                                    AAText("取消本机配对", font = AAFonts.body, color = c.red, modifier = Modifier.weight(1f))
                                }
                            }
                        }
                    }
                }

                DeviceSettingsSection.HIDDEN -> {
                    // 100% Native Hidden Projects & Conversations Recovery View (`5f44a9843`)
                    Column(
                        Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 20.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        AAText(
                            "隐藏的项目和对话不会删除本地记录，可随时在这里恢复显示。隐藏项目时，已置顶的对话仍会保留显示。",
                            font = AAFonts.footnote,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(horizontal = 4.dp),
                        )

                        if (!deviceOnline) {
                            HiddenNoticeCard("WifiOff", "设备当前离线，上线后即可恢复隐藏的项目或对话。")
                        } else if (!deviceAccessible) {
                            HiddenNoticeCard("Lock", "设备尚未完成配对，配对后即可恢复隐藏的项目或对话。")
                        }

                        if (hiddenItems.hiddenProjects.isEmpty() && hiddenItems.hiddenSessions.isEmpty()) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                    .background(c.sheetCard)
                                    .padding(vertical = 32.dp, horizontal = 20.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                AASymbol("EyeOff", size = 24.dp, tint = c.tertiaryLabel)
                                AAText("还没有隐藏的项目或对话。", font = AAFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
                            }
                        } else {
                            if (hiddenItems.hiddenProjects.isNotEmpty()) {
                                AAText("已隐藏的项目 (${hiddenItems.hiddenProjects.size})", font = AAFonts.footnote, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard),
                                ) {
                                    hiddenItems.hiddenProjects.forEachIndexed { idx, entry ->
                                        if (idx > 0) {
                                            AAHairline(indent = 52.dp)
                                        }
                                        Row(
                                            Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 16.dp, vertical = 12.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            AASymbol("Folder", size = 18.dp, tint = c.secondaryLabel)
                                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                AAText(
                                                    SidebarTree.formatProjectDisplayName(entry.canonicalCwd, entry.record.name),
                                                    font = AAFonts.subheadline,
                                                    weight = 500,
                                                    color = c.label,
                                                    maxLines = 1,
                                                )
                                                val sub = buildString {
                                                    append(SidebarTree.tildePath(entry.canonicalCwd))
                                                    if (entry.hiddenSessionCount > 0) {
                                                        append(" · 含 ${entry.hiddenSessionCount} 条对话")
                                                    }
                                                }
                                                AAText(sub, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                            }
                                            RestorePillButton(enabled = deviceAccessible || state.debugDemoActive) {
                                                state.restoreProject(current.deviceId, entry.record.id)
                                            }
                                        }
                                    }
                                }
                            }

                            if (hiddenItems.hiddenSessions.isNotEmpty()) {
                                AAText("已隐藏的对话 (${hiddenItems.hiddenSessions.size})", font = AAFonts.footnote, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard),
                                ) {
                                    hiddenItems.hiddenSessions.forEachIndexed { idx, entry ->
                                        if (idx > 0) {
                                            AAHairline(indent = 52.dp)
                                        }
                                        Row(
                                            Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 16.dp, vertical = 12.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            AgentIcon(entry.session.agent, size = 18.dp, tint = c.secondaryLabel)
                                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                AAText(
                                                    entry.session.title.ifBlank { "未命名对话" },
                                                    font = AAFonts.subheadline,
                                                    weight = 500,
                                                    color = c.label,
                                                    maxLines = 1,
                                                )
                                                val parentNote = entry.parentProjectName?.let { "所属项目「$it」已隐藏 · 恢复时一并显示" }
                                                    ?: entry.projectCwd?.let { SidebarTree.tildePath(it) }
                                                if (!parentNote.isNullOrBlank()) {
                                                    AAText(parentNote, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                                }
                                            }
                                            RestorePillButton(enabled = deviceAccessible || state.debugDemoActive) {
                                                state.restoreSession(current.deviceId, entry.session.id)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Spacer(Modifier.height(16.dp))
                    }
                }

                else -> {
                    // On-demand headerless WebView for `general` / `encryption` / `permissions` (destroyed on sheet close)
                    val sheetBridge = remember(current.deviceId) { state.acquireSheetBridge() }
                    val dark = LocalDark.current
                    val config = LocalConfiguration.current
                    var lastAppliedPairedRev by remember(current.deviceId, section) { mutableStateOf(pairedClientsRev) }

                    LaunchedEffect(dark, config.fontScale, sheetBridge.isReady) {
                        sheetBridge.setTheme(
                            dark = dark,
                            topDp = 0f,
                            bottomDp = 0f,
                            fontScale = dev.agentsanywhere.v3.bridge.NativeWebViewBridge.bodyAnchoredWebFontScale(config.fontScale),
                            reduceMotion = false,
                            highContrast = false,
                        )
                        if (sheetBridge.isReady) {
                            sheetBridge.setSafeTop(0f)
                        }
                    }
                    // Reload Remote & Encryption sheet when `Device/watch` reports `paired_clients_updated` live.
                    LaunchedEffect(section, pairedClientsRev) {
                        if (section == DeviceSettingsSection.ENCRYPTION && pairedClientsRev > lastAppliedPairedRev) {
                            lastAppliedPairedRev = pairedClientsRev
                            sheetBridge.load()
                        }
                    }
                    LaunchedEffect(
                        current.deviceId,
                        section,
                        sheetBridge.isReady,
                        device?.name,
                        device?.color,
                        device?.presence,
                        device?.modeHint,
                        isPaired,
                    ) {
                        sheetBridge.navigate(
                            BridgeRoute(
                                kind = "device_settings",
                                deviceId = current.deviceId,
                                tab = section.wire,
                                encrypted = isEncrypted,
                                paired = if (isEncrypted) isPaired else null,
                                userId = state.auth.currentUser?.id,
                                devices = state.devicesJsonForBridge(),
                            ),
                        )
                    }

                    CompositionLocalProvider(LocalWebBackdrop provides null) {
                        WebViewHost(
                            bridge = sheetBridge,
                            owner = "device_settings:${current.deviceId}:${section.wire}",
                            modifier = Modifier.fillMaxSize(),
                            backdrop = null,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun HiddenNoticeCard(symbol: String, text: String) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clip(continuousRect(16.dp))
            .background(c.sheetCard)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        AASymbol(symbol, size = 15.dp, tint = c.secondaryLabel)
        AAText(text, font = AAFonts.footnote, color = c.secondaryLabel, modifier = Modifier.weight(1f))
    }
}

@Composable
private fun RestorePillButton(enabled: Boolean, onClick: () -> Unit) {
    val c = AA.colors
    Box(
        Modifier
            .clip(RoundedCornerShape(50))
            .background(c.groupedFill)
            .pressable(Press.Dim, enabled = enabled, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
    ) {
        AAText(
            "恢复显示",
            font = AAFonts.footnote,
            weight = 500,
            color = if (enabled) c.label else c.tertiaryLabel,
        )
    }
}
