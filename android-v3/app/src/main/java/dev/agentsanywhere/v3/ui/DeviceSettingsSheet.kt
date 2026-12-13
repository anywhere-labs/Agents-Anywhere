package dev.agentsanywhere.v3.ui

import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.text.BasicTextField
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
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.push.NotificationDeviceColor
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASheetNavStack
import dev.agentsanywhere.v3.design.AASpinner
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
        val isShared = state.isSharedDevice(device)
        val ownerName = device?.ownerDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: "共享设备"
        val isEncrypted = device?.modeHint == "encrypted"
        val isPaired = state.isDevicePaired(current.deviceId)
        val isNormalDowngraded = device != null && state.isDeviceNormalDowngraded(device)
        val deviceOnline = device?.presence == "online"
        val deviceAccessible = device != null && state.isDeviceAccessible(device)
        val pairedClientsRev = state.pairedClientsRevision(current.deviceId)
        val resolvedColor = state.resolveDeviceColor(current.deviceId)

        val visibleSections = remember(isShared, isEncrypted, isPaired) {
            if (isShared) {
                buildList {
                    add(DeviceSettingsSection.GENERAL)
                    if (isEncrypted || isPaired) add(DeviceSettingsSection.ENCRYPTION)
                    add(DeviceSettingsSection.HIDDEN)
                }
            } else {
                buildList {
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
                SheetSubpageHeader(title = section.title, onBack = { activeSection = null })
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
                            if (isShared) {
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

// ── Owner Native Sharing Section (`device-share-panel.tsx` 1:1 parity) ──

@Composable
private fun OwnerSharingSection(
    state: AppState,
    deviceId: String,
    isEncrypted: Boolean,
) {
    val c = AA.colors
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()

    var data by remember(deviceId) { mutableStateOf<DeviceSharesListResponse?>(null) }
    var loading by remember(deviceId) { mutableStateOf(true) }
    var errorMsg by remember(deviceId) { mutableStateOf<String?>(null) }
    var emailInput by remember(deviceId) { mutableStateOf("") }
    var expiryHours by remember(deviceId) { mutableIntStateOf(168) } // 7 days default
    var maxUses by remember(deviceId) { mutableIntStateOf(1) }
    var creating by remember(deviceId) { mutableStateOf(false) }
    var latestCreated by remember(deviceId) { mutableStateOf<CreateShareInviteResponse?>(null) }
    var removingMember by remember(deviceId) { mutableStateOf<DeviceShareMemberView?>(null) }
    var removingBusy by remember(deviceId) { mutableStateOf(false) }
    var revokingInviteId by remember(deviceId) { mutableStateOf<String?>(null) }

    fun reload() {
        scope.launch {
            loading = true
            errorMsg = null
            try {
                data = state.listDeviceShares(deviceId)
            } catch (err: Throwable) {
                errorMsg = if (err is ControlHttpException && err.isNotFound) {
                    "当前服务端暂未启用设备共享接口，请确认服务端已升级至支持设备共享的版本。"
                } else {
                    err.message?.takeIf { it.isNotBlank() } ?: "无法加载共享成员列表。"
                }
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(deviceId) {
        reload()
    }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        if (isEncrypted) {
            HiddenNoticeCard(
                symbol = "Lock",
                text = "这台电脑已开启端到端加密：对方接受邀请后，还需要在本机核对 8 位安全码并由你批准才能接入。",
            )
        }

        // 1. Create invite card
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            AAText("新建邀请链接", font = AAFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                // Optional email restriction
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    AAText("限定接收人邮箱（可选）", font = AAFonts.caption, color = c.secondaryLabel)
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(12.dp))
                            .background(c.background)
                            .border(1.dp, c.separator, continuousRect(12.dp))
                            .padding(horizontal = 12.dp, vertical = 11.dp),
                    ) {
                        if (emailInput.isEmpty()) {
                            AAText("留空则任何收到链接的人都可接受", font = AAFonts.subheadline, color = c.tertiaryLabel)
                        }
                        BasicTextField(
                            value = emailInput,
                            onValueChange = { emailInput = it },
                            singleLine = true,
                            textStyle = AAFonts.subheadline.style(color = c.label),
                            cursorBrush = SolidColor(c.label),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }

                // Expiry options
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    AAText("链接有效期", font = AAFonts.caption, color = c.secondaryLabel)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(1 to "1 小时", 24 to "24 小时", 168 to "7 天", 720 to "30 天").forEach { (hrs, label) ->
                            OptionChipPill(
                                label = label,
                                selected = expiryHours == hrs,
                                modifier = Modifier.weight(1f),
                                onClick = { expiryHours = hrs },
                            )
                        }
                    }
                }

                // Max uses options
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    AAText("最多使用次数", font = AAFonts.caption, color = c.secondaryLabel)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(1 to "1 次", 5 to "5 次", 10 to "10 次").forEach { (uses, label) ->
                            OptionChipPill(
                                label = label,
                                selected = maxUses == uses,
                                modifier = Modifier.weight(1f),
                                onClick = { maxUses = uses },
                            )
                        }
                    }
                }

                // Primary Create CTA
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(RoundedCornerShape(50))
                        .background(c.primaryControlBackground)
                        .pressable(Press.Dim, enabled = !creating) {
                            creating = true
                            scope.launch {
                                try {
                                    val resp = state.createDeviceShareInvite(
                                        deviceId = deviceId,
                                        inviteeEmail = emailInput,
                                        expiresInHours = expiryHours,
                                        maxUses = maxUses,
                                    )
                                    latestCreated = resp
                                    emailInput = ""
                                    state.copyToClipboard(resp.shareUrl)
                                    state.showToast("已创建并复制邀请链接", "success")
                                    reload()
                                } catch (err: Throwable) {
                                    val msg = if (err is ControlHttpException && err.isNotFound) {
                                        "当前服务端暂未启用设备共享接口"
                                    } else {
                                        err.message?.takeIf { it.isNotBlank() } ?: "创建邀请链接失败"
                                    }
                                    state.showToast(msg, "danger")
                                } finally {
                                    creating = false
                                }
                            }
                        },
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (creating) {
                        AASpinner(15.dp, color = c.primaryControlForeground)
                        AAText("正在创建…", font = AAFonts.subheadline, weight = 600, color = c.primaryControlForeground)
                    } else {
                        AASymbol("UserPlus", size = 16.dp, tint = c.primaryControlForeground)
                        AAText("创建邀请链接", font = AAFonts.subheadline, weight = 600, color = c.primaryControlForeground)
                    }
                }
            }
        }

        // Latest created share URL card
        latestCreated?.let { created ->
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.green.copy(alpha = 0.10f))
                    .border(1.dp, c.green.copy(alpha = 0.28f), continuousRect(AAMetrics.sheetCardCornerRadius))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                AAText("邀请链接（请仅发给可信任的人）", font = AAFonts.caption, weight = 600, color = c.green)
                AAText(created.shareUrl, font = AAFonts.caption, color = c.label, mono = true, maxLines = 3)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        Modifier
                            .weight(1f)
                            .height(38.dp)
                            .clip(RoundedCornerShape(50))
                            .background(c.background)
                            .pressable(Press.Dim) {
                                state.copyToClipboard(created.shareUrl)
                                state.showToast("已复制邀请链接", "success")
                            },
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        AASymbol("Copy", size = 14.dp, tint = c.label)
                        AAText("复制链接", font = AAFonts.footnote, weight = 600, color = c.label)
                    }
                    Row(
                        Modifier
                            .weight(1f)
                            .height(38.dp)
                            .clip(RoundedCornerShape(50))
                            .background(c.background)
                            .pressable(Press.Dim) {
                                val intent = Intent(Intent.ACTION_SEND).apply {
                                    type = "text/plain"
                                    putExtra(Intent.EXTRA_TEXT, created.shareUrl)
                                }
                                runCatching { ctx.startActivity(Intent.createChooser(intent, "分享设备邀请链接")) }
                            },
                        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        AASymbol("Share2", size = 14.dp, tint = c.label)
                        AAText("分享", font = AAFonts.footnote, weight = 600, color = c.label)
                    }
                }
            }
        }

        // Loading / Error state
        if (loading && data == null) {
            Row(
                Modifier.fillMaxWidth().padding(vertical = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                AASpinner(16.dp)
                AAText("正在加载共享列表…", font = AAFonts.subheadline, color = c.secondaryLabel)
            }
        } else if (errorMsg != null && data == null) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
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
        }

        // 2. Active collaborator members
        data?.let { list ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                AAText(
                    "协作者 (${list.shares.size})",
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
                    if (list.shares.isEmpty()) {
                        AAText(
                            "还没有与任何人共享这台电脑。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(16.dp),
                        )
                    } else {
                        list.shares.forEachIndexed { idx, member ->
                            if (idx > 0) AAHairline(indent = 62.dp)
                            val display = member.guestDisplayName.ifBlank { member.guestEmail ?: member.guestUserId }
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Box(
                                    Modifier.size(34.dp).clip(CircleShape).background(c.groupedFill),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    AAText(
                                        display.firstOrNull()?.uppercase() ?: "?",
                                        font = AAFonts.subheadline,
                                        weight = 600,
                                        color = c.label,
                                    )
                                }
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

            // 3. Pending invite links
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                AAText(
                    "待使用的邀请链接 (${list.invites.size})",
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
                    if (list.invites.isEmpty()) {
                        AAText(
                            "没有有效的邀请链接。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(16.dp),
                        )
                    } else {
                        list.invites.forEachIndexed { idx, inv ->
                            if (idx > 0) AAHairline(indent = 16.dp)
                            val targetLabel = inv.inviteeEmail?.takeIf { it.isNotBlank() }?.let { "仅限 $it" } ?: "不限接收人"
                            val expLabel = formatShortDateTime(inv.expiresAt)?.let { "有效期至 $it" }
                            val sub = listOfNotNull("已使用 ${inv.useCount}/${inv.maxUses} 次", expLabel).joinToString(" · ")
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
                                    AAText(targetLabel, font = AAFonts.subheadline, weight = 500, color = c.label, maxLines = 1)
                                    AAText(sub, font = AAFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                }
                                if (revoking) {
                                    AASpinner(14.dp, color = c.red)
                                } else {
                                    AAText(
                                        "撤销",
                                        font = AAFonts.subheadline,
                                        color = c.red,
                                        modifier = Modifier.pressable(Press.Dim) {
                                            revokingInviteId = inv.inviteId
                                            scope.launch {
                                                try {
                                                    state.revokeDeviceShareInvite(deviceId, inv.inviteId)
                                                    state.showToast("已撤销邀请链接。", "success")
                                                    reload()
                                                } catch (err: Throwable) {
                                                    state.showToast(err.message ?: "撤销失败", "danger")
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
                        removingMember = null
                        val note = if (resp.deviceNotified) {
                            "已移除协作者「$display」。"
                        } else {
                            "已移除「$display」。若设备当前离线，将在设备下次上线时彻底清理对方加密配对。"
                        }
                        state.showToast(note, "success")
                        reload()
                    } catch (err: Throwable) {
                        state.showToast(err.message ?: "移除协作者失败", "danger")
                    } finally {
                        removingBusy = false
                    }
                }
            },
        )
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
