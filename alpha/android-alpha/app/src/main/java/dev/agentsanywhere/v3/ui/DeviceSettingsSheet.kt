package dev.agentsanywhere.v3.ui

import android.content.Intent
import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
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
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.ControlHttpException
import dev.agentsanywhere.v3.core.auth.DeviceShareInviteView
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.push.NotificationDeviceColor
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.GlassSwitch
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.agentsanywhere.v3.design.AccountAvatar
import dev.agentsanywhere.v3.design.AgentIcon
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.LocalSurfaceState
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetHeader
import dev.anywherelabs.uikit.SheetLargeTitleHeader
import dev.anywherelabs.uikit.SheetSubpageHeader
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.style
import dev.anywherelabs.uikit.GlassConfirmDialog
import dev.anywherelabs.uikit.GroupedDivider
import dev.anywherelabs.uikit.GroupedSection
import dev.anywherelabs.uikit.GroupedValueRow
import dev.anywherelabs.uikit.InsetGroupedList
import dev.anywherelabs.uikit.SheetNavigationStack
import kotlinx.coroutines.CancellationException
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
    request: DeviceSettingsRequest?,
) {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    ModalSheet(
        visible = request != null,
        onDismiss = {
            assembly.bridgeCoordinator.closeDeviceSettingsSheet()
            workspace.refreshNow()
        },
        allowsLarge = true,
        initialLarge = true,
    ) {
        val current = request ?: return@ModalSheet
        val c = UIKit.colors
        val rootDevice = workspace.devices.firstOrNull { it.id == current.deviceId }
        val rootLanMeta = workspace.lanDeviceMeta(current.deviceId)
        val rootIsLanDirect = rootLanMeta is LanDeviceMeta.Direct
        val rootIsLanRelayed = rootLanMeta is LanDeviceMeta.Relayed
        val rootIsShared = rootLanMeta == null && assembly.deviceTopology.isSharedDevice(rootDevice)
        val rootIsEncrypted = rootDevice?.modeHint == "encrypted"
        val rootIsPaired = assembly.deviceTopology.isDevicePaired(current.deviceId)

        val rootVisibleSections = remember(rootIsLanDirect, rootIsLanRelayed, rootIsShared, rootIsEncrypted, rootIsPaired) {
            deviceSettingsSectionsFor(
                isLanDirect = rootIsLanDirect,
                isLanRelayed = rootIsLanRelayed,
                isShared = rootIsShared,
                isEncrypted = rootIsEncrypted,
                isPaired = rootIsPaired,
            )
        }

        var activeSection by remember(current.deviceId, current.initialSection, rootVisibleSections) {
            mutableStateOf(current.initialSection?.takeIf { it in rootVisibleSections })
        }
        var confirmsSignOutDevice by remember(current.deviceId) { mutableStateOf(false) }
        var signingOutDevice by remember(current.deviceId) { mutableStateOf(false) }
        val sheetScope = rememberCoroutineScope()
        val rootDeviceName = assembly.deviceTopology.resolveDeviceName(current.deviceId)
        val rootCanSignOutDevice = rootLanMeta == null && !rootIsShared

        DisposableEffect(current.deviceId, rootCanSignOutDevice) {
            val handler: (String) -> Boolean = { tab ->
                if (tab == "sign_out_device" && rootCanSignOutDevice) {
                    confirmsSignOutDevice = true
                    true
                } else {
                    false
                }
            }
            navigation.onDeviceSettingsWebNav = handler
            onDispose {
                if (navigation.onDeviceSettingsWebNav === handler) {
                    navigation.onDeviceSettingsWebNav = null
                }
            }
        }

        val sheetSurface = LocalSurfaceState.current
        LaunchedEffect(current.deviceId, sheetSurface) {
            if (rootDevice != null && assembly.deviceTopology.isDeviceAccessible(rootDevice)) {
                sheetSurface.awaitActive()
                workspace.refreshDeviceProjects(current.deviceId)
            }
        }

        BackHandler(enabled = activeSection != null) {
            activeSection = null
        }

        SheetNavigationStack(
            currentPage = current.deviceId to activeSection,
            depth = if (activeSection == null) 0 else 1,
            onClose = { assembly.bridgeCoordinator.closeDeviceSettingsSheet() },
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) { (pageDeviceId, section) ->
            val device = workspace.devices.firstOrNull { it.id == pageDeviceId }
            val deviceName = assembly.deviceTopology.resolveDeviceName(pageDeviceId)
            val lanMeta = workspace.lanDeviceMeta(pageDeviceId)
            val isLanDirect = lanMeta is LanDeviceMeta.Direct
            val isLanRelayed = lanMeta is LanDeviceMeta.Relayed
            val isCloudRelayed = (lanMeta as? LanDeviceMeta.Relayed)?.entry?.viaCloud == true
            val isLan = lanMeta != null
            val isShared = !isLan && assembly.deviceTopology.isSharedDevice(device)
            val ownerName = device?.ownerDisplayName?.trim()?.takeIf { it.isNotEmpty() } ?: "共享设备"
            val isEncrypted = device?.modeHint == "encrypted"
            val isPaired = assembly.deviceTopology.isDevicePaired(pageDeviceId)
            val isNormalDowngraded = device != null && assembly.deviceTopology.isDeviceNormalDowngraded(device)
            val deviceOnline = device?.presence == "online"
            val deviceAccessible = device != null && assembly.deviceTopology.isDeviceAccessible(device)
            val pairedClientsRev = workspace.pairedClientsRevision(pageDeviceId)
            val resolvedColor = assembly.deviceTopology.resolveDeviceColor(pageDeviceId)
            val visibleSections = remember(isLanDirect, isLanRelayed, isShared, isEncrypted, isPaired) {
                deviceSettingsSectionsFor(
                    isLanDirect = isLanDirect,
                    isLanRelayed = isLanRelayed,
                    isShared = isShared,
                    isEncrypted = isEncrypted,
                    isPaired = isPaired,
                )
            }
            val hiddenItems = assembly.sidebarProjection.hiddenItemsForDevice(pageDeviceId)
            val hiddenCount = hiddenItems.hiddenProjects.size + hiddenItems.hiddenSessions.size

            if (section == null) {
                SheetLargeTitleHeader(title = "设备设置", showCloseButton = false)
            } else {
                val sectionTitle = if (section == DeviceSettingsSection.LAN_CONNECTION && isLanRelayed) {
                    "中转链路"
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
                                    isDowngraded = assembly.deviceTopology.isDeviceDowngraded(device),
                                    compactLeading = true,
                                    resolvedColor = resolvedColor,
                                    ringColorOverride = c.sheetBackgroundOpaque,
                                    isLanDevice = isLan,
                                    isCloudRelayed = isCloudRelayed,
                                )
                            } else {
                                Box(
                                    Modifier
                                        .size(8.dp)
                                        .clip(CircleShape)
                                        .background(if (deviceOnline) semanticDeviceColor(pageDeviceId, resolvedColor) else c.tertiaryLabel),
                                )
                            }
                            UIKitText(deviceName, font = UIKitFonts.subheadline, weight = 500, color = c.secondaryLabel, maxLines = 1)
                            if (lanMeta is LanDeviceMeta.Relayed) {
                                Box(
                                    Modifier
                                        .clip(ContinuousCapsule)
                                        .background(c.groupedFill)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    UIKitText("经由「${lanMeta.entry.relayHostName}」中转连接", font = UIKitFonts.caption2, weight = 500, color = c.secondaryLabel, maxLines = 1)
                                }
                            } else if (lanMeta is LanDeviceMeta.Direct) {
                                Box(
                                    Modifier
                                        .clip(ContinuousCapsule)
                                        .background(c.groupedFill)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    UIKitText("本地直连 · 端到端加密", font = UIKitFonts.caption2, weight = 500, color = c.secondaryLabel, maxLines = 1)
                                }
                            } else if (isShared) {
                                Box(
                                    Modifier
                                        .clip(ContinuousCapsule)
                                        .background(c.groupedFill)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    UIKitText("由 $ownerName 共享", font = UIKitFonts.caption2, weight = 500, color = c.secondaryLabel, maxLines = 1)
                                }
                            } else if (isNormalDowngraded) {
                                UIKitSymbol("ShieldAlert", size = 14.dp, tint = c.orange)
                            } else if (isEncrypted) {
                                UIKitSymbol(
                                    if (isPaired) "Lock" else "ShieldAlert",
                                    size = 13.dp,
                                    tint = if (isPaired) c.green else c.orange,
                                )
                            }
                        }

                        if (isNormalDowngraded) {
                            DowngradeRecoveryBannerCard(onReconnect = { assembly.deviceTrust.requestNormalFallbackConfirm(pageDeviceId) })
                        }

                        // Grouped native section list matching iOS `DeviceSettingsSheet`
                        val navSections = visibleSections.filter { it != DeviceSettingsSection.TELEMETRY }
                        Column(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                                .background(c.sheetCard),
                        ) {
                            navSections.forEachIndexed { idx, sec ->
                                if (idx > 0) {
                                    UIKitHairline(indent = 56.dp)
                                }
                                val iconName = when {
                                    sec == DeviceSettingsSection.ENCRYPTION && isEncrypted -> "Lock"
                                    sec == DeviceSettingsSection.LAN_CONNECTION && isCloudRelayed -> "Waypoints"
                                    else -> sec.symbol
                                }
                                val rowTitle = if (sec == DeviceSettingsSection.LAN_CONNECTION && isLanRelayed) "中转链路" else sec.title
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(54.dp)
                                        .pressable(Press.Dim) { activeSection = sec }
                                        .padding(horizontal = 18.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    UIKitSymbol(iconName, size = 19.dp, tint = c.secondaryLabel)
                                    UIKitText(rowTitle, font = UIKitFonts.body, color = c.label, modifier = Modifier.weight(1f))
                                    if (sec == DeviceSettingsSection.HIDDEN && hiddenCount > 0) {
                                        UIKitText("$hiddenCount", font = UIKitFonts.subheadline, color = c.secondaryLabel)
                                    }
                                    UIKitSymbol("ChevronRight", size = 14.dp, tint = c.tertiaryLabel)
                                }
                            }
                        }

                        if (DeviceSettingsSection.TELEMETRY in visibleSections) {
                            OwnerTelemetryInlineCard(
                                deviceId = pageDeviceId,
                                deviceOnline = deviceOnline,
                                deviceAccessible = deviceAccessible,
                            )
                        }

                        if (!isLan && isPaired) {
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                                    .background(c.sheetCard),
                            ) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(54.dp)
                                        .pressable(Press.Dim) { assembly.deviceTrust.requestUnpairDeviceConfirm(pageDeviceId) }
                                        .padding(horizontal = 18.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    UIKitSymbol("Unlink", size = 18.dp, tint = c.red)
                                    UIKitText("取消本机配对", font = UIKitFonts.body, color = c.red, modifier = Modifier.weight(1f))
                                }
                            }
                        }

                        if (!isLan && !isShared) {
                            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard),
                                ) {
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .height(54.dp)
                                            .pressable(Press.Dim, enabled = !signingOutDevice) {
                                                confirmsSignOutDevice = true
                                            }
                                            .padding(horizontal = 18.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                                    ) {
                                        UIKitSymbol("LogOut", size = 18.dp, tint = c.red)
                                        UIKitText(
                                            if (signingOutDevice) "正在登出…" else "在此设备上登出",
                                            font = UIKitFonts.body,
                                            color = c.red,
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                }
                                UIKitText(
                                    "将在此设备上登出账号、清除本地云端凭据，设备将回到离线模式。",
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                    modifier = Modifier.padding(horizontal = 6.dp),
                                )
                            }
                        }
                    }
                }

                section == DeviceSettingsSection.LAN_CONNECTION && lanMeta is LanDeviceMeta.Relayed -> {
                    LanRelayedConnectionSection(
                        meta = lanMeta,
                        deviceName = deviceName,
                    )
                }

                lanMeta is LanDeviceMeta.Direct && section == DeviceSettingsSection.GENERAL -> {
                    LanDirectGeneralSection(
                        meta = lanMeta,
                        device = device,
                        deviceName = deviceName,
                        resolvedColor = resolvedColor,
                    )
                }

                lanMeta is LanDeviceMeta.Relayed && section == DeviceSettingsSection.GENERAL -> {
                    LanRelayedGeneralSection(
                        meta = lanMeta,
                        device = device,
                        deviceName = deviceName,
                        resolvedColor = resolvedColor,
                    )
                }

                section == DeviceSettingsSection.HIDDEN -> {
                    HiddenDeviceItemsSection(
                        deviceId = pageDeviceId,
                        deviceOnline = deviceOnline,
                        deviceAccessible = deviceAccessible,
                        hiddenItems = hiddenItems,
                    )
                }

                section == DeviceSettingsSection.SHARING && !isShared -> {
                    OwnerSharingSection(
                        deviceId = pageDeviceId,
                        isEncrypted = isEncrypted,
                    )
                }

                section == DeviceSettingsSection.TELEMETRY && !isShared -> {
                    OwnerTelemetrySection(
                        deviceId = pageDeviceId,
                        deviceOnline = deviceOnline,
                        deviceAccessible = deviceAccessible,
                    )
                }

                isShared && section == DeviceSettingsSection.GENERAL -> {
                    CollaboratorGeneralSection(
                        deviceId = pageDeviceId,
                        device = device,
                        deviceName = deviceName,
                        ownerName = ownerName,
                        resolvedColor = resolvedColor,
                    )
                }

                isShared && section == DeviceSettingsSection.ENCRYPTION -> {
                    CollaboratorEncryptionSection(
                        deviceId = pageDeviceId,
                        deviceName = deviceName,
                        deviceOnline = deviceOnline,
                        isEncrypted = isEncrypted,
                        isPaired = isPaired,
                        isNormalDowngraded = isNormalDowngraded,
                    )
                }

                else -> {
                    // Owner on-demand headerless WebView for `general` / `lan` / `encryption` / `permissions`
                    // (deferred until slide-in settles so cold WebView construction never stalls push animation)
                    val sheetBridge = rememberDeferredSheetBridge(pageDeviceId)
                    val dark = LocalDark.current
                    val config = LocalConfiguration.current
                    var lastAppliedPairedRev by remember(pageDeviceId, section) { mutableStateOf(pairedClientsRev) }

                    if (sheetBridge == null) {
                        Box(Modifier.fillMaxSize().background(c.sheetBackgroundOpaque))
                    } else {
                        LaunchedEffect(sheetBridge, dark, config.fontScale, sheetBridge.isReady) {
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
                        LaunchedEffect(sheetBridge, section, pairedClientsRev) {
                            if (section == DeviceSettingsSection.ENCRYPTION && pairedClientsRev > lastAppliedPairedRev) {
                                lastAppliedPairedRev = pairedClientsRev
                                sheetBridge.load()
                            }
                        }
                        LaunchedEffect(
                            sheetBridge,
                            pageDeviceId,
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
                                    deviceId = pageDeviceId,
                                    tab = section.wire,
                                    encrypted = isEncrypted,
                                    paired = if (isEncrypted) isPaired else null,
                                    userId = kernel.auth.currentUser?.id,
                                    devices = assembly.bridgeCoordinator.devicesJsonForBridge(),
                                ),
                            )
                        }

                        WebViewHost(
                            bridge = sheetBridge,
                            owner = "device_settings:${pageDeviceId}:${section.wire}",
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                }
            }
        }

        if (confirmsSignOutDevice && rootCanSignOutDevice) {
            GlassConfirmDialog(
                title = "在「$rootDeviceName」上登出？",
                message = "将在此设备上登出账号、清除本地云端凭据，设备将回到离线模式。你的本地项目与历史对话不会受影响。",
                confirmLabel = "登出",
                cancelLabel = "取消",
                destructive = true,
                busy = signingOutDevice,
                onDismiss = { if (!signingOutDevice) confirmsSignOutDevice = false },
                onConfirm = {
                    if (signingOutDevice) return@GlassConfirmDialog
                    signingOutDevice = true
                    val targetDeviceId = current.deviceId
                    sheetScope.launch {
                        try {
                            assembly.deviceTrust.deleteDevice(targetDeviceId)
                            confirmsSignOutDevice = false
                        } catch (err: Throwable) {
                            navigation.showToast(err.message ?: "登出设备失败，请稍后重试", "danger")
                        } finally {
                            signingOutDevice = false
                        }
                    }
                },
            )
        }
    }
}

internal fun deviceSettingsSectionsFor(
    isLanDirect: Boolean,
    isLanRelayed: Boolean,
    isShared: Boolean,
    isEncrypted: Boolean,
    isPaired: Boolean,
): List<DeviceSettingsSection> = when {
    isLanDirect -> listOf(
        DeviceSettingsSection.GENERAL,
        DeviceSettingsSection.TELEMETRY,
        DeviceSettingsSection.HIDDEN,
    )
    isLanRelayed -> listOf(
        DeviceSettingsSection.GENERAL,
        DeviceSettingsSection.LAN_CONNECTION,
        DeviceSettingsSection.TELEMETRY,
        DeviceSettingsSection.HIDDEN,
    )
    isShared -> buildList {
        add(DeviceSettingsSection.GENERAL)
        if (isEncrypted || isPaired) add(DeviceSettingsSection.ENCRYPTION)
        add(DeviceSettingsSection.HIDDEN)
    }
    else -> buildList {
        add(DeviceSettingsSection.GENERAL)
        add(DeviceSettingsSection.LAN_CONNECTION)
        add(DeviceSettingsSection.ENCRYPTION)
        if (!isEncrypted) add(DeviceSettingsSection.PERMISSIONS)
        add(DeviceSettingsSection.SHARING)
        add(DeviceSettingsSection.TELEMETRY)
        add(DeviceSettingsSection.HIDDEN)
    }
}

@Composable
private fun DowngradeRecoveryBannerCard(onReconnect: () -> Unit) {
    val c = UIKit.colors
    Column(
        Modifier
            .fillMaxWidth()
            .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
            .background(c.orange.copy(alpha = 0.12f))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UIKitSymbol("ShieldAlert", size = 17.dp, tint = c.orange, modifier = Modifier.padding(top = 2.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                UIKitText("保护级别已切换为标准保护", font = UIKitFonts.subheadline, weight = 600, color = c.label)
                UIKitText(
                    "此设备已关闭端到端加密，但本机仍要求加密连接。如确认是你本人的操作，可更新信任后重新连接。",
                    font = UIKitFonts.footnote,
                    color = c.secondaryLabel,
                )
            }
        }
        Row(
            Modifier
                .fillMaxWidth()
                .height(40.dp)
                .clip(ContinuousCapsule)
                .background(c.orange.copy(alpha = 0.18f))
                .pressable(Press.Dim, onClick = onReconnect),
            horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            UIKitSymbol("ShieldAlert", size = 15.dp, tint = c.orange)
            UIKitText("以标准保护重新连接", font = UIKitFonts.subheadline, weight = 600, color = c.orange)
        }
    }
}

// ── Collaborator Native General Section (Read-Only Name + Local 16-Color Picker + Leave Share) ──

@Composable
private fun CollaboratorGeneralSection(
    deviceId: String,
    device: ListDevicesResponseDeviceRecord?,
    deviceName: String,
    ownerName: String,
    resolvedColor: String?,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val dark = LocalDark.current
    val scope = rememberCoroutineScope()
    val localOverride = workspace.sharedDeviceColors[deviceId]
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
                .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                .background(c.sheetCard),
        ) {
            GroupedValueRow("设备名称", deviceName)
            UIKitHairline(indent = 18.dp)
            GroupedValueRow("共享来源", "由 $ownerName 共享")
            UIKitHairline(indent = 18.dp)
            GroupedValueRow("在线状态", if (device?.presence == "online") "在线" else "离线")
            UIKitHairline(indent = 18.dp)
            GroupedValueRow("保护模式", if (device?.modeHint == "encrypted") "端到端加密" else "标准保护")
            device?.platform?.takeIf { it.isNotBlank() }?.let { plat ->
                UIKitHairline(indent = 18.dp)
                GroupedValueRow("系统平台", formatDevicePlatform(plat))
            }
        }

        // Local 16-color swatch picker (2 rows x 8 cols; saved strictly on this device)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                UIKitText("本机设备标识色", font = UIKitFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.weight(1f))
                if (localOverride != null) {
                    UIKitText(
                        "恢复默认",
                        font = UIKitFonts.footnote,
                        weight = 500,
                        color = c.label,
                        modifier = Modifier.pressable(Press.Dim) { assembly.deviceTopology.setLocalSharedDeviceColor(deviceId, null) },
                    )
                }
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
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
                                        assembly.deviceTopology.setLocalSharedDeviceColor(deviceId, swatch.wire)
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (selected) {
                                    UIKitSymbol("Check", size = 12.dp, tint = Color.White)
                                }
                            }
                        }
                    }
                }
                UIKitText(
                    "仅在本机生效，不会修改设备所有者的标识色设置。",
                    font = UIKitFonts.caption,
                    color = c.secondaryLabel,
                )
            }
        }

        // Leave Share destructive card
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            UIKitText("退出共享", font = UIKitFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                UIKitText(
                    "退出后将从设备列表中移除这台电脑，本端保存的加密配对记录也会一并清除；如需再次访问需要对方重新邀请。",
                    font = UIKitFonts.footnote,
                    color = c.secondaryLabel,
                )
                Row(
                    Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .clip(ContinuousCapsule)
                        .background(c.red.copy(alpha = 0.12f))
                        .pressable(Press.Dim, enabled = !leaving) { leaveConfirmOpen = true },
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (leaving) {
                        UIKitSpinner(15.dp, color = c.red)
                    } else {
                        UIKitSymbol("LogOut", size = 16.dp, tint = c.red)
                    }
                    UIKitText("退出共享", font = UIKitFonts.subheadline, weight = 600, color = c.red)
                }
            }
        }

        Spacer(Modifier.height(16.dp))
    }

    if (leaveConfirmOpen) {
        GlassConfirmDialog(
            title = "退出「$deviceName」的共享？",
            message = "退出后你将无法再访问这台电脑，本端保存的加密配对记录也会一并清除。不会影响电脑上的本地代码和历史对话。",
            confirmLabel = "退出共享",
            cancelLabel = "取消",
            destructive = true,
            busy = leaving,
            onDismiss = { if (!leaving) leaveConfirmOpen = false },
            onConfirm = {
                if (leaving) return@GlassConfirmDialog
                leaving = true
                scope.launch {
                    try {
                        assembly.deviceTrust.leaveSharedDevice(deviceId)
                        leaveConfirmOpen = false
                    } catch (err: Throwable) {
                        navigation.showToast(err.message ?: "退出共享失败", "danger")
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
    deviceId: String,
    deviceName: String,
    deviceOnline: Boolean,
    isEncrypted: Boolean,
    isPaired: Boolean,
    isNormalDowngraded: Boolean,
) {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val trust = remember(workspace.trustStoreRevision, deviceId) { kernel.trustStore.record(deviceId) }

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (isNormalDowngraded) {
            DowngradeRecoveryBannerCard(onReconnect = { assembly.deviceTrust.requestNormalFallbackConfirm(deviceId) })
        }

        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                .background(c.sheetCard)
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                UIKitSymbol(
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
                UIKitText(
                    when {
                        isNormalDowngraded -> "已切回标准保护（本机拦截中）"
                        isPaired -> "已完成端到端加密配对"
                        else -> "尚未与这台加密设备配对"
                    },
                    font = UIKitFonts.headline,
                    color = c.label,
                )
            }
            UIKitText(
                if (isPaired) {
                    "此手机已记住这台电脑的加密身份。退出共享或对方移除你的权限时，信任记录会自动清除。"
                } else {
                    "这台共享设备已开启端到端加密。点击下方按钮发起配对后，请设备所有者在电脑上核对 8 位安全码并批准。"
                },
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
            )
            if (trust != null) {
                val fp = remember(trust.devicePub) {
                    runCatching { SasCrypto.formatKeyFingerprint(trust.devicePub) }.getOrDefault(trust.devicePub)
                }
                UIKitText("安全指纹：$fp", font = UIKitFonts.caption, color = c.secondaryLabel, mono = true)
            }
            if (!isPaired && isEncrypted && deviceOnline) {
                GlassButton(
                    title = "核对 8 位安全码并连接",
                    symbol = "ShieldCheck",
                    prominent = true,
                    height = 44.dp,
                    font = UIKitFonts.subheadline,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        assembly.bridgeCoordinator.closeDeviceSettingsSheet()
                        navigation.sasPairingSheet = SasPairingUiState.Ready(deviceId, deviceName)
                    },
                )
            }
            if (isPaired) {
                GlassButton(
                    title = "解除本机信任并取消配对",
                    symbol = "Unlink",
                    destructive = true,
                    height = 44.dp,
                    font = UIKitFonts.subheadline,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = { assembly.deviceTrust.requestUnpairDeviceConfirm(deviceId) },
                )
            }
        }
    }
}

// ── Owner Native Sharing Section (`device-share-panel.tsx` PR #1068 1:1 parity) ──

@Composable
private fun OwnerSharingSection(
    deviceId: String,
    isEncrypted: Boolean,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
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
            "当前服务器暂不支持设备共享功能。"
        } else {
            err.message?.takeIf { it.isNotBlank() } ?: fallback
        }

    val surfaceState = LocalSurfaceState.current

    fun reload(silent: Boolean = false) {
        scope.launch {
            if (!silent) {
                loading = true
                errorMsg = null
            }
            try {
                val res = assembly.deviceTrust.listDeviceShares(deviceId)
                if (!silent) {
                    surfaceState.awaitActive()
                }
                shares = res.shares
                invites = res.invites
                loaded = true
            } catch (err: Throwable) {
                if (err is CancellationException) throw err
                if (!silent) {
                    surfaceState.awaitActive()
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
        UIKitText(
            "开启后可生成邀请链接，让他人协作使用这台电脑上的对话、文件与终端。协作者无法修改设备设置、查看日志或管理 Agent。",
            font = UIKitFonts.footnote,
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
                .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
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
                    UIKitText(errorMsg!!, font = UIKitFonts.subheadline, color = c.red, align = TextAlign.Center)
                    Box(
                        Modifier
                            .clip(ContinuousCapsule)
                            .background(c.groupedFill)
                            .pressable(Press.Dim) { reload() }
                            .padding(horizontal = 14.dp, vertical = 7.dp),
                    ) {
                        UIKitText("重试", font = UIKitFonts.footnote, weight = 500, color = c.label)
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
                        UIKitText("允许分享这台电脑", font = UIKitFonts.body, weight = 500, color = c.label)
                        if (sharingOn) {
                            UIKitText(
                                "关闭后将断开并移除全部协作者与有效邀请链接。",
                                font = UIKitFonts.caption,
                                color = c.secondaryLabel,
                            )
                        }
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (loading && !loaded) {
                            UIKitSpinner(14.dp, color = c.secondaryLabel)
                        }
                        GlassSwitch(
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
                    UIKitHairline(indent = 16.dp)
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
                            UIKitText(
                                "生成分享链接",
                                font = UIKitFonts.body,
                                weight = 500,
                                color = c.label,
                                modifier = Modifier.weight(1f),
                            )
                            GlassButton(
                                title = "生成分享链接",
                                symbol = "Link",
                                prominent = true,
                                height = 36.dp,
                                font = UIKitFonts.footnote,
                                onClick = {
                                    expiryHours = 168
                                    createdShareUrl = null
                                    createModalOpen = true
                                },
                            )
                        }
                        UIKitText(
                            "链接仅控制何时失效，有效期内可多次接受；成员加入后不会随链接过期而自动失效。",
                            font = UIKitFonts.caption,
                            color = c.secondaryLabel,
                        )
                    }
                }
            }
        }

        // 2 & 3. Collaborators and Active Share Links (shown only while sharing is ON)
        if (sharingOn) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                UIKitText(
                    if (shares.isNotEmpty()) "协作者 (${shares.size})" else "协作者",
                    font = UIKitFonts.subheadline,
                    weight = 500,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard),
                ) {
                    if (loading && shares.isEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().padding(16.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            UIKitSpinner(14.dp, color = c.secondaryLabel)
                            UIKitText("正在加载…", font = UIKitFonts.subheadline, color = c.secondaryLabel)
                        }
                    } else if (shares.isEmpty()) {
                        UIKitText(
                            "还没有已加入的协作者。",
                            font = UIKitFonts.subheadline,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(16.dp),
                        )
                    } else {
                        shares.forEachIndexed { idx, member ->
                            if (idx > 0) UIKitHairline(indent = 62.dp)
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
                                    avatarUrl = workspace.resolveAvatarUrl(member.guestAvatar),
                                    backgroundColor = c.groupedFill,
                                    textColor = c.label,
                                )
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        UIKitText(display, font = UIKitFonts.subheadline, weight = 500, color = c.label, maxLines = 1)
                                        Box(
                                            Modifier
                                                .clip(ContinuousCapsule)
                                                .background(c.groupedFill)
                                                .padding(horizontal = 6.dp, vertical = 1.dp),
                                        ) {
                                            UIKitText("协作者", font = UIKitFonts.caption2, color = c.secondaryLabel)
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
                                                UIKitText(
                                                    statusText,
                                                    font = UIKitFonts.caption2,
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
                                        UIKitText(subParts.joinToString(" · "), font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                    }
                                }
                                UIKitText(
                                    "移除",
                                    font = UIKitFonts.subheadline,
                                    color = c.red,
                                    modifier = Modifier.pressable(Press.Dim) { removingMember = member },
                                )
                            }
                        }
                    }
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                UIKitText(
                    if (invites.isNotEmpty()) "有效的分享链接 (${invites.size})" else "有效的分享链接",
                    font = UIKitFonts.subheadline,
                    weight = 500,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard),
                ) {
                    if (loading && invites.isEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().padding(16.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            UIKitSpinner(14.dp, color = c.secondaryLabel)
                            UIKitText("正在加载…", font = UIKitFonts.subheadline, color = c.secondaryLabel)
                        }
                    } else if (invites.isEmpty()) {
                        UIKitText(
                            "没有有效的分享链接。",
                            font = UIKitFonts.subheadline,
                            color = c.secondaryLabel,
                            modifier = Modifier.padding(16.dp),
                        )
                    } else {
                        invites.forEachIndexed { idx, inv ->
                            if (idx > 0) UIKitHairline(indent = 16.dp)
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
                                UIKitSymbol("Link", size = 16.dp, tint = c.secondaryLabel)
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    UIKitText(headline, font = UIKitFonts.subheadline, weight = 500, color = c.label, maxLines = 1)
                                    UIKitText(subtitle, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                }
                                if (revoking) {
                                    UIKitSpinner(14.dp, color = c.red)
                                } else {
                                    UIKitText(
                                        "撤销",
                                        font = UIKitFonts.subheadline,
                                        color = c.red,
                                        modifier = Modifier.pressable(Press.Dim) {
                                            if (revokingInviteId != null) return@pressable
                                            revokingInviteId = inv.inviteId
                                            scope.launch {
                                                try {
                                                    assembly.deviceTrust.revokeDeviceShareInvite(deviceId, inv.inviteId)
                                                    invites = invites.filterNot { it.inviteId == inv.inviteId }
                                                    navigation.showToast("已撤销分享链接。", "success")
                                                } catch (err: Throwable) {
                                                    navigation.showToast(formatShareError(err, "撤销失败"), "danger")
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
    CreateShareLinkSheet(
        visible = createModalOpen,
        expiryHours = expiryHours,
        creating = creating,
        createdShareUrl = createdShareUrl,
        onExpiryChange = { expiryHours = it },
        onCreate = {
            if (creating) return@CreateShareLinkSheet
            creating = true
            scope.launch {
                try {
                    val resp = assembly.deviceTrust.createDeviceShareInvite(
                        deviceId = deviceId,
                        expiresInHours = expiryHours,
                        maxUses = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
                    )
                    createdShareUrl = resp.shareUrl
                    invites = listOf(resp.invite) + invites.filterNot { it.inviteId == resp.invite.inviteId }
                    navigation.showToast("已生成分享链接。", "success")
                } catch (err: Throwable) {
                    navigation.showToast(formatShareError(err, "生成分享链接失败"), "danger")
                } finally {
                    creating = false
                }
            }
        },
        onCopy = { url ->
            assembly.bridgeCoordinator.copyToClipboard(url)
            navigation.showToast("已复制邀请链接", "success")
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

    // Disable-all confirmation dialog when turning OFF master switch with active collaborators/links
    if (disableConfirmOpen) {
        GlassConfirmDialog(
            title = "关闭这台电脑的共享？",
            message = "关闭后将立即断开并移除所有已加入的协作者，并撤销全部有效邀请链接。你的本地代码和历史对话不会受影响，再次开启时重新生成链接即可。",
            confirmLabel = "关闭共享",
            cancelLabel = "取消",
            destructive = true,
            busy = disabling,
            onDismiss = { if (!disabling) disableConfirmOpen = false },
            onConfirm = {
                if (disabling) return@GlassConfirmDialog
                disabling = true
                scope.launch {
                    try {
                        val res = assembly.deviceTrust.disableAllDeviceSharing(deviceId, shares, invites)
                        if (!res.allSucceeded) {
                            reload()
                            val msg = res.firstFailure?.let { formatShareError(it, "关闭共享失败") } ?: "关闭共享失败"
                            navigation.showToast(msg, "danger")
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
                        navigation.showToast(note, "success")
                    } catch (err: Throwable) {
                        reload()
                        navigation.showToast(formatShareError(err, "关闭共享失败"), "danger")
                    } finally {
                        disabling = false
                    }
                }
            },
        )
    }

    removingMember?.let { member ->
        val display = member.guestDisplayName.ifBlank { member.guestEmail ?: member.guestUserId }
        GlassConfirmDialog(
            title = "移除协作者「$display」？",
            message = "移除后，对方将立即断开连接并无法再访问这台电脑上的对话、文件和终端。你的本地代码和历史对话不会受影响。",
            confirmLabel = "移除协作者",
            cancelLabel = "取消",
            destructive = true,
            busy = removingBusy,
            onDismiss = { if (!removingBusy) removingMember = null },
            onConfirm = {
                if (removingBusy) return@GlassConfirmDialog
                removingBusy = true
                scope.launch {
                    try {
                        val resp = assembly.deviceTrust.revokeDeviceShare(deviceId, member.shareId)
                        shares = shares.filterNot { it.shareId == member.shareId }
                        removingMember = null
                        val note = if (isEncrypted && !resp.deviceNotified) {
                            "已移除「$display」。若设备当前离线，将在设备下次上线时彻底清理对方加密配对。"
                        } else {
                            "已移除协作者「$display」。"
                        }
                        navigation.showToast(note, "success")
                    } catch (err: Throwable) {
                        navigation.showToast(formatShareError(err, "移除协作者失败"), "danger")
                    } finally {
                        removingBusy = false
                    }
                }
            },
        )
    }
}

@Composable
private fun CreateShareLinkSheet(
    visible: Boolean,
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
    ModalSheet(
        visible = visible,
        onDismiss = onDismiss,
        allowsMedium = true,
        allowsLarge = false,
        dismissible = !creating,
    ) {
        val c = UIKit.colors
        SheetHeader(title = "生成分享链接") { if (!creating) onDismiss() }
        Column(
            Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = UIKitMetrics.sheetContentPadding, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            UIKitText(
                "链接仅控制何时失效，有效期内可多次接受；成员加入后不会随链接过期而自动失效。",
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 4.dp),
            )

            if (createdShareUrl != null) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard)
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        UIKitSymbol("CircleCheck", size = 15.dp, tint = c.green)
                        UIKitText("邀请链接已生成（请仅发给可信任的人）", font = UIKitFonts.footnote, weight = 600, color = c.label)
                    }
                    UIKitText(createdShareUrl, font = UIKitFonts.caption, color = c.secondaryLabel, mono = true, maxLines = 4)
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        GlassButton(
                            title = "复制链接",
                            symbol = "Copy",
                            height = 42.dp,
                            font = UIKitFonts.footnote,
                            modifier = Modifier.weight(1f),
                            onClick = { onCopy(createdShareUrl) },
                        )
                        GlassButton(
                            title = "分享",
                            symbol = "Share2",
                            height = 42.dp,
                            font = UIKitFonts.footnote,
                            modifier = Modifier.weight(1f),
                            onClick = { onSystemShare(createdShareUrl) },
                        )
                    }
                }

                UIKitText(
                    "请仅将链接发给可信任的人。随时可在此撤销链接或移除协作者。",
                    font = UIKitFonts.caption,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )

                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    GlassButton(
                        title = "完成",
                        prominent = true,
                        height = UIKitMetrics.glassButtonHeight,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = onDismiss,
                    )
                    GlassButton(
                        title = "再生成一个",
                        height = UIKitMetrics.glassButtonHeight,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = onCreateAnother,
                    )
                }
            } else {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard)
                        .padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    UIKitText("链接有效期", font = UIKitFonts.caption, weight = 500, color = c.secondaryLabel)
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

                UIKitText(
                    "请仅将链接发给可信任的人。随时可在此撤销链接或移除协作者。",
                    font = UIKitFonts.caption,
                    color = c.secondaryLabel,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )

                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    GlassButton(
                        title = if (creating) "正在生成…" else "生成链接",
                        symbol = "Link",
                        prominent = true,
                        loading = creating,
                        enabled = !creating,
                        height = UIKitMetrics.glassButtonHeight,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = onCreate,
                    )
                    GlassButton(
                        title = "取消",
                        enabled = !creating,
                        height = UIKitMetrics.glassButtonHeight,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = onDismiss,
                    )
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun HiddenDeviceItemsSection(
    deviceId: String,
    deviceOnline: Boolean,
    deviceAccessible: Boolean,
    hiddenItems: dev.agentsanywhere.v3.core.merge.HiddenDeviceItems,
) {
    val assembly = LocalAppShell.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        UIKitText(
            "隐藏的项目和对话不会删除本地记录，可随时在这里恢复显示。隐藏项目时，已置顶的对话仍会保留显示。",
            font = UIKitFonts.footnote,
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
                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(vertical = 32.dp, horizontal = 20.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                UIKitSymbol("EyeOff", size = 24.dp, tint = c.tertiaryLabel)
                UIKitText("还没有隐藏的项目或对话。", font = UIKitFonts.subheadline, color = c.secondaryLabel, align = TextAlign.Center)
            }
        } else {
            if (hiddenItems.hiddenProjects.isNotEmpty()) {
                UIKitText("已隐藏的项目 (${hiddenItems.hiddenProjects.size})", font = UIKitFonts.footnote, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard),
                ) {
                    hiddenItems.hiddenProjects.forEachIndexed { idx, entry ->
                        if (idx > 0) {
                            UIKitHairline(indent = 52.dp)
                        }
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            UIKitSymbol("Folder", size = 18.dp, tint = c.secondaryLabel)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                UIKitText(
                                    SidebarTree.formatProjectDisplayName(entry.canonicalCwd, entry.record.name),
                                    font = UIKitFonts.subheadline,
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
                                UIKitText(sub, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                            }
                            GlassButton(
                                title = "恢复显示",
                                enabled = deviceAccessible || workspace.debugDemoActive,
                                height = 32.dp,
                                font = UIKitFonts.footnote,
                                onClick = { assembly.sidebarProjection.restoreProject(deviceId, entry.record.id) },
                            )
                        }
                    }
                }
            }

            if (hiddenItems.hiddenSessions.isNotEmpty()) {
                UIKitText("已隐藏的对话 (${hiddenItems.hiddenSessions.size})", font = UIKitFonts.footnote, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                        .background(c.sheetCard),
                ) {
                    hiddenItems.hiddenSessions.forEachIndexed { idx, entry ->
                        if (idx > 0) {
                            UIKitHairline(indent = 52.dp)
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
                                UIKitText(
                                    entry.session.title.ifBlank { "未命名对话" },
                                    font = UIKitFonts.subheadline,
                                    weight = 500,
                                    color = c.label,
                                    maxLines = 1,
                                )
                                val parentNote = entry.parentProjectName?.let { "所属项目「$it」已隐藏 · 恢复时一并显示" }
                                    ?: entry.projectCwd?.let { SidebarTree.tildePath(it) }
                                if (!parentNote.isNullOrBlank()) {
                                    UIKitText(parentNote, font = UIKitFonts.caption, color = c.secondaryLabel, maxLines = 1)
                                }
                            }
                            GlassButton(
                                title = "恢复显示",
                                enabled = deviceAccessible || workspace.debugDemoActive,
                                height = 32.dp,
                                font = UIKitFonts.footnote,
                                onClick = { assembly.sidebarProjection.restoreSession(deviceId, entry.session.id) },
                            )
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun OptionChipPill(
    label: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val c = UIKit.colors
    Box(
        modifier
            .height(34.dp)
            .clip(ContinuousCapsule)
            .background(if (selected) c.primaryControlBackground else c.background)
            .border(1.dp, if (selected) Color.Transparent else c.separator, ContinuousCapsule)
            .pressable(Press.Dim, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        UIKitText(
            label,
            font = UIKitFonts.caption,
            weight = if (selected) 600 else 400,
            color = if (selected) c.primaryControlForeground else c.label,
            maxLines = 1,
        )
    }
}

@Composable
private fun HiddenNoticeCard(symbol: String, text: String) {
    val c = UIKit.colors
    Row(
        Modifier
            .fillMaxWidth()
            .clip(continuousRect(16.dp))
            .background(c.sheetCard)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        UIKitSymbol(symbol, size = 15.dp, tint = c.secondaryLabel)
        UIKitText(text, font = UIKitFonts.footnote, color = c.secondaryLabel, modifier = Modifier.weight(1f))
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

// ── 1-Hop Jump Relayed Device Connection Detail (Spec §1.3 & §7.2) ──

@Composable
private fun LanRelayedConnectionSection(
    meta: LanDeviceMeta.Relayed,
    deviceName: String,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val entry = meta.entry
    val hostOnline = entry.relayHostOnline
    val effectiveOnline = entry.effectiveOnline
    val devColor = semanticDeviceColor(entry.peerDeviceId, assembly.deviceTopology.resolveDeviceColor(entry.peerDeviceId))

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        // Explicit "经由「<中转主机>」中转连接" hero card
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                .background(c.sheetCard)
                .padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                LanDeviceBadgeIcon(
                    swatchColor = devColor,
                    online = effectiveOnline,
                    isCloudRelayed = entry.viaCloud,
                    ringColor = c.sheetCard,
                    boxSize = 24.dp,
                    iconSize = 18.dp,
                    dotSize = 8.dp,
                    ringWidth = 1.4.dp,
                )
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    UIKitText(
                        "经由「${entry.relayHostName}」中转连接",
                        font = UIKitFonts.headline,
                        weight = 600,
                        color = c.label,
                    )
                    UIKitText(
                        when {
                            !hostOnline -> "中转主机「${entry.relayHostName}」当前离线"
                            effectiveOnline && entry.viaCloud -> "账号中转 · 加密连接 · 在线"
                            effectiveOnline -> "局域网中转 · 在线"
                            else -> "目标设备当前离线"
                        },
                        font = UIKitFonts.footnote,
                        color = if (effectiveOnline) c.green else c.orange,
                    )
                }
            }

            // Visual 1-hop chain strip: 本机 ⇄ 中转主机 ⇄ 当前设备
            Box(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(14.dp))
                    .background(c.background.copy(alpha = 0.55f))
                    .border(0.75.dp, c.separator, continuousRect(14.dp))
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                UIKitText(
                    "本机  ⇄  ${entry.relayHostName}  ⇄  $deviceName",
                    font = UIKitFonts.subheadline,
                    weight = 500,
                    color = c.label,
                    maxLines = 2,
                )
            }

            UIKitText(
                if (!hostOnline) {
                    "中转主机「${entry.relayHostName}」已离线，因此暂时无法访问这台设备。待中转主机恢复在线后会自动重连。"
                } else {
                    "这台设备经由「${entry.relayHostName}」提供远程访问，可在中转主机的「本地直连」设置中随时开启或关闭。"
                },
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
            )

            entry.lastError?.takeIf { it.isNotBlank() && !effectiveOnline }?.let { err ->
                UIKitText(err, font = UIKitFonts.caption, color = c.orange)
            }
        }

        // Metadata card
        Column(
            Modifier
                .fillMaxWidth()
                .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                .background(c.sheetCard),
        ) {
            GroupedValueRow("中转主机", entry.relayHostName)
            UIKitHairline(indent = 18.dp)
            GroupedValueRow("连接方式", if (entry.viaCloud) "账号中转" else "局域网中转")
            UIKitHairline(indent = 18.dp)
            GroupedValueRow("主机状态", if (hostOnline) "在线" else "离线")
            entry.activeEndpoint?.let { ep ->
                UIKitHairline(indent = 18.dp)
                GroupedValueRow("主机侧地址", ep)
            }
            entry.platform?.let { plat ->
                UIKitHairline(indent = 18.dp)
                GroupedValueRow("系统平台", formatDevicePlatform(plat))
            }
        }

        // Primary actions: only offer host's Local Direct settings jump when relayed via cloud host
        // (direct LAN hosts expose General + Hidden only, no separate Local Direct settings section).
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (entry.viaCloud) {
                GlassButton(
                    title = "前往「${entry.relayHostName}」的本地直连设置",
                    symbol = "Wifi",
                    prominent = true,
                    height = 46.dp,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = {
                        navigation.openDeviceSettings(entry.relayHostDeviceId, DeviceSettingsSection.LAN_CONNECTION)
                    },
                )
            }
            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                GlassButton(
                    title = "刷新连接",
                    symbol = "RefreshCw",
                    height = 42.dp,
                    modifier = Modifier.weight(1f),
                    onClick = { workspace.reconnectLanPeer(entry.peerDeviceId) },
                )
                GlassButton(
                    title = "打开中转主机",
                    symbol = "ArrowRight",
                    height = 42.dp,
                    modifier = Modifier.weight(1f),
                    onClick = {
                        assembly.bridgeCoordinator.closeDeviceSettingsSheet()
                        navigation.openDevice(entry.relayHostDeviceId)
                    },
                )
            }
        }

        Spacer(Modifier.height(16.dp))
    }
}

// ── LAN Relayed General Settings (1:1 iOS `LanDeviceGeneralView` for relayed peers) ──

@Composable
private fun LanRelayedGeneralSection(
    meta: LanDeviceMeta.Relayed,
    device: ListDevicesResponseDeviceRecord?,
    deviceName: String,
    resolvedColor: String?,
) {
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val dark = LocalDark.current
    val scope = rememberCoroutineScope()
    val entry = meta.entry
    val deviceId = entry.peerDeviceId
    val online = device?.presence == "online"
    val effectiveSwatch = NotificationDeviceColor.resolve(deviceId, resolvedColor)

    InsetGroupedList {
        GroupedSection(header = "设备信息") {
            GroupedValueRow("名称", deviceName)
            GroupedDivider(indent = 18.dp)
            GroupedValueRow("状态", if (online) "在线" else "离线")
            GroupedDivider(indent = 18.dp)
            GroupedValueRow("中转主机", entry.relayHostName)
            GroupedDivider(indent = 18.dp)
            GroupedValueRow("连接方式", if (entry.viaCloud) "账号中转" else "局域网中转")
            entry.platform?.takeIf { it.isNotBlank() }?.let { plat ->
                GroupedDivider(indent = 18.dp)
                GroupedValueRow("系统平台", formatDevicePlatform(plat))
            }
        }

        GroupedSection(header = "设备标识色") {
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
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
                                    .pressable(Press.Dim, enabled = online, label = swatch.wire) {
                                        scope.launch {
                                            runCatching {
                                                workspace.updateDeviceAppearance(deviceId, hasColor = true, color = swatch.wire)
                                            }.onFailure {
                                                navigation.showToast("更新标识色失败，请稍后重试", "danger")
                                            }
                                        }
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                if (selected) {
                                    UIKitSymbol("Check", size = 12.dp, tint = Color.White)
                                }
                            }
                        }
                    }
                }
                if (!online) {
                    UIKitText("设备当前离线，上线后即可修改标识色。", font = UIKitFonts.caption, color = c.secondaryLabel)
                }
            }
        }

        if (entry.viaCloud) {
            GlassButton(
                title = "前往「${entry.relayHostName}」的本地直连设置",
                symbol = "Wifi",
                prominent = true,
                height = UIKitMetrics.glassButtonHeight,
                modifier = Modifier.fillMaxWidth(),
                onClick = {
                    navigation.openDeviceSettings(entry.relayHostDeviceId, DeviceSettingsSection.LAN_CONNECTION)
                },
            )
        }

        Spacer(Modifier.height(16.dp))
    }
}

// ── LAN Direct General Settings (Name/Color + Read-Only Connection Status + Disconnect, 1:1 iOS) ──

@Composable
private fun LanDirectGeneralSection(
    meta: LanDeviceMeta.Direct,
    device: ListDevicesResponseDeviceRecord?,
    deviceName: String,
    resolvedColor: String?,
) {
    val assembly = LocalAppShell.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val dark = LocalDark.current
    val scope = rememberCoroutineScope()
    val record = meta.record
    val runtime = meta.runtime
    val deviceId = record.peerDeviceId
    val effectiveSwatch = NotificationDeviceColor.resolve(deviceId, resolvedColor)
    var nameInput by remember(deviceId, deviceName) { mutableStateOf(deviceName) }
    var saving by remember { mutableStateOf(false) }
    var disconnectConfirmOpen by remember(deviceId) { mutableStateOf(false) }
    val online = device?.presence == "online"
    val activeEndpoint = runtime.activeEndpoint?.key ?: record.lastGoodEndpoint

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            UIKitText("名称与标识色", font = UIKitFonts.subheadline, weight = 500, color = c.secondaryLabel, modifier = Modifier.padding(horizontal = 4.dp))
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        Modifier
                            .weight(1f)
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
                            textStyle = UIKitFonts.body.style(color = c.label),
                            cursorBrush = SolidColor(c.label),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    val canSaveName = online && !saving && nameInput.trim().isNotEmpty() && nameInput.trim() != deviceName
                    if (canSaveName || saving) {
                        GlassButton(
                            title = if (saving) "保存中" else "保存",
                            prominent = true,
                            height = 40.dp,
                            font = UIKitFonts.subheadline,
                            enabled = canSaveName,
                            onClick = {
                                saving = true
                                scope.launch {
                                    try {
                                        workspace.updateDeviceAppearance(deviceId, name = nameInput.trim())
                                        navigation.showToast("已更新设备名称", "success")
                                    } catch (err: Throwable) {
                                        navigation.showToast(err.message ?: "更新设备名称失败", "danger")
                                    } finally {
                                        saving = false
                                    }
                                }
                            },
                        )
                    }
                }

                UIKitHairline()

                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    UIKitText("设备标识色", font = UIKitFonts.footnote, weight = 500, color = c.secondaryLabel)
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
                                                    workspace.updateDeviceAppearance(deviceId, hasColor = true, color = swatch.wire)
                                                }.onFailure { err ->
                                                    navigation.showToast(err.message ?: "更新标识色失败", "danger")
                                                }
                                            }
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (selected) {
                                        UIKitSymbol("Check", size = 12.dp, tint = Color.White)
                                    }
                                }
                            }
                        }
                    }
                    if (!online) {
                        UIKitText("设备当前离线，重新连上局域网后即可修改名称与标识色。", font = UIKitFonts.caption, color = c.secondaryLabel)
                    }
                }
            }
        }

        // Read-only connection status & current endpoint (1:1 iOS `LanDeviceGeneralView`)
        GroupedSection(header = "连接信息") {
            GroupedValueRow(
                "状态",
                when (runtime.status) {
                    LanPeerConnectionStatus.ONLINE -> "在线"
                    LanPeerConnectionStatus.CONNECTING -> "连接中"
                    LanPeerConnectionStatus.REVOKED -> "配对已失效"
                    else -> if (online) "在线" else "离线"
                },
            )
            GroupedDivider(indent = 18.dp)
            GroupedValueRow("连接方式", "本地直连 · 端到端加密")
            if (!activeEndpoint.isNullOrBlank()) {
                GroupedDivider(indent = 18.dp)
                GroupedValueRow("当前地址", activeEndpoint, mono = true)
            }
            record.platform?.takeIf { it.isNotBlank() }?.let { plat ->
                GroupedDivider(indent = 18.dp)
                GroupedValueRow("平台", formatDevicePlatform(plat))
            }
        }

        // Disconnect action (1:1 iOS `LanDeviceGeneralView` — standalone GlassButton without redundant card wrapper)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            GlassButton(
                title = "断开连接",
                symbol = "WifiOff",
                destructive = true,
                height = UIKitMetrics.glassButtonHeight,
                modifier = Modifier.fillMaxWidth(),
                onClick = { disconnectConfirmOpen = true },
            )
            UIKitText(
                "将断开与这台电脑的局域网加密连接并清除本地连接状态，随后返回登录页。不会删除电脑上的项目和对话。",
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }

        Spacer(Modifier.height(16.dp))
    }

    if (disconnectConfirmOpen) {
        GlassConfirmDialog(
            title = "断开与「$deviceName」的连接？",
            message = "将断开与这台电脑的局域网加密连接并清除本地连接状态，随后返回登录页。不会删除电脑上的项目和对话。",
            confirmLabel = "断开连接",
            cancelLabel = "取消",
            destructive = true,
            busy = false,
            onDismiss = { disconnectConfirmOpen = false },
            onConfirm = {
                disconnectConfirmOpen = false
                assembly.bridgeCoordinator.closeDeviceSettingsSheet()
                assembly.lanUiActions.disconnectLanAndReturnToSignIn()
            },
        )
    }
}
