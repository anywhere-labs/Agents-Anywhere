package dev.agentsanywhere.v3.ui

import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DeviceShareInviteView
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.push.NotificationDeviceColor
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASheetNavStack
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASwitch
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.AccountAvatar
import dev.agentsanywhere.v3.design.AgentIcon
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.LocalWebBackdrop
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetLargeTitleHeader
import dev.agentsanywhere.v3.design.SheetSubpageHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * 1:1 Android counterpart to iOS `DeviceSettingsSheet.swift` & Web `DeviceSettingsDialog`:
 * - Owner: `通用`, `远程与加密`, `外部控制` (normal only), `分享` (native), `已隐藏` (native).
 * - Collaborator (`ownership == "shared"`): `通用` (native read-only name + local 16-color override + Leave Share),
 *   `远程与加密` (native pair/unpair/fingerprint ONLY when encrypted/paired), `已隐藏` (native).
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
        val lanMeta = state.lanDeviceMeta(current.deviceId)
        val isLanDirect = lanMeta is LanDeviceMeta.Direct
        val isLanRelayed = lanMeta is LanDeviceMeta.Relayed
        val isLan = lanMeta != null
        val isShared = !isLan && state.isSharedDevice(device)
        val ownerName = device?.ownerDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: "共享设备"
        val isEncrypted = device?.modeHint == "encrypted"
        val isPaired = state.isDevicePaired(current.deviceId)
        val isNormalDowngraded = device != null && state.isDeviceNormalDowngraded(device)
        val deviceOnline = device?.presence == "online"
        val deviceAccessible = device != null && state.isDeviceAccessible(device)
        val pairedClientsRev = state.pairedClientsRevision(current.deviceId)
        val resolvedColor = state.resolveDeviceColor(current.deviceId)

        val visibleSections = remember(isLanDirect, isLanRelayed, isShared, isEncrypted, isPaired) {
            when {
                isLanDirect -> listOf(
                    DeviceSettingsSection.LAN_CONNECTION,
                    DeviceSettingsSection.GENERAL,
                    DeviceSettingsSection.HIDDEN,
                )
                isLanRelayed -> listOf(
                    DeviceSettingsSection.LAN_CONNECTION,
                    DeviceSettingsSection.HIDDEN,
                )
                isShared -> buildList {
                    add(DeviceSettingsSection.GENERAL)
                    if (isEncrypted || isPaired) add(DeviceSettingsSection.ENCRYPTION)
                    add(DeviceSettingsSection.HIDDEN)
                }
                else -> buildList {
                    add(DeviceSettingsSection.GENERAL)
                    add(DeviceSettingsSection.ENCRYPTION)
                    if (!isEncrypted) add(DeviceSettingsSection.PERMISSIONS)
                    add(DeviceSettingsSection.SHARING)
                    add(DeviceSettingsSection.HIDDEN)
                }
            }
        }

        var activeSection by remember(current.deviceId, current.initialSection, visibleSections) {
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
                val sectionTitle = if (section == DeviceSettingsSection.LAN_CONNECTION && isLanRelayed) {
                    "跳板连接"
                } else {
                    section.title
                }
                SheetSubpageHeader(title = sectionTitle, onBack = { activeSection = null })
            }
            when {
                section == null -> {
                    Column(
                        Modifier
                            .fillMaxSize()
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = 20.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        // Device name + semantic badge header
                        Row(
                            Modifier.padding(horizontal = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (device != null) {
                                DeviceStatusDotWithLock(
                                    device = device,
                                    isPaired = isPaired,
                                    isDowngraded = state.isDeviceDowngraded(device),
                                    compactLeading = true,
                                    resolvedColor = resolvedColor,
                                    isLanDevice = isLan,
                                )
                            } else {
                                Box(
                                    Modifier
                                        .size(8.dp)
                                        .clip(CircleShape)
                                        .background(if (deviceOnline) semanticDeviceColor(current.deviceId, resolvedColor) else c.tertiaryLabel),
                                )
                            }
                            AAText(deviceName, font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, maxLines = 1)
                            if (lanMeta is LanDeviceMeta.Relayed) {
                                Box(
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(c.groupedFill)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    AAText("经由 ${lanMeta.entry.relayHostName} 跳转", font = AAFonts.caption2, weight = 500, color = c.secondaryLabel, maxLines = 1)
                                }
                            } else if (lanMeta is LanDeviceMeta.Direct) {
                                Box(
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(c.groupedFill)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    AAText("内网直连 · 端到端加密", font = AAFonts.caption2, weight = 500, color = c.secondaryLabel, maxLines = 1)
                                }
                            } else if (isShared) {
                                Box(
                                    Modifier
                                        .clip(RoundedCornerShape(50))
                                        .background(c.groupedFill)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    AAText("由 $ownerName 共享", font = AAFonts.caption2, weight = 500, color = c.secondaryLabel, maxLines = 1)
                                }
                            } else if (isNormalDowngraded) {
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
                            DowngradeRecoveryBannerCard(onReconnect = { state.requestNormalFallbackConfirm(current.deviceId) })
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
                                val rowTitle = if (sec == DeviceSettingsSection.LAN_CONNECTION && isLanRelayed) "跳板连接" else sec.title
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
                                    AAText(rowTitle, font = AAFonts.body, color = c.label, modifier = Modifier.weight(1f))
                                    if (sec == DeviceSettingsSection.HIDDEN && hiddenCount > 0) {
                                        AAText("$hiddenCount", font = AAFonts.subheadline, color = c.secondaryLabel)
                                    }
                                    AASymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                                }
                            }
                        }

                        if (!isLan && isPaired) {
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

                section == DeviceSettingsSection.LAN_CONNECTION && lanMeta is LanDeviceMeta.Direct -> {
                    LanDirectConnectionSection(
                        state = state,
                        meta = lanMeta,
                        deviceName = deviceName,
                    )
                }

                section == DeviceSettingsSection.LAN_CONNECTION && lanMeta is LanDeviceMeta.Relayed -> {
                    LanRelayedConnectionSection(
                        state = state,
                        meta = lanMeta,
                        deviceName = deviceName,
                    )
                }

                isLanDirect && section == DeviceSettingsSection.GENERAL -> {
                    LanDirectGeneralSection(
                        state = state,
                        deviceId = current.deviceId,
                        device = device,
                        deviceName = deviceName,
                        resolvedColor = resolvedColor,
                    )
                }

                section == DeviceSettingsSection.HIDDEN -> {
                    HiddenDeviceItemsSection(
                        state = state,
                        deviceId = current.deviceId,
                        deviceOnline = deviceOnline,
                        deviceAccessible = deviceAccessible,
                        hiddenItems = hiddenItems,
                    )
                }

                section == DeviceSettingsSection.SHARING && !isShared -> {
                    OwnerSharingSection(
                        state = state,
                        deviceId = current.deviceId,
                        isEncrypted = isEncrypted,
                    )
                }

                isShared && section == DeviceSettingsSection.GENERAL -> {
                    CollaboratorGeneralSection(
                        state = state,
                        deviceId = current.deviceId,
                        device = device,
                        deviceName = deviceName,
                        ownerName = ownerName,
                        resolvedColor = resolvedColor,
                    )
                }

                isShared && section == DeviceSettingsSection.ENCRYPTION -> {
                    CollaboratorEncryptionSection(
                        state = state,
                        deviceId = current.deviceId,
                        deviceName = deviceName,
                        deviceOnline = deviceOnline,
                        isEncrypted = isEncrypted,
                        isPaired = isPaired,
                        isNormalDowngraded = isNormalDowngraded,
                    )
                }

                else -> {
                    // Owner on-demand headerless WebView for `general` / `encryption` / `permissions` (destroyed on sheet close)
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
private fun DowngradeRecoveryBannerCard(onReconnect: () -> Unit) {
    val c = AA.colors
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
                .pressable(Press.Dim, onClick = onReconnect),
            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AASymbol("ShieldAlert", size = 15.dp, tint = c.orange)
            AAText("以标准保护重新连接", font = AAFonts.subheadline, weight = 600, color = c.orange)
        }
    }
}

// ── Collaborator Native General Section (Read-Only Name + Local 16-Color Picker + Leave Share) ──

@Composable
private fun CollaboratorGeneralSection(
    state: AppState,
    deviceId: String,
    device: ListDevicesResponseDeviceRecord?,
    deviceName: String,
    ownerName: String,
    resolvedColor: String?,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val scope = rememberCoroutineScope()
    val localOverride = state.sharedDeviceColors[deviceId]
    val effectiveSwatch = NotificationDeviceColor.resolve(deviceId, resolvedColor)
    var leaveConfirmOpen by remember { mutableStateOf(false) }
    var leaving by remember { mutableStateOf(false) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        // Read-only shared device metadata
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard),
        ) {
            DeviceInfoKeyValueRow("设备名称", deviceName)
            AAHairline(indent = 18.dp)
            DeviceInfoKeyValueRow("共享来源", "由 $ownerName 共享")
            AAHairline(indent = 18.dp)
            DeviceInfoKeyValueRow("在线状态", if (device?.presence == "online") "在线" else "离线")
            AAHairline(indent = 18.dp)
            DeviceInfoKeyValueRow("保护模式", if (device?.modeHint == "encrypted") "端到端加密" else "标准保护")
            device?.platform?.takeIf { it.isNotBlank() }?.let { plat ->
                AAHairline(indent = 18.dp)
                DeviceInfoKeyValueRow("系统平台", formatDevicePlatform(plat))
            }
        }

        // Local 16-color swatch picker (2 rows x 8 cols; saved strictly on this device)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AAText("本机设备标识色", font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.weight(1f))
                if (localOverride != null) {
                    AAText(
                        "恢复默认",
                        font = AAFonts.footnote,
                        weight = 500,
                        color = c.label,
                        modifier = Modifier.pressable(Press.Dim) { state.setLocalSharedDeviceColor(deviceId, null) },
                    )
                }
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val rows = NotificationDeviceColor.paletteOrder.chunked(8)
                for (rowColors in rows) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (swatch in rowColors) {
                            val selected = effectiveSwatch == swatch
                            val fill = Color(swatch.uiArgb(dark))
                            Box(
                                Modifier
                                    .size(32.dp)
                                    .clip(CircleShape)
                                    .then(
                                        if (selected) Modifier.border(2.dp, c.label, CircleShape).padding(3.dp)
                                        else Modifier.padding(3.dp),
                                    )
                                    .clip(CircleShape)
                                    .background(fill)
                                    .pressable(Press.Dim, label = swatch.wire) {
                                        state.setLocalSharedDeviceColor(deviceId, swatch.wire)
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (selected) {
                                    AASymbol("Check", size = 12.dp, tint = Color.White)
                                }
                            }
                        }
                    }
                }
                AAText(
                    "仅在本机生效，不会修改设备所有者的标识色设置。",
                    font = AAFonts.caption,
                    color = c.secondaryLabel,
                )
            }
        }

        // Leave Share destructive card
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            AAText("退出共享", font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                AAText(
                    "退出后将从设备列表中移除这台电脑，本端保存的加密配对记录也会一并清除；如需再次访问需要对方重新邀请。",
                    font = AAFonts.footnote,
                    color = c.secondaryLabel,
                )
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(c.red.copy(alpha = 0.12f))
                        .pressable(Press.Dim, enabled = !leaving) { leaveConfirmOpen = true },
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (leaving) {
                        AASpinner(15.dp, color = c.red)
                    } else {
                        AASymbol("LogOut", size = 16.dp, tint = c.red)
                    }
                    AAText("退出共享", font = AAFonts.subheadline, weight = 600, color = c.red)
                }
            }
        }

        Spacer(Modifier.height(16.dp))
    }

    if (leaveConfirmOpen) {
        NativeConfirmDialog(
            title = "退出「$deviceName」的共享？",
            message = "退出后你将无法再访问这台电脑，本端保存的加密配对记录也会一并清除。",
            confirmLabel = "退出共享",
            cancelLabel = "取消",
            destructive = true,
            busy = leaving,
            onDismiss = { if (!leaving) leaveConfirmOpen = false },
            onConfirm = {
                if (leaving) return@NativeConfirmDialog
                leaving = true
                scope.launch {
                    try {
                        state.leaveSharedDevice(deviceId)
                        leaveConfirmOpen = false
                    } catch (err: Throwable) {
                        state.showToast(err.message ?: "退出共享失败", "danger")
                    } finally {
                        leaving = false
                    }
                }
            },
        )
    }
}

// ── Collaborator Native Encryption Section (Pair / Fingerprint / Unpair — Zero Owner Leakage) ──

@Composable
private fun CollaboratorEncryptionSection(
    state: AppState,
    deviceId: String,
    deviceName: String,
    deviceOnline: Boolean,
    isEncrypted: Boolean,
    isPaired: Boolean,
    isNormalDowngraded: Boolean,
) {
    val c = AA.colors
    val trust = remember(state.trustStoreRevision, deviceId) { state.trustStore.record(deviceId) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (isNormalDowngraded) {
            DowngradeRecoveryBannerCard(onReconnect = { state.requestNormalFallbackConfirm(deviceId) })
        }

        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard)
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                AASymbol(
                    when {
                        isNormalDowngraded -> "ShieldAlert"
                        isPaired -> "Lock"
                        else -> "ShieldCheck"
                    },
                    size = 18.dp,
                    tint = when {
                        isNormalDowngraded -> c.orange
                        isPaired -> c.green
                        else -> c.label
                    },
                )
                AAText(
                    when {
                        isNormalDowngraded -> "已切回标准保护（本机拦截中）"
                        isPaired -> "已完成端到端加密配对"
                        else -> "尚未与这台加密设备配对"
                    },
                    font = AAFonts.headline,
                    color = c.label,
                )
            }
            AAText(
                if (isPaired) {
                    "本机已钉扎该设备的端到端公钥。退出共享或对方撤销你的访问权限时，本机信任记录会自动清除。"
                } else {
                    "这台共享设备已开启端到端加密。点击下方按钮发起配对后，请设备所有者在电脑上核对 8 位安全码并批准。"
                },
                font = AAFonts.footnote,
                color = c.secondaryLabel,
            )
            if (trust != null) {
                val fp = remember(trust.devicePub) {
                    runCatching { SasCrypto.formatKeyFingerprint(trust.devicePub) }.getOrDefault(trust.devicePub)
                }
                AAText("设备公钥指纹：$fp", font = AAFonts.caption, color = c.secondaryLabel, mono = true)
            }
            if (!isPaired && isEncrypted && deviceOnline) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(c.primaryControlBackground)
                        .pressable(Press.Dim) {
                            state.closeDeviceSettingsSheet()
                            state.sasPairingSheet = SasPairingUiState.Ready(deviceId, deviceName)
                        },
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    AASymbol("ShieldCheck", size = 16.dp, tint = c.primaryControlForeground)
                    AAText("核对 8 位安全码并连接", font = AAFonts.subheadline, weight = 600, color = c.primaryControlForeground)
                }
            }
            if (isPaired) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(c.red.copy(alpha = 0.12f))
                        .pressable(Press.Dim) { state.requestUnpairDeviceConfirm(deviceId) },
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    AASymbol("Unlink", size = 16.dp, tint = c.red)
                    AAText("解除本机信任并取消配对", font = AAFonts.subheadline, weight = 600, color = c.red)
                }
            }
        }
    }
}

// ── Owner Native Sharing Section (`device-share-panel.tsx` PR #1068 1:1 parity) ──

@Composable
private fun OwnerSharingSection(
    state: AppState,
    deviceId: String,
    isEncrypted: Boolean,
) {
    val c = AA.colors
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    var shares by remember(deviceId) { mutableStateOf<List<DeviceShareMemberView>>(emptyList()) }
    var invites by remember(deviceId) { mutableStateOf<List<DeviceShareInviteView>>(emptyList()) }
    var loading by remember(deviceId) { mutableStateOf(true) }
    var loaded by remember(deviceId) { mutableStateOf(false) }
    var errorMsg by remember(deviceId) { mutableStateOf<String?>(null) }
    var userEnabled by remember(deviceId) { mutableStateOf(false) }

    // Secondary "Create Share Link" modal state (expiry-only, reusable max_uses = 20)
    var createModalOpen by remember(deviceId) { mutableStateOf(false) }
    var expiryHours by remember(deviceId) { mutableIntStateOf(168) } // 7 days default
    var creating by remember(deviceId) { mutableStateOf(false) }
    var createdShareUrl by remember(deviceId) { mutableStateOf<String?>(null) }

    // Disable-all confirmation state
    var disableConfirmOpen by remember(deviceId) { mutableStateOf(false) }
    var disabling by remember(deviceId) { mutableStateOf(false) }

    // Per-item removal / revocation state
    var removingMember by remember(deviceId) { mutableStateOf<DeviceShareMemberView?>(null) }
    var removingBusy by remember(deviceId) { mutableStateOf(false) }
    var revokingInviteId by remember(deviceId) { mutableStateOf<String?>(null) }

    fun formatShareError(err: Throwable, fallback: String): String =
        if (err is ControlHttpException && err.isNotFound) {
            "当前服务端暂未启用设备共享接口，请确认服务端已升级至支持设备共享的版本。"
        } else {
            err.message?.takeIf { it.isNotBlank() } ?: fallback
        }

    fun reload(silent: Boolean = false) {
        scope.launch {
            if (!silent) {
                loading = true
                errorMsg = null
            }
            try {
                val res = state.listDeviceShares(deviceId)
                shares = res.shares
                invites = res.invites
                loaded = true
            } catch (err: Throwable) {
                if (!silent) {
                    errorMsg = formatShareError(err, "无法加载共享成员列表。")
                }
            } finally {
                if (!silent) {
                    loading = false
                }
            }
        }
    }

    LaunchedEffect(deviceId) {
        userEnabled = false
        loaded = false
        createModalOpen = false
        createdShareUrl = null
        reload(silent = false)
    }

    // Silent 10s polling for live collaborator connection status while Share page is open.
    LaunchedEffect(deviceId, loaded) {
        if (!loaded) return@LaunchedEffect
        while (true) {
            kotlinx.coroutines.delay(10_000L)
            if (!disabling && !removingBusy && !creating && revokingInviteId == null) {
                reload(silent = true)
            }
        }
    }

    val hasActive = shares.isNotEmpty() || invites.isNotEmpty()
    val sharingOn = DeviceSync.isDeviceSharingMasterEnabled(
        sharesCount = shares.size,
        invitesCount = invites.size,
        userEnabled = userEnabled,
    )

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        AAText(
            "开启后可生成邀请链接，让他人协作使用这台电脑上的对话、文件与终端。协作者无法修改设备设置、查看日志或管理 Agent。",
            font = AAFonts.footnote,
            color = c.secondaryLabel,
            modifier = Modifier.padding(horizontal = 4.dp),
        )

        if (isEncrypted) {
            HiddenNoticeCard(
                symbol = "Lock",
                text = "这台电脑已开启端到端加密：对方接受邀请后，还需要在本机核对 8 位安全码并由你批准才能接入。",
            )
        }

        // 1. Master toggle card (+ "生成分享链接" entry once turned ON)
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard),
        ) {
            if (errorMsg != null && !loaded) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    AAText(errorMsg!!, font = AAFonts.subheadline, color = c.red, align = TextAlign.Center)
                    Box(
                        Modifier
                            .clip(RoundedCornerShape(50))
                            .background(c.groupedFill)
                            .pressable(Press.Dim) { reload() }
                            .padding(horizontal = 14.dp, vertical = 7.dp),
                    ) {
                        AAText("重试", font = AAFonts.footnote, weight = 500, color = c.label)
                    }
                }
            } else {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        AAText("允许分享这台电脑", font = AAFonts.body, weight = 500, color = c.label)
                        if (sharingOn) {
                            AAText(
                                "关闭后将断开并移除全部协作者与有效邀请链接。",
                                font = AAFonts.caption,
                                color = c.secondaryLabel,
                            )
                        }
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (loading && !loaded) {
                            AASpinner(14.dp, color = c.secondaryLabel)
                        }
                        AASwitch(
                            checked = sharingOn,
                            enabled = loaded || !loading,
                            onChange = { checked ->
                                if (checked) {
                                    userEnabled = true
                                } else if (!hasActive) {
                                    userEnabled = false
                                } else {
                                    disableConfirmOpen = true
                                }
                            },
                        )
                    }
                }

                if (sharingOn) {
                    AAHairline(indent = 16.dp)
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            AAText(
                                "生成分享链接",
                                font = AAFonts.body,
                                weight = 500,
                                color = c.label,
                                modifier = Modifier.weight(1f),
                            )
                            Row(
                                Modifier
                                    .height(34.dp)
                                    .clip(RoundedCornerShape(50))
                                    .background(c.primaryControlBackground)
                                    .pressable(Press.Dim) {
                                        expiryHours = 168
                                        createdShareUrl = null
                                        createModalOpen = true
                                    }
                                    .padding(horizontal = 14.dp),
                                horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                AASymbol("Link", size = 14.dp, tint = c.primaryControlForeground)
                                AAText(
                                    "生成分享链接",
                                    font = AAFonts.footnote,
                                    weight = 600,
                                    color = c.primaryControlForeground,
                                )
                            }
                        }
                        AAText(
                            "链接仅控制何时失效，有效期内可多次接受；成员加入后不会随链接过期而自动失效。",
                            font = AAFonts.caption,
                            color = c.secondaryLabel,
                        )
                    }
                }
            }
        }

        // 2 & 3. Collaborators and Active Share Links (shown only while sharing is ON)
        if (sharingOn) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                AAText(
                    if (shares.isNotEmpty()) "协作者 (${shares.size})" else "协作者",
                    font = AAFonts.subheadline,
                    weight = 500,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard),
                ) {
                    if (loading && shares.isEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().padding(16.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            AASpinner(14.dp, color = c.secondaryLabel)
                            AAText("正在加载…", font = AAFonts.subheadline, color = c.secondaryLabel)
                        }
                    } else if (shares.isEmpty()) {
                        AAText(
                            "还没有已加入的协作者。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(16.dp),
                        )
                    } else {
                        shares.forEachIndexed { idx, member ->
                            if (idx > 0) AAHairline(indent = 62.dp)
                            val display = member.guestDisplayName.ifBlank { member.guestEmail ?: member.guestUserId }
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                AccountAvatar(
                                    name = display,
                                    size = 34.dp,
                                    avatarUrl = state.resolveAvatarUrl(member.guestAvatar),
                                    backgroundColor = c.groupedFill,
                                    textColor = c.label,
                                )
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        AAText(display, font = AAFonts.subheadline, weight = 500, color = c.label, maxLines = 1)
                                        Box(
                                            Modifier
                                                .clip(RoundedCornerShape(50))
                                                .background(c.groupedFill)
                                                .padding(horizontal = 6.dp, vertical = 1.dp),
                                        ) {
                                            AAText("协作者", font = AAFonts.caption2, color = c.secondaryLabel)
                                        }
                                        member.connected?.let { isConnected ->
                                            val connCount = member.activeConnections ?: 0
                                            val statusText = when {
                                                !isConnected -> "未连接"
                                                connCount > 1 -> "已连接 · $connCount"
                                                else -> "已连接"
                                            }
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                            ) {
                                                Box(
                                                    Modifier
                                                        .size(6.dp)
                                                        .clip(CircleShape)
                                                        .background(
                                                            if (isConnected) c.green else c.tertiaryLabel,
                                                        ),
                                                )
                                                AAText(
                                                    statusText,
                                                    font = AAFonts.caption2,
                                                    weight = if (isConnected) 500 else 400,
                                                    color = if (isConnected) c.label else c.secondaryLabel,
                                                    maxLines = 1,
                                                )
                                            }
                                        }
                                    }
                                    val subParts = listOfNotNull(
                                        member.guestEmail?.takeIf { it.isNotBlank() && it != display },
                                        formatShortDate(member.createdAt)?.let { "加入于 $it" },
                                    )
                                    if (subParts.isNotEmpty()) {
                                        AAText(subParts.joinToString(" · "), font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                    }
                                }
                                AAText(
                                    "移除",
                                    font = AAFonts.subheadline,
                                    color = c.red,
                                    modifier = Modifier.pressable(Press.Dim) { removingMember = member },
                                )
                            }
                        }
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                AAText(
                    if (invites.isNotEmpty()) "有效的分享链接 (${invites.size})" else "有效的分享链接",
                    font = AAFonts.subheadline,
                    weight = 500,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard),
                ) {
                    if (loading && invites.isEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().padding(16.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            AASpinner(14.dp, color = c.secondaryLabel)
                            AAText("正在加载…", font = AAFonts.subheadline, color = c.secondaryLabel)
                        }
                    } else if (invites.isEmpty()) {
                        AAText(
                            "没有有效的分享链接。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(16.dp),
                        )
                    } else {
                        invites.forEachIndexed { idx, inv ->
                            if (idx > 0) AAHairline(indent = 16.dp)
                            val headline = DeviceSync.formatShareInviteHeadline(
                                formattedExpiry = formatShortDateTime(inv.expiresAt) ?: inv.expiresAt,
                                legacyInviteeEmail = inv.inviteeEmail,
                            )
                            val subtitle = DeviceSync.formatShareInviteSubtitle(inv.useCount)
                            val revoking = revokingInviteId == inv.inviteId
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                AASymbol("Link", size = 16.dp, tint = c.secondaryLabel)
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    AAText(headline, font = AAFonts.subheadline, weight = 500, color = c.label, maxLines = 1)
                                    AAText(subtitle, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                }
                                if (revoking) {
                                    AASpinner(14.dp, color = c.red)
                                } else {
                                    AAText(
                                        "撤销",
                                        font = AAFonts.subheadline,
                                        color = c.red,
                                        modifier = Modifier.pressable(Press.Dim) {
                                            if (revokingInviteId != null) return@pressable
                                            revokingInviteId = inv.inviteId
                                            scope.launch {
                                                try {
                                                    state.revokeDeviceShareInvite(deviceId, inv.inviteId)
                                                    invites = invites.filterNot { it.inviteId == inv.inviteId }
                                                    state.showToast("已撤销分享链接。", "success")
                                                } catch (err: Throwable) {
                                                    state.showToast(formatShareError(err, "撤销失败"), "danger")
                                                } finally {
                                                    revokingInviteId = null
                                                }
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }

        Spacer(Modifier.height(16.dp))
    }

    // Secondary Modal: Create Share Link (expiry-only; reusable max_uses = 20)
    if (createModalOpen) {
        CreateShareLinkModal(
            expiryHours = expiryHours,
            creating = creating,
            createdShareUrl = createdShareUrl,
            onExpiryChange = { expiryHours = it },
            onCreate = {
                if (creating) return@CreateShareLinkModal
                creating = true
                scope.launch {
                    try {
                        val resp = state.createDeviceShareInvite(
                            deviceId = deviceId,
                            expiresInHours = expiryHours,
                            maxUses = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
                        )
                        createdShareUrl = resp.shareUrl
                        invites = listOf(resp.invite) + invites.filterNot { it.inviteId == resp.invite.inviteId }
                        state.showToast("已生成分享链接。", "success")
                    } catch (err: Throwable) {
                        state.showToast(formatShareError(err, "生成分享链接失败"), "danger")
                    } finally {
                        creating = false
                    }
                }
            },
            onCopy = { url ->
                state.copyToClipboard(url)
                state.showToast("已复制邀请链接", "success")
            },
            onSystemShare = { url ->
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_TEXT, url)
                }
                runCatching { ctx.startActivity(Intent.createChooser(intent, "分享设备邀请链接")) }
            },
            onCreateAnother = { createdShareUrl = null },
            onDismiss = { if (!creating) createModalOpen = false },
        )
    }

    // Disable-all confirmation dialog when turning OFF master switch with active collaborators/links
    if (disableConfirmOpen) {
        NativeConfirmDialog(
            title = "关闭这台电脑的共享？",
            message = "关闭后将立即断开并移除所有已加入的协作者，并撤销全部有效邀请链接。再次开启时需重新生成链接邀请。",
            confirmLabel = "关闭共享",
            cancelLabel = "取消",
            destructive = true,
            busy = disabling,
            onDismiss = { if (!disabling) disableConfirmOpen = false },
            onConfirm = {
                if (disabling) return@NativeConfirmDialog
                disabling = true
                scope.launch {
                    try {
                        val res = state.disableAllDeviceSharing(deviceId, shares, invites)
                        if (!res.allSucceeded) {
                            reload()
                            val msg = res.firstFailure?.let { formatShareError(it, "关闭共享失败") } ?: "关闭共享失败"
                            state.showToast(msg, "danger")
                            return@launch
                        }
                        shares = emptyList()
                        invites = emptyList()
                        userEnabled = false
                        disableConfirmOpen = false
                        val note = if (isEncrypted && res.anyDeviceNotifyDeferred) {
                            "已关闭共享。若设备当前离线，已配对的协作者将在设备下次上线时彻底清理。"
                        } else {
                            "已关闭共享，并清空全部协作者与邀请链接。"
                        }
                        state.showToast(note, "success")
                    } catch (err: Throwable) {
                        reload()
                        state.showToast(formatShareError(err, "关闭共享失败"), "danger")
                    } finally {
                        disabling = false
                    }
                }
            },
        )
    }

    removingMember?.let { member ->
        val display = member.guestDisplayName.ifBlank { member.guestEmail ?: member.guestUserId }
        NativeConfirmDialog(
            title = "移除协作者「$display」？",
            message = "移除后，对方将立即断开连接并无法再访问这台电脑上的对话、文件和终端。",
            confirmLabel = "移除协作者",
            cancelLabel = "取消",
            destructive = true,
            busy = removingBusy,
            onDismiss = { if (!removingBusy) removingMember = null },
            onConfirm = {
                if (removingBusy) return@NativeConfirmDialog
                removingBusy = true
                scope.launch {
                    try {
                        val resp = state.revokeDeviceShare(deviceId, member.shareId)
                        shares = shares.filterNot { it.shareId == member.shareId }
                        removingMember = null
                        val note = if (isEncrypted && !resp.deviceNotified) {
                            "已移除「$display」。若设备当前离线，将在设备下次上线时彻底清理对方加密配对。"
                        } else {
                            "已移除协作者「$display」。"
                        }
                        state.showToast(note, "success")
                    } catch (err: Throwable) {
                        state.showToast(formatShareError(err, "移除协作者失败"), "danger")
                    } finally {
                        removingBusy = false
                    }
                }
            },
        )
    }
}

@Composable
private fun CreateShareLinkModal(
    expiryHours: Int,
    creating: Boolean,
    createdShareUrl: String?,
    onExpiryChange: (Int) -> Unit,
    onCreate: () -> Unit,
    onCopy: (String) -> Unit,
    onSystemShare: (String) -> Unit,
    onCreateAnother: () -> Unit,
    onDismiss: () -> Unit,
) {
    val c = AA.colors
    androidx.compose.ui.window.Dialog(onDismissRequest = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(24.dp))
                .background(c.sheetBackgroundOpaque)
                .padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                AAText("生成分享链接", font = AAFonts.headline, color = c.label)
                AAText(
                    "链接仅控制何时失效，有效期内可多次接受；成员加入后不会随链接过期而自动失效。",
                    font = AAFonts.footnote,
                    color = c.secondaryLabel,
                )
            }

            if (createdShareUrl != null) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(16.dp))
                        .background(c.green.copy(alpha = 0.10f))
                        .border(1.dp, c.green.copy(alpha = 0.28f), continuousRect(16.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    AAText("邀请链接（请仅发给可信任的人）", font = AAFonts.caption, weight = 600, color = c.green)
                    AAText(createdShareUrl, font = AAFonts.caption, color = c.label, mono = true, maxLines = 4)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(
                            Modifier
                                .weight(1f)
                                .height(36.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.background)
                                .pressable(Press.Dim) { onCopy(createdShareUrl) },
                            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            AASymbol("Copy", size = 14.dp, tint = c.label)
                            AAText("复制链接", font = AAFonts.footnote, weight = 600, color = c.label)
                        }
                        Row(
                            Modifier
                                .weight(1f)
                                .height(36.dp)
                                .clip(RoundedCornerShape(50))
                                .background(c.background)
                                .pressable(Press.Dim) { onSystemShare(createdShareUrl) },
                            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            AASymbol("Share2", size = 14.dp, tint = c.label)
                            AAText("分享", font = AAFonts.footnote, weight = 600, color = c.label)
                        }
                    }
                }

                AAText(
                    "请仅将链接发给可信任的人。随时可在此撤销链接或移除协作者。",
                    font = AAFonts.caption,
                    color = c.secondaryLabel,
                )

                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                            .clip(RoundedCornerShape(50))
                            .background(c.primaryControlBackground)
                            .pressable(Press.Dim, onClick = onDismiss),
                        contentAlignment = Alignment.Center,
                    ) {
                        AAText("完成", font = AAFonts.subheadline, weight = 600, color = c.primaryControlForeground)
                    }
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                            .clip(RoundedCornerShape(50))
                            .background(c.groupedFill)
                            .pressable(Press.Dim, onClick = onCreateAnother),
                        contentAlignment = Alignment.Center,
                    ) {
                        AAText("再生成一个", font = AAFonts.subheadline, weight = 500, color = c.label)
                    }
                }
            } else {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(16.dp))
                        .background(c.sheetCard)
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    AAText("链接有效期", font = AAFonts.caption, weight = 500, color = c.secondaryLabel)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(1 to "1 小时", 24 to "24 小时", 168 to "7 天", 720 to "30 天").forEach { (hrs, label) ->
                            OptionChipPill(
                                label = label,
                                selected = expiryHours == hrs,
                                modifier = Modifier.weight(1f),
                                onClick = { if (!creating) onExpiryChange(hrs) },
                            )
                        }
                    }
                }

                AAText(
                    "请仅将链接发给可信任的人。随时可在此撤销链接或移除协作者。",
                    font = AAFonts.caption,
                    color = c.secondaryLabel,
                )

                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                            .clip(RoundedCornerShape(50))
                            .background(c.primaryControlBackground)
                            .pressable(Press.Dim, enabled = !creating, onClick = onCreate),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (creating) {
                            AASpinner(15.dp, color = c.primaryControlForeground)
                            AAText("正在生成…", font = AAFonts.subheadline, weight = 600, color = c.primaryControlForeground)
                        } else {
                            AASymbol("Link", size = 15.dp, tint = c.primaryControlForeground)
                            AAText("生成链接", font = AAFonts.subheadline, weight = 600, color = c.primaryControlForeground)
                        }
                    }
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                            .clip(RoundedCornerShape(50))
                            .background(c.groupedFill)
                            .pressable(Press.Dim, enabled = !creating, onClick = onDismiss),
                        contentAlignment = Alignment.Center,
                    ) {
                        AAText("取消", font = AAFonts.subheadline, weight = 500, color = c.label)
                    }
                }
            }
        }
    }
}

@Composable
private fun HiddenDeviceItemsSection(
    state: AppState,
    deviceId: String,
    deviceOnline: Boolean,
    deviceAccessible: Boolean,
    hiddenItems: dev.agentsanywhere.v3.core.merge.HiddenDeviceItems,
) {
    val c = AA.colors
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
                                state.restoreProject(deviceId, entry.record.id)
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
                                state.restoreSession(deviceId, entry.session.id)
                            }
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun DeviceInfoKeyValueRow(label: String, value: String) {
    val c = AA.colors
    Row(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        AAText(label, font = AAFonts.body, color = c.label)
        Spacer(Modifier.weight(1f))
        AAText(value, font = AAFonts.subheadline, color = c.secondaryLabel, maxLines = 1)
    }
}

@Composable
private fun OptionChipPill(
    label: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = AA.colors
    Box(
        modifier
            .height(34.dp)
            .clip(RoundedCornerShape(50))
            .background(if (selected) c.primaryControlBackground else c.background)
            .border(1.dp, if (selected) Color.Transparent else c.separator, RoundedCornerShape(50))
            .pressable(Press.Dim, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        AAText(
            label,
            font = AAFonts.caption,
            weight = if (selected) 600 else 400,
            color = if (selected) c.primaryControlForeground else c.label,
            maxLines = 1,
        )
    }
}

@Composable
private fun NativeConfirmDialog(
    title: String,
    message: String,
    confirmLabel: String,
    cancelLabel: String,
    destructive: Boolean,
    busy: Boolean,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val c = AA.colors
    androidx.compose.ui.window.Dialog(onDismissRequest = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(24.dp))
                .background(c.sheetBackgroundOpaque)
                .padding(22.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            AAText(title, font = AAFonts.headline, color = c.label)
            AAText(message, font = AAFonts.subheadline, color = c.secondaryLabel)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(if (destructive) c.red else c.primaryControlBackground)
                        .pressable(Press.Dim, enabled = !busy, onClick = onConfirm),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (busy) AASpinner(15.dp, color = Color.White)
                    AAText(
                        confirmLabel,
                        font = AAFonts.subheadline,
                        weight = 600,
                        color = if (destructive) Color.White else c.primaryControlForeground,
                    )
                }
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(c.groupedFill)
                        .pressable(Press.Dim, enabled = !busy, onClick = onDismiss),
                    contentAlignment = Alignment.Center,
                ) {
                    AAText(cancelLabel, font = AAFonts.subheadline, weight = 500, color = c.label)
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

private fun formatDevicePlatform(raw: String): String = when (raw.lowercase()) {
    "macos", "darwin" -> "macOS"
    "windows", "win32" -> "Windows"
    "linux" -> "Linux"
    else -> raw
}

private fun formatShortDate(iso: String): String? = runCatching {
    Instant.parse(iso).atZone(ZoneId.systemDefault())
        .format(DateTimeFormatter.ofPattern("yyyy/MM/dd", Locale.getDefault()))
}.getOrNull()

private fun formatShortDateTime(iso: String): String? = runCatching {
    Instant.parse(iso).atZone(ZoneId.systemDefault())
        .format(DateTimeFormatter.ofPattern("MM/dd HH:mm", Locale.getDefault()))
}.getOrNull()

// ── LAN Direct Connection & Multi-Endpoint Management (Spec §4, §7.2) ──

@Composable
private fun LanDirectConnectionSection(
    state: AppState,
    meta: LanDeviceMeta.Direct,
    deviceName: String,
) {
    val c = AA.colors
    val record = meta.record
    val runtime = meta.runtime
    val devColor = semanticDeviceColor(record.peerDeviceId, state.resolveDeviceColor(record.peerDeviceId))
    var customEndpointInput by remember(record.peerDeviceId) { mutableStateOf("") }
    var customEndpointError by remember(record.peerDeviceId) { mutableStateOf<String?>(null) }
    var showFingerprint by remember(record.peerDeviceId) { mutableStateOf(false) }
    var removeConfirmOpen by remember(record.peerDeviceId) { mutableStateOf(false) }

    val activeKey = runtime.activeEndpoint?.key
    val pinnedKey = record.pinnedEndpoint

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        // 1. Live connection status card
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                AASymbol(
                    if (runtime.status == LanPeerConnectionStatus.ONLINE || runtime.status == LanPeerConnectionStatus.CONNECTING) "Wifi" else "WifiOff",
                    size = 18.dp,
                    tint = when (runtime.status) {
                        LanPeerConnectionStatus.ONLINE -> devColor
                        LanPeerConnectionStatus.REVOKED -> c.orange
                        else -> c.secondaryLabel
                    },
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    AAText(
                        when (runtime.status) {
                            LanPeerConnectionStatus.ONLINE -> "内网直连 · 端到端加密"
                            LanPeerConnectionStatus.CONNECTING -> "正在探测内网地址…"
                            LanPeerConnectionStatus.REVOKED -> "内网配对权限已失效"
                            LanPeerConnectionStatus.OFFLINE, LanPeerConnectionStatus.ERROR -> "当前离线"
                        },
                        font = AAFonts.headline,
                        color = if (runtime.status == LanPeerConnectionStatus.REVOKED) c.orange else c.label,
                    )
                    val activeText = runtime.activeEndpoint?.displayBadgeLabel()
                        ?: pinnedKey
                        ?: record.lastGoodEndpoint
                    if (activeText != null) {
                        val suffix = runtime.latencyMs?.let { " · ${it} ms" }.orEmpty()
                        AAText(
                            "$activeText$suffix",
                            font = AAFonts.caption,
                            color = c.secondaryLabel,
                            mono = true,
                        )
                    }
                }
                if (runtime.status == LanPeerConnectionStatus.CONNECTING) {
                    AASpinner(16.dp)
                }
            }

            runtime.lastError?.takeIf { it.isNotBlank() && runtime.status != LanPeerConnectionStatus.ONLINE }?.let { err ->
                AAText(err, font = AAFonts.footnote, color = if (runtime.status == LanPeerConnectionStatus.REVOKED) c.orange else c.secondaryLabel)
            }

            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (runtime.status == LanPeerConnectionStatus.REVOKED) {
                    GlassButton(
                        title = "重新配对",
                        symbol = "ScanQrCode",
                        prominent = true,
                        height = 40.dp,
                        modifier = Modifier.weight(1f),
                        onClick = {
                            state.closeDeviceSettingsSheet()
                            state.openAddLanDeviceSheet()
                        },
                    )
                } else {
                    GlassButton(
                        title = "立即重新探测",
                        symbol = "RefreshCw",
                        height = 40.dp,
                        modifier = Modifier.weight(1f),
                        onClick = { state.reconnectLanPeer(record.peerDeviceId) },
                    )
                }
            }
        }

        // 2. Candidate endpoints & pin management (Spec §4)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AAText("可用内网地址", font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.weight(1f))
                if (pinnedKey != null) {
                    AAText(
                        "恢复自动优选",
                        font = AAFonts.footnote,
                        weight = 500,
                        color = c.label,
                        modifier = Modifier.pressable(Press.Dim) { state.pinLanEndpoint(record.peerDeviceId, null) },
                    )
                }
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard),
            ) {
                if (record.endpoints.isEmpty()) {
                    AAText(
                        "暂无候选地址，可在下方手动添加局域网或 VPN 地址。",
                        font = AAFonts.footnote,
                        color = c.secondaryLabel,
                        modifier = Modifier.padding(16.dp),
                    )
                } else {
                    record.endpoints.forEachIndexed { idx, ep ->
                        if (idx > 0) AAHairline(indent = 16.dp)
                        val isPinned = pinnedKey != null && ep.key.equals(pinnedKey, ignoreCase = true)
                        val isActive = activeKey != null && ep.key.equals(activeKey, ignoreCase = true)
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .pressable(Press.Dim) {
                                    state.pinLanEndpoint(record.peerDeviceId, if (isPinned) null else ep.key)
                                }
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    AAText(ep.key, font = AAFonts.subheadline, weight = 500, color = c.label, mono = true, maxLines = 1)
                                    if (isPinned) {
                                        Box(
                                            Modifier
                                                .clip(RoundedCornerShape(50))
                                                .background(c.groupedFill)
                                                .padding(horizontal = 6.dp, vertical = 1.dp),
                                        ) {
                                            AAText("已固定", font = AAFonts.caption2, weight = 600, color = c.label)
                                        }
                                    } else if (isActive) {
                                        Box(
                                            Modifier
                                                .clip(RoundedCornerShape(50))
                                                .background(c.green.copy(alpha = 0.16f))
                                                .padding(horizontal = 6.dp, vertical = 1.dp),
                                        ) {
                                            AAText("当前命中", font = AAFonts.caption2, weight = 600, color = c.green)
                                        }
                                    }
                                }
                                val sub = ep.label?.takeIf { it.isNotBlank() } ?: ep.endpointKind.labelZh
                                AAText(sub, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                            }
                            if (ep.endpointKind == LanEndpointKind.CUSTOM) {
                                Box(
                                    Modifier
                                        .size(30.dp)
                                        .clip(CircleShape)
                                        .pressable(Press.Dim, label = "移除自定义地址") {
                                            state.removeCustomLanEndpoint(record.peerDeviceId, ep.key)
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    AASymbol("Trash2", size = 15.dp, tint = c.secondaryLabel)
                                }
                            } else {
                                AASymbol(
                                    if (isPinned) "Pin" else "Check",
                                    size = 15.dp,
                                    tint = if (isPinned || isActive) c.label else c.tertiaryLabel.copy(alpha = 0.35f),
                                )
                            }
                        }
                    }
                }
            }
            AAText(
                "轻点任意地址可固定仅通过该地址连接；未固定时会自动在局域网与 Tailscale / ZeroTier 等虚拟内网地址中并发优选。",
                font = AAFonts.caption,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }

        // 3. Add custom endpoint (LAN / VPN IP or hostname)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            AAText("添加自定义地址", font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(12.dp))
                        .background(c.background.copy(alpha = 0.55f))
                        .border(0.75.dp, c.separator, continuousRect(12.dp))
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                ) {
                    if (customEndpointInput.isEmpty()) {
                        AAText("100.88.1.9:17420 或 mac.local", font = AAFonts.subheadline, color = c.tertiaryLabel, mono = true)
                    }
                    BasicTextField(
                        value = customEndpointInput,
                        onValueChange = {
                            customEndpointInput = it
                            customEndpointError = null
                        },
                        singleLine = true,
                        textStyle = AAFonts.subheadline.style(color = c.label, mono = true),
                        cursorBrush = SolidColor(c.label),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                customEndpointError?.let { err ->
                    AAText(err, font = AAFonts.caption, color = c.red)
                }
                GlassButton(
                    title = "添加并探测",
                    symbol = "Plus",
                    height = 40.dp,
                    enabled = customEndpointInput.trim().isNotEmpty(),
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        val err = state.addCustomLanEndpoint(record.peerDeviceId, customEndpointInput)
                        if (err != null) {
                            customEndpointError = err
                        } else {
                            customEndpointInput = ""
                        }
                    },
                )
            }
        }

        // 4. Collapsible public key fingerprint
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                Modifier
                    .fillMaxWidth()
                    .pressable(Press.Dim) { showFingerprint = !showFingerprint },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AASymbol("ShieldCheck", size = 16.dp, tint = c.green)
                Spacer(Modifier.size(8.dp))
                AAText("设备安全指纹", font = AAFonts.subheadline, weight = 500, color = c.label, modifier = Modifier.weight(1f))
                AASymbol(if (showFingerprint) "ChevronUp" else "ChevronDown", size = 14.dp, tint = c.tertiaryLabel)
            }
            AnimatedVisibility(visible = showFingerprint) {
                val fp = remember(record.e2ePublicKey) {
                    runCatching { SasCrypto.formatKeyFingerprint(record.e2ePublicKey) }.getOrDefault(record.e2ePublicKey)
                }
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    AAText(fp, font = AAFonts.caption, color = c.secondaryLabel, mono = true)
                    AAText("本机始终要求端到端加密并核验设备身份，防止局域网换网后 IP 撞车。", font = AAFonts.caption2, color = c.tertiaryLabel)
                }
            }
        }

        // 5. Remove LAN device
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard)
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            AAText(
                "移除后将断开连接并清除本机保存的内网配对信息，不会影响电脑上的数据或云端账号。",
                font = AAFonts.footnote,
                color = c.secondaryLabel,
            )
            Row(
                Modifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .clip(RoundedCornerShape(50))
                    .background(c.red.copy(alpha = 0.12f))
                    .pressable(Press.Dim) { removeConfirmOpen = true },
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AASymbol("Trash2", size = 16.dp, tint = c.red)
                AAText("移除这台内网设备", font = AAFonts.subheadline, weight = 600, color = c.red)
            }
        }

        Spacer(Modifier.height(16.dp))
    }

    if (removeConfirmOpen) {
        NativeConfirmDialog(
            title = "移除内网设备「$deviceName」？",
            message = "移除后将清除本机保存的地址和加密信任记录；若需再次连接，可重新扫码或配对。",
            confirmLabel = "移除设备",
            cancelLabel = "取消",
            destructive = true,
            busy = false,
            onDismiss = { removeConfirmOpen = false },
            onConfirm = {
                removeConfirmOpen = false
                state.closeDeviceSettingsSheet()
                state.removeLanPeer(record.peerDeviceId)
            },
        )
    }
}

// ── 1-Hop Jump Relayed Device Connection Detail (Spec §1.3 & §7.2) ──

@Composable
private fun LanRelayedConnectionSection(
    state: AppState,
    meta: LanDeviceMeta.Relayed,
    deviceName: String,
) {
    val c = AA.colors
    val entry = meta.entry
    val hostOnline = entry.relayHostOnline
    val effectiveOnline = entry.effectiveOnline
    val devColor = semanticDeviceColor(entry.peerDeviceId, state.resolveDeviceColor(entry.peerDeviceId))

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        // Explicit "经由 <跳板设备名> 跳转" hero card
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard)
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                AASymbol(
                    if (effectiveOnline) "Wifi" else "WifiOff",
                    size = 20.dp,
                    tint = if (effectiveOnline) devColor else c.orange,
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    AAText(
                        "经由 ${entry.relayHostName} 跳转",
                        font = AAFonts.headline,
                        weight = 600,
                        color = c.label,
                    )
                    AAText(
                        when {
                            !hostOnline -> "跳板设备「${entry.relayHostName}」当前离线"
                            effectiveOnline -> "单跳加密中继 · 在线"
                            else -> "目标设备当前离线"
                        },
                        font = AAFonts.footnote,
                        color = if (effectiveOnline) c.green else c.orange,
                    )
                }
            }

            // Visual 1-hop chain strip: 本机 ⇄ 跳板设备 ⇄ 当前设备
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(14.dp))
                    .background(c.background.copy(alpha = 0.55f))
                    .border(0.75.dp, c.separator, continuousRect(14.dp))
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                AAText(
                    "本机  ⇄  ${entry.relayHostName}  ⇄  $deviceName",
                    font = AAFonts.subheadline,
                    weight = 500,
                    color = c.label,
                    maxLines = 2,
                )
            }

            AAText(
                if (!hostOnline) {
                    "跳板设备「${entry.relayHostName}」已离线，因此暂时无法访问这台设备。待跳板设备恢复在线后会自动重连。"
                } else {
                    "这台设备通过跳板设备「${entry.relayHostName}」提供访问。出于安全考虑，仅支持单跳中继，不会继续展开更深层的设备。"
                },
                font = AAFonts.footnote,
                color = c.secondaryLabel,
            )

            entry.lastError?.takeIf { it.isNotBlank() && !effectiveOnline }?.let { err ->
                AAText(err, font = AAFonts.caption, color = c.orange)
            }
        }

        // Metadata card
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                .background(c.sheetCard),
        ) {
            DeviceInfoKeyValueRow("跳板设备", entry.relayHostName)
            AAHairline(indent = 18.dp)
            DeviceInfoKeyValueRow("跳板状态", if (hostOnline) "在线" else "离线")
            entry.activeEndpoint?.let { ep ->
                AAHairline(indent = 18.dp)
                DeviceInfoKeyValueRow("跳板侧地址", ep)
            }
            entry.platform?.let { plat ->
                AAHairline(indent = 18.dp)
                DeviceInfoKeyValueRow("系统平台", formatDevicePlatform(plat))
            }
        }

        // Quick actions
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            GlassButton(
                title = "重新连接跳板",
                symbol = "RefreshCw",
                height = 42.dp,
                modifier = Modifier.weight(1f),
                onClick = { state.reconnectLanPeer(entry.peerDeviceId) },
            )
            GlassButton(
                title = "打开跳板设备",
                symbol = "ArrowRight",
                prominent = true,
                height = 42.dp,
                modifier = Modifier.weight(1f),
                onClick = {
                    state.closeDeviceSettingsSheet()
                    state.openDevice(entry.relayHostDeviceId)
                },
            )
        }

        Spacer(Modifier.height(16.dp))
    }
}

// ── LAN Direct General Settings (Native Rename & Color over LanMesh, zero cloud dependency) ──

@Composable
private fun LanDirectGeneralSection(
    state: AppState,
    deviceId: String,
    device: ListDevicesResponseDeviceRecord?,
    deviceName: String,
    resolvedColor: String?,
) {
    val c = AA.colors
    val dark = LocalDark.current
    val scope = rememberCoroutineScope()
    val effectiveSwatch = NotificationDeviceColor.resolve(deviceId, resolvedColor)
    var nameInput by remember(deviceId, deviceName) { mutableStateOf(deviceName) }
    var saving by remember { mutableStateOf(false) }
    val online = device?.presence == "online"

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            AAText("设备名称", font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(12.dp))
                        .background(c.background.copy(alpha = 0.55f))
                        .border(0.75.dp, c.separator, continuousRect(12.dp))
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                ) {
                    BasicTextField(
                        value = nameInput,
                        onValueChange = { nameInput = it },
                        singleLine = true,
                        enabled = online && !saving,
                        textStyle = AAFonts.body.style(color = c.label),
                        cursorBrush = SolidColor(c.label),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                GlassButton(
                    title = if (saving) "正在保存…" else "保存名称",
                    prominent = true,
                    height = 40.dp,
                    enabled = online && !saving && nameInput.trim().isNotEmpty() && nameInput.trim() != deviceName,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        saving = true
                        scope.launch {
                            try {
                                state.updateDeviceAppearance(deviceId, name = nameInput.trim())
                                state.showToast("已更新设备名称", "success")
                            } catch (err: Throwable) {
                                state.showToast(err.message ?: "更新设备名称失败", "danger")
                            } finally {
                                saving = false
                            }
                        }
                    },
                )
            }
        }

        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            AAText("设备标识色", font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val rows = NotificationDeviceColor.paletteOrder.chunked(8)
                for (rowColors in rows) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        for (swatch in rowColors) {
                            val selected = effectiveSwatch == swatch
                            val fill = Color(swatch.uiArgb(dark))
                            Box(
                                Modifier
                                    .size(32.dp)
                                    .clip(CircleShape)
                                    .then(
                                        if (selected) Modifier.border(2.dp, c.label, CircleShape).padding(3.dp)
                                        else Modifier.padding(3.dp),
                                    )
                                    .clip(CircleShape)
                                    .background(fill)
                                    .pressable(Press.Dim, enabled = online && !saving, label = swatch.wire) {
                                        scope.launch {
                                            runCatching {
                                                state.updateDeviceAppearance(deviceId, hasColor = true, color = swatch.wire)
                                            }.onFailure { err ->
                                                state.showToast(err.message ?: "更新标识色失败", "danger")
                                            }
                                        }
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (selected) {
                                    AASymbol("Check", size = 12.dp, tint = Color.White)
                                }
                            }
                        }
                    }
                }
                if (!online) {
                    AAText("设备当前离线，重新连上内网后即可修改名称与标识色。", font = AAFonts.caption, color = c.secondaryLabel)
                }
            }
        }

        Spacer(Modifier.height(16.dp))
    }
}
