package dev.agentsanywhere.v3.ui

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.lan.LanAntiDetour
import dev.agentsanywhere.v3.core.lan.LanAntiDetourDecision
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.lan.LanDiscoveredService
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanPairingBlockedException
import dev.agentsanywhere.v3.core.lan.LanPairingPollOutcome
import dev.agentsanywhere.v3.core.lan.LanPairingStartOutcome
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.design.AA
import dev.agentsanywhere.v3.design.AAFont
import dev.agentsanywhere.v3.design.AAFonts
import dev.agentsanywhere.v3.design.AAHairline
import dev.agentsanywhere.v3.design.AAMetrics
import dev.agentsanywhere.v3.design.AASheet
import dev.agentsanywhere.v3.design.AASpinner
import dev.agentsanywhere.v3.design.AASymbol
import dev.agentsanywhere.v3.design.AAText
import dev.agentsanywhere.v3.design.GlassButton
import dev.agentsanywhere.v3.design.GlassCapsule
import dev.agentsanywhere.v3.design.LocalDark
import dev.agentsanywhere.v3.design.Press
import dev.agentsanywhere.v3.design.SheetHeader
import dev.agentsanywhere.v3.design.continuousRect
import dev.agentsanywhere.v3.design.pressable
import dev.agentsanywhere.v3.design.style
import dev.agentsanywhere.v3.platform.LanNsdDiscovery
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

private enum class LanAddTab(val title: String, val symbol: String) {
    QR_OR_LINK("扫码 / 链接", "ScanQrCode"),
    DISCOVER("局域网发现", "Wifi"),
    MANUAL("手动地址", "Link"),
}

private sealed interface LanAddStep {
    data object Choose : LanAddStep
    data class Probing(val label: String) : LanAddStep
    data class WaitingAllow(
        val pairingId: String,
        val deviceName: String,
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
    ) : LanAddStep
    data class ConfirmSas(
        val pairingId: String,
        val deviceName: String,
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
        val challenge: SasPairingChallenge,
        val remoteApproved: Boolean = false,
        val approvedRecord: LanPeerRecord? = null,
        val confirming: Boolean = false,
    ) : LanAddStep
    data class Failed(
        val title: String,
        val message: String,
        val blocked: Boolean = false,
    ) : LanAddStep
}

/**
 * Native Liquid Glass sheet for adding a direct LAN / VPN computer (`docs/v3/lan-mode-spec.md` §3–§5, §7):
 * - QR / `aa-lan://v1?...` pairing link (reuses CameraX + ZXing viewfinder + clipboard/manual paste)
 * - mDNS / NSD automatic discovery (`_agents-anywhere._tcp.`) with Anti-Detour greying out
 * - Manual `IP or hostname:port` entry (supporting LAN, Tailscale, ZeroTier, EasyTier, WireGuard)
 * - Full 4-stage Commit-Reveal 8-character SAS verification when no one-time `pair_token` is present.
 */
@Composable
fun AddLanDeviceSheet(
    state: AppState,
    visible: Boolean,
    initialUri: String? = null,
    onDismiss: () -> Unit,
) {
    AASheet(visible = visible, onDismiss = onDismiss, allowsLarge = true, allowsMedium = false, initialLarge = true) {
        val c = AA.colors
        val dark = LocalDark.current
        val context = LocalContext.current
        val haptics = LocalHapticFeedback.current
        val scope = rememberCoroutineScope()

        var activeTab by remember(visible) { mutableStateOf(LanAddTab.QR_OR_LINK) }
        var step by remember(visible) { mutableStateOf<LanAddStep>(LanAddStep.Choose) }
        var uriInput by remember(visible, initialUri) { mutableStateOf(initialUri.orEmpty()) }
        var manualInput by remember(visible) { mutableStateOf("") }
        var inlineError by remember(visible) { mutableStateOf<String?>(null) }
        var showFingerprint by remember(visible) { mutableStateOf(false) }

        var cameraGranted by remember(visible) {
            mutableStateOf(
                ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED,
            )
        }
        val cameraPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            cameraGranted = granted
            if (!granted) {
                inlineError = "未获得相机权限，你可以在系统设置中开启，或直接粘贴配对链接。"
            }
        }

        fun cancelPendingIfNeeded() {
            when (val cur = step) {
                is LanAddStep.WaitingAllow -> state.lanPairingCoordinator.cancel(cur.pairingId)
                is LanAddStep.ConfirmSas -> state.lanPairingCoordinator.cancel(cur.pairingId)
                else -> Unit
            }
        }

        fun handleDismiss() {
            cancelPendingIfNeeded()
            onDismiss()
        }

        fun beginPairing(
            label: String,
            uri: String? = null,
            endpoints: List<LanEndpoint> = emptyList(),
            expectedDeviceId: String? = null,
        ) {
            inlineError = null
            showFingerprint = false
            step = LanAddStep.Probing(label)
            scope.launch {
                try {
                    val outcome = state.lanPairingCoordinator.startPairing(
                        uri = uri,
                        endpoints = endpoints,
                        clientLabel = state.deviceLabel,
                        cloudDevices = state.cloudDevices,
                        directLanPeers = state.lanDirectPeers,
                        expectedDeviceIdOverride = expectedDeviceId,
                    )
                    when (outcome) {
                        is LanPairingStartOutcome.ApprovedImmediately -> {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            state.completeLanPeerPaired(outcome.record, outcome.endpoint, outcome.hello)
                        }
                        is LanPairingStartOutcome.AwaitingAllow -> {
                            val name = outcome.hello.deviceName.trim().ifEmpty { outcome.hello.deviceId }
                            step = LanAddStep.WaitingAllow(
                                pairingId = outcome.pairingId,
                                deviceName = name,
                                endpoint = outcome.endpoint,
                                hello = outcome.hello,
                            )
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (blocked: LanPairingBlockedException) {
                    step = LanAddStep.Failed(
                        title = "设备已在列表中",
                        message = blocked.decision.userMessage(),
                        blocked = true,
                    )
                } catch (err: Throwable) {
                    step = LanAddStep.Failed(
                        title = "无法添加内网设备",
                        message = err.message?.takeIf { it.isNotBlank() } ?: "请确认电脑已开启内网服务且网络互通后重试。",
                    )
                }
            }
        }

        // Auto-start when opened via `aa-lan://v1?...` deep link or scanned from QrCodeLoginSheet.
        LaunchedEffect(visible, initialUri) {
            val clean = initialUri?.trim().orEmpty()
            if (visible && clean.isNotEmpty()) {
                beginPairing(label = "正在解析配对链接…", uri = clean)
            }
        }

        // Poll `/lan/pair/status` while waiting for host to click Allow or Confirm.
        val activePollPairingId = when (val cur = step) {
            is LanAddStep.WaitingAllow -> cur.pairingId
            is LanAddStep.ConfirmSas -> if (!cur.remoteApproved) cur.pairingId else null
            else -> null
        }
        LaunchedEffect(activePollPairingId) {
            val pid = activePollPairingId ?: return@LaunchedEffect
            while (isActive) {
                delay(1_000L)
                val poll = try {
                    state.lanPairingCoordinator.poll(pid)
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    step = LanAddStep.Failed(
                        title = "配对中断",
                        message = err.message ?: "与目标电脑失去连接，请重试。",
                    )
                    return@LaunchedEffect
                }
                when (poll) {
                    is LanPairingPollOutcome.StillWaiting -> Unit
                    is LanPairingPollOutcome.ChallengeReady -> {
                        when (val cur = step) {
                            is LanAddStep.WaitingAllow -> {
                                step = LanAddStep.ConfirmSas(
                                    pairingId = cur.pairingId,
                                    deviceName = cur.deviceName,
                                    endpoint = cur.endpoint,
                                    hello = cur.hello,
                                    challenge = poll.challenge,
                                    remoteApproved = poll.status == "approved",
                                )
                            }
                            is LanAddStep.ConfirmSas -> {
                                step = cur.copy(remoteApproved = poll.status == "approved")
                            }
                            else -> Unit
                        }
                    }
                    is LanPairingPollOutcome.Approved -> {
                        val cur = step
                        if (cur is LanAddStep.ConfirmSas) {
                            if (cur.confirming) {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                state.completeLanPeerPaired(poll.record, poll.endpoint, poll.hello)
                                return@LaunchedEffect
                            } else {
                                step = cur.copy(remoteApproved = true, approvedRecord = poll.record)
                                return@LaunchedEffect
                            }
                        } else {
                            // Never bypass local human SAS confirmation if challenge wasn't shown yet.
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            state.completeLanPeerPaired(poll.record, poll.endpoint, poll.hello)
                            return@LaunchedEffect
                        }
                    }
                    is LanPairingPollOutcome.TerminalError -> {
                        step = LanAddStep.Failed(
                            title = "配对未完成",
                            message = poll.message,
                        )
                        return@LaunchedEffect
                    }
                }
            }
        }

        val headerTitle = when (step) {
            LanAddStep.Choose -> "添加内网设备"
            is LanAddStep.Probing -> "正在连接"
            is LanAddStep.WaitingAllow -> "等待电脑确认"
            is LanAddStep.ConfirmSas -> "核对安全码"
            is LanAddStep.Failed -> "添加内网设备"
        }

        SheetHeader(title = headerTitle) { handleDismiss() }

        Column(
            Modifier
                .fillMaxWidth()
                .weight(1f)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            when (val cur = step) {
                LanAddStep.Choose -> {
                    // 3-tab segmented switcher (aligned 1:1 with max 460dp content column on tablets)
                    Row(
                        Modifier
                            .widthIn(max = 460.dp)
                            .fillMaxWidth()
                            .clip(continuousRect(16.dp))
                            .background(c.sheetCard)
                            .border(0.75.dp, c.separator, continuousRect(16.dp))
                            .padding(4.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        LanAddTab.entries.forEach { tab ->
                            val selected = activeTab == tab
                            Box(
                                Modifier
                                    .weight(1f)
                                    .height(36.dp)
                                    .clip(continuousRect(12.dp))
                                    .background(if (selected) c.groupedFill else Color.Transparent)
                                    .clickable {
                                        activeTab = tab
                                        inlineError = null
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    AASymbol(
                                        tab.symbol,
                                        size = 14.dp,
                                        tint = if (selected) c.label else c.secondaryLabel,
                                    )
                                    AAText(
                                        tab.title,
                                        font = AAFonts.footnote,
                                        weight = if (selected) 600 else 500,
                                        color = if (selected) c.label else c.secondaryLabel,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }

                    when (activeTab) {
                        LanAddTab.QR_OR_LINK -> {
                            Column(
                                Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                AAText(
                                    "在电脑端打开「设置 › 内网访问」，扫描配对二维码或粘贴配对链接，即可直连并建立端到端加密。",
                                    font = AAFonts.subheadline,
                                    color = c.secondaryLabel,
                                )

                                Box(
                                    Modifier
                                        .fillMaxWidth()
                                        .height(260.dp)
                                        .clip(continuousRect(28.dp))
                                        .background(if (dark) Color(0xFF141416) else Color(0xFF1C1C1E)),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (cameraGranted) {
                                        QrCameraPreview(
                                            modifier = Modifier.fillMaxSize(),
                                            onCodeDetected = { raw ->
                                                if (step == LanAddStep.Choose) {
                                                    if (LanCrypto.parseLanPairingUri(raw) != null) {
                                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                        beginPairing(label = "正在探测二维码地址…", uri = raw)
                                                    } else {
                                                        inlineError = "这不是有效的内网设备配对二维码（需以 aa-lan://v1? 开头）。"
                                                    }
                                                }
                                            },
                                            onCameraError = { err -> inlineError = err },
                                        )
                                        Box(
                                            Modifier
                                                .size(180.dp)
                                                .clip(continuousRect(22.dp))
                                                .border(1.5.dp, Color.White.copy(alpha = 0.55f), continuousRect(22.dp)),
                                        )
                                    } else {
                                        Column(
                                            Modifier.padding(20.dp),
                                            horizontalAlignment = Alignment.CenterHorizontally,
                                            verticalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            AASymbol("ScanQrCode", size = 36.dp, tint = Color.White.copy(alpha = 0.85f))
                                            AAText(
                                                "开启相机以扫描电脑端配对二维码",
                                                font = AAFonts.subheadline,
                                                color = Color.White,
                                                align = TextAlign.Center,
                                            )
                                            GlassButton(
                                                title = "授权使用相机",
                                                prominent = true,
                                                height = 40.dp,
                                                onClick = { cameraPermLauncher.launch(Manifest.permission.CAMERA) },
                                            )
                                        }
                                    }

                                    GlassCapsule(
                                        minHeight = 32.dp,
                                        horizontal = 12.dp,
                                        modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 14.dp),
                                    ) {
                                        AAText("支持局域网与 Tailscale / ZeroTier 等虚拟内网", font = AAFonts.caption, color = c.label)
                                    }
                                }

                                // Paste or type `aa-lan://v1?...` link
                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard)
                                        .border(0.75.dp, c.separator, continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .padding(14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    AAText("或粘贴配对链接", font = AAFonts.footnote, weight = 600, color = c.secondaryLabel)
                                    Box(
                                        Modifier
                                            .fillMaxWidth()
                                            .clip(continuousRect(12.dp))
                                            .background(c.background.copy(alpha = 0.55f))
                                            .border(0.75.dp, c.separator, continuousRect(12.dp))
                                            .padding(horizontal = 12.dp, vertical = 10.dp),
                                    ) {
                                        if (uriInput.isEmpty()) {
                                            AAText("aa-lan://v1?id=…", font = AAFonts.subheadline, color = c.tertiaryLabel, mono = true)
                                        }
                                        BasicTextField(
                                            value = uriInput,
                                            onValueChange = {
                                                uriInput = it
                                                inlineError = null
                                            },
                                            singleLine = true,
                                            textStyle = AAFonts.subheadline.style(color = c.label, mono = true),
                                            cursorBrush = SolidColor(c.label),
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    }
                                    Row(
                                        Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        GlassButton(
                                            title = "粘贴",
                                            symbol = "Copy",
                                            height = 42.dp,
                                            modifier = Modifier.weight(1f),
                                            onClick = {
                                                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                                val pasted = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim().orEmpty()
                                                if (pasted.isEmpty()) {
                                                    inlineError = "剪贴板为空。"
                                                } else {
                                                    uriInput = pasted
                                                    inlineError = null
                                                    if (LanCrypto.parseLanPairingUri(pasted) != null) {
                                                        beginPairing(label = "正在连接配对链接…", uri = pasted)
                                                    } else {
                                                        inlineError = "剪贴板内容不是有效的 aa-lan://v1 配对链接。"
                                                    }
                                                }
                                            },
                                        )
                                        val canConnectUri = uriInput.trim().isNotEmpty()
                                        GlassButton(
                                            title = "连接",
                                            symbol = "ArrowRight",
                                            prominent = true,
                                            height = 42.dp,
                                            enabled = canConnectUri,
                                            modifier = Modifier.weight(1.4f).alpha(if (canConnectUri) 1f else 0.45f),
                                            onClick = {
                                                val trimmed = uriInput.trim()
                                                if (LanCrypto.parseLanPairingUri(trimmed) == null) {
                                                    inlineError = "链接格式不正确，请确认以 aa-lan://v1? 开头。"
                                                } else {
                                                    beginPairing(label = "正在探测目标设备…", uri = trimmed)
                                                }
                                            },
                                        )
                                    }
                                }
                            }
                        }

                        LanAddTab.DISCOVER -> {
                            LanDiscoveryTabContent(
                                state = state,
                                onSelectService = { svc ->
                                    beginPairing(
                                        label = "正在连接「${svc.displayName}」…",
                                        endpoints = listOf(svc.toEndpoint()),
                                        expectedDeviceId = svc.deviceId,
                                    )
                                },
                                onSwitchManual = { activeTab = LanAddTab.MANUAL },
                            )
                        }

                        LanAddTab.MANUAL -> {
                            Column(
                                Modifier.widthIn(max = 460.dp).fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                AAText(
                                    "输入电脑的内网 IP、主机名或虚拟内网地址（如 Tailscale / ZeroTier / EasyTier / WireGuard）。省略端口时默认使用 17420。",
                                    font = AAFonts.subheadline,
                                    color = c.secondaryLabel,
                                )

                                Column(
                                    Modifier
                                        .fillMaxWidth()
                                        .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .background(c.sheetCard)
                                        .border(0.75.dp, c.separator, continuousRect(AAMetrics.sheetCardCornerRadius))
                                        .padding(14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    AAText("主机地址与端口", font = AAFonts.footnote, weight = 600, color = c.secondaryLabel)
                                    Box(
                                        Modifier
                                            .fillMaxWidth()
                                            .clip(continuousRect(12.dp))
                                            .background(c.background.copy(alpha = 0.55f))
                                            .border(0.75.dp, c.separator, continuousRect(12.dp))
                                            .padding(horizontal = 12.dp, vertical = 12.dp),
                                    ) {
                                        if (manualInput.isEmpty()) {
                                            AAText(
                                                "192.168.1.42:17420 或 100.88.1.9",
                                                font = AAFonts.body,
                                                color = c.tertiaryLabel,
                                                mono = true,
                                            )
                                        }
                                        BasicTextField(
                                            value = manualInput,
                                            onValueChange = {
                                                manualInput = it
                                                inlineError = null
                                            },
                                            singleLine = true,
                                            textStyle = AAFonts.body.style(color = c.label, mono = true),
                                            cursorBrush = SolidColor(c.label),
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    }
                                    AAText(
                                        "手动地址连接后，需要在电脑和手机上核对 8 位安全码以完成端到端加密配对。",
                                        font = AAFonts.caption,
                                        color = c.secondaryLabel,
                                    )
                                }

                                val canProbeManual = manualInput.trim().isNotEmpty()
                                GlassButton(
                                    title = "探测并配对",
                                    symbol = "Wifi",
                                    prominent = true,
                                    enabled = canProbeManual,
                                    modifier = Modifier.fillMaxWidth().alpha(if (canProbeManual) 1f else 0.45f),
                                    onClick = {
                                        val ep = LanCrypto.parseEndpointString(manualInput, kind = LanEndpointKind.CUSTOM)
                                        if (ep == null) {
                                            inlineError = "地址格式不正确，请输入有效的 IP 或域名（例如 192.168.1.42:17420）。"
                                        } else {
                                            beginPairing(
                                                label = "正在探测 ${ep.key}…",
                                                endpoints = listOf(ep),
                                            )
                                        }
                                    },
                                )
                            }
                        }
                    }

                    inlineError?.let { err ->
                        AAText(err, font = AAFonts.footnote, color = c.red, align = TextAlign.Center)
                    }
                }

                is LanAddStep.Probing -> {
                    Column(
                        Modifier.padding(vertical = 48.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        AASpinner(28.dp)
                        AAText(cur.label, font = AAFonts.headline, color = c.label, align = TextAlign.Center)
                        AAText(
                            "正在确认目标电脑可达并核验设备身份…",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                    }
                }

                is LanAddStep.WaitingAllow -> {
                    Column(
                        Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(vertical = 24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        AASymbol("ShieldCheck", size = 40.dp, tint = c.green)
                        AAText(
                            "请在「${cur.deviceName}」上允许配对",
                            font = AAFonts.title3,
                            weight = 700,
                            color = c.label,
                            align = TextAlign.Center,
                        )
                        AAText(
                            "电脑屏幕上会弹出内网配对提示，点击「允许」后会显示 8 位安全码。",
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                        GlassCapsule(minHeight = 30.dp, horizontal = 12.dp) {
                            AAText(cur.endpoint.displayBadgeLabel(), font = AAFonts.caption, color = c.secondaryLabel, mono = true)
                        }
                        Spacer(Modifier.height(4.dp))
                        AASpinner(22.dp)
                        GlassButton(
                            title = "取消",
                            height = 42.dp,
                            onClick = {
                                cancelPendingIfNeeded()
                                step = LanAddStep.Choose
                            },
                        )
                    }
                }

                is LanAddStep.ConfirmSas -> {
                    val formatted = formatLanSasCode(cur.challenge.sasCode)
                    Column(
                        Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(vertical = 12.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        AASymbol("ShieldCheck", size = 38.dp, tint = c.green)
                        AAText(
                            "核对「${cur.deviceName}」的安全码",
                            font = AAFonts.title3,
                            weight = 700,
                            color = c.label,
                            align = TextAlign.Center,
                        )
                        AAText(
                            if (cur.remoteApproved) {
                                "电脑端已确认，核对一致后点击下方按钮即可完成连接。"
                            } else {
                                "请确认电脑与手机显示的 8 位安全码完全一致，并在电脑端点击确认。"
                            },
                            font = AAFonts.subheadline,
                            color = if (cur.remoteApproved) c.green else c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                                .background(c.sheetCard)
                                .border(0.75.dp, c.separator, continuousRect(AAMetrics.sheetCardCornerRadius))
                                .padding(vertical = 18.dp, horizontal = 16.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            AAText(
                                formatted,
                                font = AAFont(size = 36f, lineHeight = 42f, weight = 700),
                                color = c.label,
                                mono = true,
                            )
                        }

                        // Tucked-away key fingerprint disclosure (apple-ux-writing)
                        Column(
                            Modifier.fillMaxWidth(),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Row(
                                Modifier
                                    .clip(CircleShape)
                                    .pressable(Press.Dim) { showFingerprint = !showFingerprint }
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                AAText(
                                    if (showFingerprint) "收起设备公钥指纹" else "查看设备公钥指纹",
                                    font = AAFonts.caption,
                                    color = c.secondaryLabel,
                                )
                                AASymbol(
                                    if (showFingerprint) "ChevronUp" else "ChevronDown",
                                    size = 13.dp,
                                    tint = c.secondaryLabel,
                                )
                            }
                            AnimatedVisibility(visible = showFingerprint) {
                                AAText(
                                    cur.challenge.fingerprint,
                                    font = AAFonts.caption2,
                                    color = c.secondaryLabel,
                                    mono = true,
                                    align = TextAlign.Center,
                                )
                            }
                        }

                        if (cur.confirming) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                modifier = Modifier.padding(vertical = 8.dp),
                            ) {
                                AASpinner(18.dp)
                                AAText(
                                    if (cur.remoteApproved) "正在建立端到端加密连接…" else "已确认，等待电脑端点击确认…",
                                    font = AAFonts.subheadline,
                                    color = c.secondaryLabel,
                                )
                            }
                        } else {
                            GlassButton(
                                title = "安全码一致，确认配对",
                                symbol = "ShieldCheck",
                                prominent = true,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = {
                                    val readyRecord = cur.approvedRecord
                                    if (cur.remoteApproved && readyRecord != null) {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        state.completeLanPeerPaired(readyRecord, cur.endpoint, cur.hello)
                                    } else {
                                        step = cur.copy(confirming = true)
                                    }
                                },
                            )
                        }
                    }
                }

                is LanAddStep.Failed -> {
                    Column(
                        Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(vertical = 28.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        AASymbol(
                            if (cur.blocked) "ShieldAlert" else "WifiOff",
                            size = 40.dp,
                            tint = if (cur.blocked) c.orange else c.red,
                        )
                        AAText(
                            cur.title,
                            font = AAFonts.title3,
                            weight = 700,
                            color = c.label,
                            align = TextAlign.Center,
                        )
                        AAText(
                            cur.message,
                            font = AAFonts.subheadline,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                        Spacer(Modifier.height(6.dp))
                        GlassButton(
                            title = if (cur.blocked) "我知道了" else "返回重试",
                            prominent = true,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = {
                                if (cur.blocked) handleDismiss() else step = LanAddStep.Choose
                            },
                        )
                    }
                }
            }

            Spacer(Modifier.height(16.dp))
        }
    }
}

@Composable
private fun LanDiscoveryTabContent(
    state: AppState,
    onSelectService: (LanDiscoveredService) -> Unit,
    onSwitchManual: () -> Unit,
) {
    val c = AA.colors
    val context = LocalContext.current
    var discovered by remember { mutableStateOf<List<LanDiscoveredService>>(emptyList()) }
    var scanning by remember { mutableStateOf(true) }
    var discoveryError by remember { mutableStateOf<String?>(null) }

    val browser = remember(context) { LanNsdDiscovery(context) }

    DisposableEffect(browser) {
        browser.start()
        onDispose {
            browser.stop()
        }
    }
    LaunchedEffect(browser) {
        launch { browser.services.collect { discovered = it } }
        launch { browser.scanning.collect { scanning = it } }
        launch { browser.error.collect { discoveryError = it } }
    }

    Column(
        Modifier.widthIn(max = 460.dp).fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            AAText(
                "同一局域网中已开启内网服务的电脑",
                font = AAFonts.footnote,
                color = c.secondaryLabel,
            )
            if (scanning) {
                AASpinner(14.dp)
            }
        }

        discoveryError?.let { err ->
            AAText(err, font = AAFonts.footnote, color = c.orange)
        }

        if (discovered.isEmpty()) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .border(0.75.dp, c.separator, continuousRect(AAMetrics.sheetCardCornerRadius))
                    .padding(horizontal = 18.dp, vertical = 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                AASymbol("Wifi", size = 28.dp, tint = c.tertiaryLabel)
                AAText(
                    "正在搜索局域网内的电脑…",
                    font = AAFonts.subheadline,
                    weight = 600,
                    color = c.label,
                )
                AAText(
                    "如果电脑在 Tailscale / ZeroTier 等虚拟内网或不同子网中，请切换到「手动地址」或扫描二维码连接。",
                    font = AAFonts.caption,
                    color = c.secondaryLabel,
                    align = TextAlign.Center,
                )
                GlassButton(
                    title = "改用手动地址",
                    symbol = "Link",
                    height = 38.dp,
                    onClick = onSwitchManual,
                )
            }
        } else {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(AAMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .border(0.75.dp, c.separator, continuousRect(AAMetrics.sheetCardCornerRadius)),
            ) {
                discovered.forEachIndexed { idx, svc ->
                    val detour = LanAntiDetour.checkDiscoveredForDirectAdd(
                        discovered = svc,
                        cloudDevices = state.cloudDevices,
                        directLanPeers = state.lanDirectPeers,
                    )
                    val blocked = detour is LanAntiDetourDecision.BlockedAlreadyInList
                    val iconTint = semanticDeviceColor(svc.deviceId ?: svc.serviceName, svc.deviceColor)

                    Row(
                        Modifier
                            .fillMaxWidth()
                            .let {
                                if (blocked) it.alpha(0.52f)
                                else it.clickable { onSelectService(svc) }
                            }
                            .padding(horizontal = 16.dp, vertical = 13.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        AASymbol("Wifi", size = 18.dp, tint = if (blocked) c.tertiaryLabel else iconTint)
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            AAText(
                                svc.displayName,
                                font = AAFonts.body,
                                weight = 500,
                                color = c.label,
                                maxLines = 1,
                            )
                            AAText(
                                svc.endpointKey,
                                font = AAFonts.caption,
                                color = c.secondaryLabel,
                                mono = true,
                                maxLines = 1,
                            )
                        }
                        if (blocked) {
                            AAText("已在列表", font = AAFonts.caption, color = c.secondaryLabel)
                        } else {
                            AASymbol("ChevronRight", size = 16.dp, tint = c.tertiaryLabel)
                        }
                    }
                    if (idx < discovered.lastIndex) {
                        AAHairline(Modifier.padding(start = 46.dp))
                    }
                }
            }
        }
    }
}

private fun formatLanSasCode(raw: String): String {
    val clean = raw.replace("-", "")
    return if (clean.length == 8) "${clean.substring(0, 4)}-${clean.substring(4)}" else raw
}
