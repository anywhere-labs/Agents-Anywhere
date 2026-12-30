package dev.agentsanywhere.v3.ui

import dev.agentsanywhere.v3.i18n.l10n

import android.Manifest
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import dev.agentsanywhere.v3.LocalAppKernel
import dev.agentsanywhere.v3.LocalAppShell
import dev.agentsanywhere.v3.LocalNavigationStore
import dev.agentsanywhere.v3.LocalWorkspaceStore
import dev.agentsanywhere.v3.topology.DeviceTopologyCoordinator
import dev.agentsanywhere.v3.core.lan.LanAntiDetour
import dev.agentsanywhere.v3.core.lan.LanAntiDetourDecision
import dev.agentsanywhere.v3.core.lan.LanConstants
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanPairingBlockedException
import dev.agentsanywhere.v3.core.lan.LanPairingPollOutcome
import dev.agentsanywhere.v3.core.lan.LanPairingStartOutcome
import dev.agentsanywhere.v3.core.lan.LanPairingUriPayload
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.services.LanDiscoveredPeer
import dev.agentsanywhere.v3.core.services.LanDiscoveryAvailability
import dev.agentsanywhere.v3.core.services.LanDiscoverySnapshot
import dev.agentsanywhere.v3.core.services.PeripheralKeys
import dev.anywherelabs.uikit.UIKit
import dev.anywherelabs.uikit.UIKitFont
import dev.anywherelabs.uikit.UIKitFonts
import dev.anywherelabs.uikit.UIKitHairline
import dev.anywherelabs.uikit.UIKitMetrics
import dev.anywherelabs.uikit.ModalSheet
import dev.anywherelabs.uikit.UIKitSpinner
import dev.anywherelabs.uikit.UIKitSymbol
import dev.anywherelabs.uikit.UIKitText
import dev.agentsanywhere.v3.design.AATheme
import dev.anywherelabs.uikit.GlassButton
import dev.anywherelabs.uikit.GlassCapsule
import dev.anywherelabs.uikit.LocalDark
import dev.anywherelabs.uikit.Press
import dev.anywherelabs.uikit.SheetInlineRootHeader
import dev.anywherelabs.uikit.SheetLargeTitleHeader
import dev.anywherelabs.uikit.SheetSubpageHeader
import dev.anywherelabs.uikit.ContinuousCapsule
import dev.anywherelabs.uikit.continuousRect
import dev.anywherelabs.uikit.pressable
import dev.anywherelabs.uikit.style
import dev.anywherelabs.uikit.NavigationStackState
import dev.anywherelabs.uikit.SheetNavigationStack
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

private sealed interface LanConnectPage {
    data object NearbyRoot : LanConnectPage
    data object Scanner : LanConnectPage
    data object Manual : LanConnectPage
    data class ConfirmUri(val rawUri: String, val payload: LanPairingUriPayload) : LanConnectPage
    data object Pairing : LanConnectPage
}

private sealed interface LanPairingPhase {
    data class Probing(val label: String) : LanPairingPhase
    data class WaitingAllow(
        val pairingId: String,
        val deviceName: String,
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
    ) : LanPairingPhase
    data class ConfirmSas(
        val pairingId: String,
        val deviceName: String,
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
        val challenge: SasPairingChallenge,
        val remoteApproved: Boolean = false,
        val approvedRecord: LanPeerRecord? = null,
        val confirming: Boolean = false,
    ) : LanPairingPhase
    data class Connected(val record: LanPeerRecord) : LanPairingPhase
    data class Failed(
        val title: String,
        val message: String,
        val blocked: Boolean = false,
    ) : LanPairingPhase
}

/**
 * 1:1 Android counterpart to iOS `LanConnectSheet.swift`:
 * - Single root screen immediately scanning `_agents-anywhere._tcp` via `NsdManager`, displaying
 *   nearby computers (with Anti-Detour greying out) and an optional compact quick-enter card when
 *   opened from `SignInScreen` with previously paired LAN devices.
 * - Fixed bottom 2-button dock: primary「扫码添加设备」and secondary「手动添加」, pushing subpages
 *   with native iOS-style horizontal slide transitions via [SheetNavigationStack].
 * - Pushed「手动添加」page provides「地址」+「端口」(default `17420`, also accepting full `IP:端口`
 *   or `aa-lan://v1?...` links),「连接并核对安全码」, and a standalone「粘贴配对链接」button below「或」.
 */
@Composable
fun AddLanDeviceSheet(
    visible: Boolean,
    initialUri: String? = null,
    fromSignIn: Boolean = false,
    onDismiss: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val kernel = LocalAppKernel.current
    val navigation = LocalNavigationStore.current
    val workspace = LocalWorkspaceStore.current
    val initialParsedUri = remember(visible, initialUri) {
        if (!visible) null else initialUri?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
            LanCrypto.parseLanPairingUri(raw)?.let { raw to it }
        }
    }
    val stack = remember(visible) {
        NavigationStackState<LanConnectPage>(
            listOf(
                initialParsedUri?.let { (raw, parsed) -> LanConnectPage.ConfirmUri(raw, parsed) }
                    ?: LanConnectPage.NearbyRoot,
            ),
        )
    }
    val currentPage = stack.current
    var pairingPhase by remember(visible) { mutableStateOf<LanPairingPhase>(LanPairingPhase.Probing(l10n("正在连接…"))) }
    val isConnectedPhase = currentPage == LanConnectPage.Pairing && pairingPhase is LanPairingPhase.Connected

    ModalSheet(
        visible = visible,
        onDismiss = onDismiss,
        allowsLarge = true,
        allowsMedium = false,
        initialLarge = true,
        dismissible = !isConnectedPhase,
    ) {
        val c = UIKit.colors
        val dark = LocalDark.current
        val context = LocalContext.current
        val haptics = LocalHapticFeedback.current
        val scope = rememberCoroutineScope()

        var pairingJob by remember(visible) { mutableStateOf<Job?>(null) }
        var openedFromExternalLink by remember(visible) { mutableStateOf(initialParsedUri != null) }
        var enteringWorkspace by remember(visible) { mutableStateOf(false) }

        var addressInput by remember(visible) { mutableStateOf("") }
        var portInput by remember(visible) { mutableStateOf(LanConstants.DEFAULT_PORT.toString()) }
        var manualError by remember(visible) { mutableStateOf<String?>(null) }
        var scannerError by remember(visible) { mutableStateOf<String?>(null) }
        var showFingerprint by remember(visible) { mutableStateOf(false) }

        // Live LAN discovery via Layer 2 `LanDiscoveryService` bound to a per-sheet child Scope.
        var scanGeneration by remember(visible) { mutableIntStateOf(0) }
        var discoverySnapshot by remember(visible) { mutableStateOf(LanDiscoverySnapshot.IDLE) }
        val lanDiscovery = remember(kernel) { kernel.appScope.require(PeripheralKeys.lanDiscovery) }

        DisposableEffect(visible, scanGeneration, lanDiscovery) {
            if (!visible) {
                discoverySnapshot = LanDiscoverySnapshot.IDLE
                return@DisposableEffect onDispose {}
            }
            val sheetScope = runCatching { kernel.appScope.fork("lan-discovery-sheet") }.getOrNull()
                ?: return@DisposableEffect onDispose {}
            lanDiscovery.startBrowse(
                serviceType = LanConstants.mdnsServiceType,
                scope = sheetScope,
            ) { snap ->
                discoverySnapshot = snap
            }
            onDispose {
                sheetScope.disposeAsync()
            }
        }

        // Camera permission requested strictly lazily when entering Scanner subpage.
        var cameraGranted by remember(visible) {
            mutableStateOf(
                ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED,
            )
        }
        val cameraPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            cameraGranted = granted
            if (!granted) {
                scannerError = l10n("未获得相机权限，你可以在系统设置中开启，或点击下方「从剪贴板读取配对链接」。")
            }
        }

        fun cancelPendingPairing() {
            pairingJob?.cancel()
            pairingJob = null
            when (val cur = pairingPhase) {
                is LanPairingPhase.WaitingAllow -> kernel.lanPairing.cancel(cur.pairingId)
                is LanPairingPhase.ConfirmSas -> kernel.lanPairing.cancel(cur.pairingId)
                else -> Unit
            }
        }

        fun handleDismiss() {
            cancelPendingPairing()
            onDismiss()
        }

        fun push(page: LanConnectPage) {
            stack.push(page)
        }

        fun pop() {
            if (stack.canPop) {
                if (stack.current == LanConnectPage.Pairing) {
                    cancelPendingPairing()
                }
                scannerError = null
                manualError = null
                stack.pop()
            }
        }

        suspend fun finalizePairedRecord(record: LanPeerRecord, endpoint: LanEndpoint, hello: LanHelloPayload) {
            val tunnelErr = assembly.lanUiActions.completeLanPeerPaired(record, endpoint, hello, activateImmediately = false)
            if (tunnelErr == null) {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                pairingPhase = LanPairingPhase.Connected(record)
            } else {
                pairingPhase = LanPairingPhase.Failed(
                    title = l10n("建立加密连接失败"),
                    message = l10n("已完成配对，但建立加密连接失败：{0}", tunnelErr),
                )
            }
        }

        fun presentUriConfirmation(raw: String, fromExternalLink: Boolean) {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return
            val parsed = LanCrypto.parseLanPairingUri(trimmed)
            if (parsed == null) {
                pairingPhase = LanPairingPhase.Failed(
                    title = l10n("无效的配对链接"),
                    message = l10n("不是有效的内网配对链接（需以 aa-lan://v1? 开头）。"),
                )
                push(LanConnectPage.Pairing)
                return
            }
            scannerError = null
            manualError = null
            openedFromExternalLink = fromExternalLink
            val page = LanConnectPage.ConfirmUri(rawUri = trimmed, payload = parsed)
            if (fromExternalLink) {
                stack.reset(page)
            } else {
                push(page)
            }
        }

        fun beginPairing(
            label: String,
            uri: String? = null,
            endpoints: List<LanEndpoint> = emptyList(),
            expectedDeviceId: String? = null,
        ) {
            cancelPendingPairing()
            manualError = null
            scannerError = null
            showFingerprint = false
            pairingPhase = LanPairingPhase.Probing(label)
            push(LanConnectPage.Pairing)
            pairingJob = scope.launch {
                try {
                    val outcome = kernel.lanPairing.startPairing(
                        uri = uri,
                        endpoints = endpoints,
                        clientLabel = DeviceTopologyCoordinator.deviceLabel(),
                        cloudDevices = workspace.cloudDevices,
                        directLanPeers = workspace.lanDirectPeers,
                        expectedDeviceIdOverride = expectedDeviceId,
                    )
                    when (outcome) {
                        is LanPairingStartOutcome.ApprovedImmediately -> {
                            finalizePairedRecord(outcome.record, outcome.endpoint, outcome.hello)
                        }
                        is LanPairingStartOutcome.AwaitingAllow -> {
                            val name = outcome.hello.deviceName.trim().ifEmpty { outcome.hello.deviceId }
                            pairingPhase = LanPairingPhase.WaitingAllow(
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
                    pairingPhase = LanPairingPhase.Failed(
                        title = l10n("已在设备列表中"),
                        message = blocked.decision.userMessage(),
                        blocked = true,
                    )
                } catch (err: Throwable) {
                    pairingPhase = LanPairingPhase.Failed(
                        title = l10n("无法完成连接"),
                        message = err.message?.takeIf { it.isNotBlank() }
                            ?: l10n("请确认电脑已开启「允许局域网连接」，且与手机保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。"),
                    )
                }
            }
        }

        fun readClipboardPairingUri(onError: (String) -> Unit) {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            val pasted = cm?.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim().orEmpty()
            if (pasted.isEmpty()) {
                onError(l10n("剪贴板为空，请先在电脑端复制 aa-lan://v1 配对链接。"))
                return
            }
            val parsed = LanCrypto.parseLanPairingUri(pasted)
            if (parsed == null) {
                onError(l10n("剪贴板内容不是有效的 aa-lan://v1 配对链接，请重新复制。"))
                return
            }
            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            presentUriConfirmation(pasted, fromExternalLink = false)
        }

        // Deep link or QrCodeLoginSheet handoff (`aa-lan://v1?...`): ALWAYS stop on Consent page first
        // (never silently consume one-time `pair_token`).
        LaunchedEffect(visible, initialUri) {
            val clean = initialUri?.trim().orEmpty()
            if (visible && clean.isNotEmpty() && !isConnectedPhase) {
                navigation.pendingLanPairingUri = null
                presentUriConfirmation(clean, fromExternalLink = true)
            }
        }

        // Debug-only preview entry for Consent & Connected screens on emulator.
        LaunchedEffect(visible, navigation.debugLanConnectInitialMode) {
            if (!visible) return@LaunchedEffect
            when (navigation.debugLanConnectInitialMode) {
                "confirm" -> {
                    val previewPayload = LanPairingUriPayload(
                        deviceId = "preview-lan-mac",
                        e2ePublicKey = "preview-pub",
                        port = 17420,
                        endpoints = listOf(
                            LanEndpoint(host = "192.168.8.198", port = 17420, kind = LanEndpointKind.LAN.wire),
                            LanEndpoint(host = "100.64.0.8", port = 17420, kind = LanEndpointKind.VPN.wire),
                        ),
                        deviceName = l10n("Mac Studio · 办公室"),
                        deviceColor = "rose",
                        pairToken = "preview-token",
                    )
                    openedFromExternalLink = true
                    stack.reset(LanConnectPage.ConfirmUri(rawUri = "aa-lan://v1?id=preview", payload = previewPayload))
                }
                "connected" -> {
                    val previewRecord = LanPeerRecord(
                        peerDeviceId = "lan-mac-studio",
                        name = l10n("Mac Studio · 办公室"),
                        deviceColor = "emerald",
                        platform = "darwin",
                        e2ePublicKey = "preview-pub",
                        endpoints = listOf(LanEndpoint(host = "192.168.8.198", port = 17420, kind = LanEndpointKind.LAN.wire)),
                        lastGoodEndpoint = "192.168.8.198:17420",
                        addedAt = "2026-12-16T00:00:00Z",
                    )
                    pairingPhase = LanPairingPhase.Connected(previewRecord)
                    stack.reset(LanConnectPage.Pairing)
                }
            }
        }

        // Poll `/lan/pair/status` while waiting for host approval or confirmation.
        val activePollPairingId = if (currentPage == LanConnectPage.Pairing) {
            when (val cur = pairingPhase) {
                is LanPairingPhase.WaitingAllow -> cur.pairingId
                is LanPairingPhase.ConfirmSas -> if (!cur.remoteApproved) cur.pairingId else null
                else -> null
            }
        } else {
            null
        }
        LaunchedEffect(activePollPairingId) {
            val pid = activePollPairingId ?: return@LaunchedEffect
            while (isActive) {
                delay(1_000L)
                val poll = try {
                    kernel.lanPairing.poll(pid)
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    pairingPhase = LanPairingPhase.Failed(
                        title = l10n("配对中断"),
                        message = err.message ?: l10n("与目标电脑失去连接，请重试。"),
                    )
                    return@LaunchedEffect
                }
                when (poll) {
                    is LanPairingPollOutcome.StillWaiting -> Unit
                    is LanPairingPollOutcome.ChallengeReady -> {
                        when (val cur = pairingPhase) {
                            is LanPairingPhase.WaitingAllow -> {
                                pairingPhase = LanPairingPhase.ConfirmSas(
                                    pairingId = cur.pairingId,
                                    deviceName = cur.deviceName,
                                    endpoint = cur.endpoint,
                                    hello = cur.hello,
                                    challenge = poll.challenge,
                                    remoteApproved = poll.status == "approved",
                                )
                            }
                            is LanPairingPhase.ConfirmSas -> {
                                pairingPhase = cur.copy(remoteApproved = poll.status == "approved")
                            }
                            else -> Unit
                        }
                    }
                    is LanPairingPollOutcome.Approved -> {
                        val cur = pairingPhase
                        if (cur is LanPairingPhase.ConfirmSas) {
                            if (cur.confirming) {
                                finalizePairedRecord(poll.record, poll.endpoint, poll.hello)
                                return@LaunchedEffect
                            } else {
                                pairingPhase = cur.copy(remoteApproved = true, approvedRecord = poll.record)
                                return@LaunchedEffect
                            }
                        } else {
                            finalizePairedRecord(poll.record, poll.endpoint, poll.hello)
                            return@LaunchedEffect
                        }
                    }
                    is LanPairingPollOutcome.TerminalError -> {
                        pairingPhase = LanPairingPhase.Failed(
                            title = l10n("配对未完成"),
                            message = poll.message,
                        )
                        return@LaunchedEffect
                    }
                }
            }
        }

        BackHandler(enabled = stack.canPop && !isConnectedPhase) { pop() }

        SheetNavigationStack(
            stack = stack,
            onClose = ::handleDismiss,
            showCloseButton = !isConnectedPhase,
            handleSystemBack = false,
            modifier = Modifier.fillMaxWidth().weight(1f),
        ) { page ->
            when (page) {
                LanConnectPage.NearbyRoot -> {
                    SheetLargeTitleHeader(
                        title = l10n("在局域网内使用"),
                        showCloseButton = false,
                    )
                    LanNearbyRootContent(
                        fromSignIn = fromSignIn,
                        discoverySnapshot = discoverySnapshot,
                        onRescan = {
                            haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            scanGeneration += 1
                        },
                        onQuickEnterExisting = {
                            handleDismiss()
                            assembly.lanUiActions.enterLanOnlyMode(openAddIfEmpty = false)
                        },
                        onSelectDiscovered = { peer ->
                            beginPairing(
                                label = l10n("正在连接「{0}」…", peer.displayName),
                                endpoints = peer.toLanEndpoints(),
                                expectedDeviceId = peer.deviceId,
                            )
                        },
                        onOpenScanner = {
                            scannerError = null
                            push(LanConnectPage.Scanner)
                        },
                        onOpenManual = {
                            manualError = null
                            push(LanConnectPage.Manual)
                        },
                    )
                }

                LanConnectPage.Scanner -> {
                    SheetSubpageHeader(title = l10n("扫码添加设备"), onBack = ::pop)
                    LanScannerSubpageContent(
                        dark = dark,
                        cameraGranted = cameraGranted,
                        scannerError = scannerError,
                        onRequestCamera = { cameraPermLauncher.launch(Manifest.permission.CAMERA) },
                        onCodeDetected = { raw ->
                            if (currentPage == LanConnectPage.Scanner) {
                                if (LanCrypto.parseLanPairingUri(raw) != null) {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    presentUriConfirmation(raw, fromExternalLink = false)
                                } else {
                                    scannerError = l10n("这不是有效的内网配对二维码（需以 aa-lan://v1? 开头）。")
                                }
                            }
                        },
                        onCameraError = { err -> scannerError = err },
                        onPasteFromClipboard = {
                            readClipboardPairingUri { err -> scannerError = err }
                        },
                    )
                }

                LanConnectPage.Manual -> {
                    SheetSubpageHeader(title = l10n("手动添加"), onBack = ::pop)
                    LanManualSubpageContent(
                        addressInput = addressInput,
                        portInput = portInput,
                        errorMessage = manualError,
                        onAddressChange = {
                            addressInput = it
                            manualError = null
                        },
                        onPortChange = { next ->
                            // Keep digits only (max 5 chars) for clean numeric port input.
                            val filtered = next.filter { ch -> ch.isDigit() }.take(5)
                            portInput = filtered
                            manualError = null
                        },
                        onSubmitManual = {
                            when (val parsed = LanCrypto.parseManualAddressAndPort(addressInput, portInput)) {
                                is LanCrypto.ManualAddressParseResult.PairingUri -> {
                                    presentUriConfirmation(parsed.uri, fromExternalLink = false)
                                }
                                is LanCrypto.ManualAddressParseResult.Endpoint -> {
                                    beginPairing(
                                        label = l10n("正在探测 {0}…", parsed.endpoint.key),
                                        endpoints = listOf(parsed.endpoint),
                                    )
                                }
                                is LanCrypto.ManualAddressParseResult.Invalid -> {
                                    manualError = parsed.message
                                }
                            }
                        },
                        onPastePairingLink = {
                            readClipboardPairingUri { err -> manualError = err }
                        },
                    )
                }

                is LanConnectPage.ConfirmUri -> {
                    if (openedFromExternalLink) {
                        SheetInlineRootHeader(title = l10n("确认连接"))
                    } else {
                        SheetSubpageHeader(title = l10n("确认连接"), onBack = ::pop)
                    }
                    LanConfirmUriSubpageContent(
                        payload = page.payload,
                        onConfirmConnect = { displayName ->
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            beginPairing(label = l10n("正在连接「{0}」…", displayName), uri = page.rawUri)
                        },
                        onCancel = {
                            if (openedFromExternalLink) {
                                handleDismiss()
                            } else {
                                pop()
                            }
                        },
                    )
                }

                LanConnectPage.Pairing -> {
                    if (!isConnectedPhase) {
                        val pairingTitle = when (pairingPhase) {
                            is LanPairingPhase.Probing -> l10n("正在连接")
                            is LanPairingPhase.WaitingAllow -> l10n("等待电脑确认")
                            is LanPairingPhase.ConfirmSas -> l10n("核对安全码")
                            is LanPairingPhase.Connected -> ""
                            is LanPairingPhase.Failed -> l10n("配对设备")
                        }
                        SheetSubpageHeader(title = pairingTitle, onBack = ::pop)
                    }
                    LanPairingSubpageContent(
                        phase = pairingPhase,
                        showFingerprint = showFingerprint,
                        enteringWorkspace = enteringWorkspace,
                        onToggleFingerprint = { showFingerprint = !showFingerprint },
                        onConfirmSas = { cur ->
                            val readyRecord = cur.approvedRecord
                            if (cur.remoteApproved && readyRecord != null) {
                                pairingPhase = cur.copy(confirming = true)
                                pairingJob = scope.launch {
                                    finalizePairedRecord(readyRecord, cur.endpoint, cur.hello)
                                }
                            } else {
                                pairingPhase = cur.copy(confirming = true)
                            }
                        },
                        onEnterWorkspace = { record ->
                            if (enteringWorkspace) return@LanPairingSubpageContent
                            enteringWorkspace = true
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            assembly.lanUiActions.enterPairedLanWorkspace(record.peerDeviceId)
                        },
                        onCancelWaiting = ::pop,
                        onRejectSas = {
                            pairingJob?.cancel()
                            pairingJob = null
                            pop()
                            navigation.showToast(l10n("已拒绝此次配对连接"), "info")
                        },
                        onRetryFailed = { blocked ->
                            if (blocked) handleDismiss() else pop()
                        },
                    )
                }
            }
        }
    }
}

// ── Page 0: Single Root Screen (Live Nearby Scan + Fixed Bottom 2-Button Dock) ──

@Composable
private fun LanNearbyRootContent(
    fromSignIn: Boolean,
    discoverySnapshot: LanDiscoverySnapshot,
    onRescan: () -> Unit,
    onQuickEnterExisting: () -> Unit,
    onSelectDiscovered: (LanDiscoveredPeer) -> Unit,
    onOpenScanner: () -> Unit,
    onOpenManual: () -> Unit,
) {
    val assembly = LocalAppShell.current
    val workspace = LocalWorkspaceStore.current
    val c = UIKit.colors
    val existingPeers = workspace.lanDirectPeers
    val discovered = discoverySnapshot.peers
    val scanning = discoverySnapshot.isSearching
    val discoveryError = discoverySnapshot.errorMessage ?: when (discoverySnapshot.availability) {
        LanDiscoveryAvailability.PERMISSION_DENIED ->
            l10n("未获得局域网访问权限，请在系统设置中允许网络权限，或改用扫码 / 手动输入地址连接。")
        LanDiscoveryAvailability.UNSUPPORTED ->
            l10n("当前设备或系统不支持局域网自动发现，请使用扫码或手动输入地址。")
        LanDiscoveryAvailability.UNAVAILABLE ->
            l10n("局域网自动发现暂不可用，请检查 Wi-Fi 连接或改用扫码 / 手动输入地址。")
        LanDiscoveryAvailability.UNKNOWN ->
            l10n("暂无法确认局域网发现状态，如未发现设备请使用扫码或手动输入地址。")
        LanDiscoveryAvailability.IDLE, LanDiscoveryAvailability.ACTIVE -> null
    }

    Column(
        Modifier
            .fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        // Scrollable nearby scan area — flush with SheetLargeTitleHeader's 20.dp horizontal inset
        Column(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Optional compact quick-enter banner when entering from SignInScreen with an active saved LAN host
            val existingHost = existingPeers.firstOrNull()
            if (fromSignIn && existingHost != null) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(16.dp))
                        .background(c.sheetCard)
                        .border(0.75.dp, c.separator, continuousRect(16.dp))
                        .pressable(Press.Dim, onClick = onQuickEnterExisting)
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    val existingSwatch = semanticDeviceColor(
                        existingHost.peerDeviceId,
                        assembly.deviceTopology.resolveDeviceColor(existingHost.peerDeviceId),
                    )
                    Box(Modifier.size(34.dp)) {
                        Box(
                            Modifier
                                .fillMaxSize()
                                .clip(CircleShape)
                                .background(c.groupedFill),
                            contentAlignment = Alignment.Center,
                        ) {
                            UIKitSymbol("Wifi", size = 16.dp, tint = c.label)
                        }
                        Box(
                            Modifier
                                .align(Alignment.BottomEnd)
                                .size(9.dp)
                                .clip(CircleShape)
                                .background(c.sheetCard)
                                .padding(1.4.dp)
                                .clip(CircleShape)
                                .background(existingSwatch),
                        )
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        UIKitText(
                            l10n("已连接「{0}」", existingHost.name),
                            font = UIKitFonts.subheadline,
                            weight = 600,
                            color = c.label,
                            maxLines = 1,
                        )
                        UIKitText(
                            l10n("可直接进入工作台继续使用"),
                            font = UIKitFonts.caption,
                            color = c.secondaryLabel,
                            maxLines = 1,
                        )
                    }
                    GlassButton(
                        title = l10n("进入"),
                        prominent = true,
                        height = 34.dp,
                        font = UIKitFonts.footnote,
                        onClick = onQuickEnterExisting,
                    )
                }
            }

            // Section header with live scanning indicator + lightweight rescan glass pill (1:1 iOS)
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                UIKitText(
                    l10n("附近的设备"),
                    font = UIKitFonts.headline,
                    weight = 600,
                    color = c.label,
                )
                if (scanning) {
                    UIKitSpinner(13.dp)
                }
                Spacer(Modifier.weight(1f))
                GlassCapsule(
                    minHeight = 30.dp,
                    horizontal = 11.dp,
                    modifier = Modifier.pressable(Press.Scale, onClick = onRescan),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        UIKitSymbol("RefreshCw", size = 13.dp, tint = c.secondaryLabel)
                        UIKitText(l10n("重新扫描"), font = UIKitFonts.footnote, weight = 500, color = c.secondaryLabel)
                    }
                }
            }

            discoveryError?.let { err ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(14.dp))
                        .background(c.sheetCard)
                        .padding(14.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.Top,
                ) {
                    UIKitSymbol("TriangleAlert", size = 16.dp, tint = c.orange)
                    UIKitText(err, font = UIKitFonts.footnote, color = c.secondaryLabel, modifier = Modifier.weight(1f))
                }
            }

            if (discovered.isEmpty()) {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .clip(continuousRect(16.dp))
                        .background(c.sheetCard)
                        .border(0.75.dp, c.separator, continuousRect(16.dp))
                        .padding(horizontal = 20.dp, vertical = 36.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (scanning) {
                        UIKitSpinner(22.dp)
                    } else {
                        UIKitSymbol("Wifi", size = 28.dp, tint = c.secondaryLabel)
                    }
                    UIKitText(
                        if (scanning) l10n("正在扫描局域网内的设备…") else l10n("暂未发现附近的设备"),
                        font = UIKitFonts.subheadline,
                        weight = 500,
                        color = c.label,
                        align = TextAlign.Center,
                    )
                    UIKitText(
                        l10n("离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。在电脑端的「设备设置 › 本地直连」开启「允许局域网连接」后会自动出现；也可点下方扫码或手动添加。"),
                        font = UIKitFonts.footnote,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                }
            } else {
                Column(
                    Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    discovered.forEach { peer ->
                        val detour = LanAntiDetour.checkDiscoveredForDirectAdd(
                            discovered = peer,
                            cloudDevices = workspace.cloudDevices,
                            directLanPeers = workspace.lanDirectPeers,
                        )
                        val blocked = detour is LanAntiDetourDecision.BlockedAlreadyInList
                        val iconTint = semanticDeviceColor(peer.deviceId ?: peer.serviceName, peer.color)
                        val subtitle = buildList {
                            formatLanPlatform(peer.platform)?.let(::add)
                            add(peer.primaryAddressText)
                        }.joinToString(" · ")

                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(continuousRect(14.dp))
                                .background(c.sheetCard)
                                .border(0.75.dp, c.separator, continuousRect(14.dp))
                                .let {
                                    if (blocked) it.alpha(0.65f)
                                    else it.clickable { onSelectDiscovered(peer) }
                                }
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
                                LanDeviceBadgeIcon(
                                    swatchColor = iconTint,
                                    online = !blocked,
                                    ringColor = c.sheetCard,
                                    iconTintOverride = if (blocked) c.secondaryLabel.copy(alpha = 0.45f) else c.label,
                                    dotColorOverride = if (blocked) c.secondaryLabel.copy(alpha = 0.35f) else iconTint,
                                    boxSize = 22.dp,
                                    iconSize = 16.dp,
                                    dotSize = 7.dp,
                                    ringWidth = 1.2.dp,
                                    dotOffsetX = 2.dp,
                                    dotOffsetY = 1.5.dp,
                                )
                            }
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                UIKitText(
                                    peer.displayName,
                                    font = UIKitFonts.body,
                                    weight = 500,
                                    color = if (blocked) c.secondaryLabel else c.label,
                                    maxLines = 1,
                                )
                                UIKitText(
                                    subtitle,
                                    font = UIKitFonts.footnote,
                                    color = c.secondaryLabel,
                                    mono = true,
                                    maxLines = 1,
                                )
                            }
                            if (blocked) {
                                Box(
                                    Modifier
                                        .clip(ContinuousCapsule)
                                        .background(c.groupedFill)
                                        .padding(horizontal = 9.dp, vertical = 4.dp),
                                ) {
                                    UIKitText(l10n("已在设备列表中"), font = UIKitFonts.caption, weight = 500, color = c.secondaryLabel)
                                }
                            } else {
                                UIKitSymbol("ChevronRight", size = 15.dp, tint = c.secondaryLabel)
                            }
                        }
                    }
                }
            }

            Spacer(Modifier.height(8.dp))
        }

        // Fixed bottom 2-button dock: Primary「扫码添加设备」+ Secondary「手动添加」
        Box(
            Modifier
                .fillMaxWidth()
                .background(
                    Brush.verticalGradient(
                        colors = listOf(
                            c.sheetBackgroundOpaque.copy(alpha = 0f),
                            c.sheetBackgroundOpaque.copy(alpha = 0.92f),
                            c.sheetBackgroundOpaque,
                        ),
                    ),
                ),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                GlassButton(
                    title = l10n("扫码添加设备"),
                    symbol = "ScanQrCode",
                    prominent = true,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = onOpenScanner,
                )
                GlassButton(
                    title = l10n("手动添加"),
                    symbol = "Server",
                    modifier = Modifier.fillMaxWidth(),
                    onClick = onOpenManual,
                )
            }
        }
    }
}

// ── Page 1A: QR Scanner Subpage ──

@Composable
private fun LanScannerSubpageContent(
    dark: Boolean,
    cameraGranted: Boolean,
    scannerError: String?,
    onRequestCamera: () -> Unit,
    onCodeDetected: (String) -> Unit,
    onCameraError: (String) -> Unit,
    onPasteFromClipboard: () -> Unit,
) {
    val c = UIKit.colors
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            UIKitText(
                l10n("在电脑端打开「设备设置 › 本地直连」并开启「允许局域网连接」，扫描屏幕上的配对二维码即可直连并建立端到端加密。"),
                font = UIKitFonts.subheadline,
                color = c.secondaryLabel,
            )

            Box(
                Modifier
                    .fillMaxWidth()
                    .height(320.dp)
                    .clip(continuousRect(28.dp))
                    .background(if (cameraGranted) Color.Black else c.sheetCard),
                contentAlignment = Alignment.Center,
            ) {
                if (cameraGranted) {
                    QrCameraPreview(
                        modifier = Modifier.fillMaxSize(),
                        onCodeDetected = onCodeDetected,
                        onCameraError = onCameraError,
                    )
                    AATheme(dark = true) {
                        Box(Modifier.fillMaxSize()) {
                            Box(
                                Modifier
                                    .align(Alignment.Center)
                                    .size(204.dp)
                                    .clip(continuousRect(24.dp))
                                    .border(1.5.dp, Color.White.copy(alpha = 0.55f), continuousRect(24.dp)),
                            )
                            GlassCapsule(
                                minHeight = 32.dp,
                                horizontal = 14.dp,
                                modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 16.dp),
                            ) {
                                UIKitText(l10n("需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）"), font = UIKitFonts.caption, color = UIKit.colors.label)
                            }
                        }
                    }
                } else {
                    Column(
                        Modifier.padding(24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        UIKitSymbol("ScanQrCode", size = 40.dp, tint = c.label.copy(alpha = 0.85f))
                        UIKitText(
                            l10n("开启相机以扫描电脑端配对二维码"),
                            font = UIKitFonts.subheadline,
                            color = c.label,
                            align = TextAlign.Center,
                        )
                        UIKitText(
                            l10n("需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。"),
                            font = UIKitFonts.caption,
                            color = c.secondaryLabel,
                            align = TextAlign.Center,
                        )
                        Spacer(Modifier.height(2.dp))
                        GlassButton(
                            title = l10n("授权使用相机"),
                            prominent = true,
                            height = UIKitMetrics.glassButtonHeight,
                            onClick = onRequestCamera,
                        )
                    }
                }
            }

            GlassButton(
                title = l10n("从剪贴板读取配对链接"),
                symbol = "Copy",
                modifier = Modifier.fillMaxWidth(),
                onClick = onPasteFromClipboard,
            )

            scannerError?.let { err ->
                UIKitText(err, font = UIKitFonts.footnote, color = c.red, align = TextAlign.Center, modifier = Modifier.fillMaxWidth())
            }
        }
        Spacer(Modifier.height(12.dp))
    }
}

// ── Page 1B: Manual Add Subpage (Address + Port + Paste Pairing Link) ──

@Composable
private fun LanManualSubpageContent(
    addressInput: String,
    portInput: String,
    errorMessage: String?,
    onAddressChange: (String) -> Unit,
    onPortChange: (String) -> Unit,
    onSubmitManual: () -> Unit,
    onPastePairingLink: () -> Unit,
) {
    val c = UIKit.colors
    val canConnect = addressInput.trim().isNotEmpty()

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .imePadding()
            .padding(horizontal = 20.dp, vertical = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            UIKitText(
                l10n("输入电脑地址与端口，离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）；首次连接需在电脑上核对 8 位安全码。"),
                font = UIKitFonts.subheadline,
                color = c.secondaryLabel,
            )

            // Grouped form card: Address + Port (default 17420)
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                    .background(c.sheetCard)
                    .border(0.75.dp, c.separator, continuousRect(UIKitMetrics.sheetCardCornerRadius)),
            ) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    UIKitText(
                        l10n("地址"),
                        font = UIKitFonts.body,
                        weight = 500,
                        color = c.label,
                        modifier = Modifier.width(44.dp),
                    )
                    Box(Modifier.weight(1f)) {
                        if (addressInput.isEmpty()) {
                            UIKitText(
                                l10n("192.168.1.42 或 100.88.1.9"),
                                font = UIKitFonts.body,
                                color = c.tertiaryLabel,
                                mono = true,
                                maxLines = 1,
                            )
                        }
                        BasicTextField(
                            value = addressInput,
                            onValueChange = onAddressChange,
                            singleLine = true,
                            textStyle = UIKitFonts.body.style(color = c.label, mono = true),
                            cursorBrush = SolidColor(c.label),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Uri,
                                imeAction = ImeAction.Next,
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                UIKitHairline(indent = 16.dp)
                Row(
                    Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    UIKitText(
                        l10n("端口"),
                        font = UIKitFonts.body,
                        weight = 500,
                        color = c.label,
                        modifier = Modifier.width(44.dp),
                    )
                    Box(Modifier.weight(1f)) {
                        if (portInput.isEmpty()) {
                            UIKitText(
                                LanConstants.DEFAULT_PORT.toString(),
                                font = UIKitFonts.body,
                                color = c.tertiaryLabel,
                                mono = true,
                            )
                        }
                        BasicTextField(
                            value = portInput,
                            onValueChange = onPortChange,
                            singleLine = true,
                            textStyle = UIKitFonts.body.style(color = c.label, mono = true),
                            cursorBrush = SolidColor(c.label),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Number,
                                imeAction = ImeAction.Done,
                            ),
                            keyboardActions = KeyboardActions(
                                onDone = { if (canConnect) onSubmitManual() },
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }

            errorMessage?.let { err ->
                UIKitText(
                    err,
                    font = UIKitFonts.footnote,
                    color = c.red,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
            }

            GlassButton(
                title = l10n("连接并核对安全码"),
                symbol = "ArrowRight",
                prominent = true,
                enabled = canConnect,
                modifier = Modifier.fillMaxWidth().alpha(if (canConnect) 1f else 0.45f),
                onClick = onSubmitManual,
            )

            // Centered "或" divider
            Row(
                Modifier.fillMaxWidth().padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(Modifier.weight(1f).height(0.75.dp).background(c.separator))
                UIKitText(l10n("或"), font = UIKitFonts.footnote, color = c.secondaryLabel)
                Box(Modifier.weight(1f).height(0.75.dp).background(c.separator))
            }

            GlassButton(
                title = l10n("粘贴配对链接"),
                symbol = "Link",
                modifier = Modifier.fillMaxWidth(),
                onClick = onPastePairingLink,
            )

            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(14.dp))
                    .background(c.sheetCard)
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                UIKitText(l10n("支持的地址格式"), font = UIKitFonts.caption, weight = 600, color = c.secondaryLabel)
                UIKitText(
                    l10n("• 物理局域网：192.168.1.42（默认端口 17420）\n• Tailscale / ZeroTier / WireGuard：100.88.1.9 或 mac.tail123.ts.net\n• IPv6：[fd00::1]，或直接在地址栏粘贴 IP:端口 或 aa-lan://v1?… 配对链接"),
                    font = UIKitFonts.caption,
                    color = c.secondaryLabel,
                )
            }
        }
        Spacer(Modifier.height(12.dp))
    }
}

// ── Page 1C: Explicit Consent Before Pairing via QR / Deep Link / Pasted URI (`aa-lan://v1`) ──

@Composable
private fun LanConfirmUriSubpageContent(
    payload: LanPairingUriPayload,
    onConfirmConnect: (displayName: String) -> Unit,
    onCancel: () -> Unit,
) {
    val c = UIKit.colors
    val primaryAddress = payload.endpoints.firstOrNull()?.key
    val displayName = payload.deviceName?.trim()?.takeIf { it.isNotEmpty() }
        ?: primaryAddress
        ?: l10n("局域网电脑")
    val swatchColor = semanticDeviceColor(payload.deviceId, payload.deviceColor)
    val extraAddressCount = (payload.endpoints.size - 1).coerceAtLeast(0)

    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 22.dp, vertical = 14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Column(
            Modifier.widthIn(max = 460.dp).fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            UIKitText(
                l10n("要与「{0}」建立局域网连接吗？", displayName),
                font = UIKitFonts.title3,
                color = c.secondaryLabel,
            )

            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(continuousRect(24.dp))
                    .background(c.sheetCard)
                    .border(0.75.dp, c.separator, continuousRect(24.dp))
                    .padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    UIKitText(l10n("目标电脑"), font = UIKitFonts.subheadline, weight = 600, color = c.secondaryLabel)
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        LanDeviceBadgeIcon(
                            swatchColor = swatchColor,
                            online = true,
                            ringColor = c.sheetCard,
                            boxSize = 22.dp,
                            iconSize = 16.dp,
                            dotSize = 7.dp,
                            ringWidth = 1.2.dp,
                            dotOffsetX = 2.dp,
                            dotOffsetY = 1.5.dp,
                        )
                        UIKitText(
                            displayName,
                            font = UIKitFonts.body,
                            weight = 600,
                            color = c.label,
                            maxLines = 1,
                        )
                    }
                }

                if (primaryAddress != null) {
                    UIKitHairline()
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        UIKitText(l10n("连接地址"), font = UIKitFonts.subheadline, weight = 600, color = c.secondaryLabel)
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            UIKitText(
                                primaryAddress,
                                font = UIKitFonts.subheadline,
                                color = c.label,
                                mono = true,
                                maxLines = 1,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            if (extraAddressCount > 0) {
                                UIKitText(
                                    l10n("等 {0} 个地址", payload.endpoints.size),
                                    font = UIKitFonts.caption,
                                    color = c.secondaryLabel,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }

                UIKitHairline()
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    UIKitText(l10n("保护方式"), font = UIKitFonts.subheadline, weight = 600, color = c.secondaryLabel)
                    UIKitText(l10n("局域网直连 · 端到端加密"), font = UIKitFonts.subheadline, color = c.label)
                }
            }

            Column(
                Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                GlassButton(
                    title = l10n("连接这台电脑"),
                    symbol = "Wifi",
                    prominent = true,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = { onConfirmConnect(displayName) },
                )
                GlassButton(
                    title = l10n("取消"),
                    prominent = false,
                    modifier = Modifier.fillMaxWidth(),
                    onClick = onCancel,
                )
            }

            UIKitText(
                l10n("离线模式下也可使用，需保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）；无需登录云端账号，之后随时可在设置中断开连接。"),
                font = UIKitFonts.footnote,
                color = c.secondaryLabel,
            )
        }
        Spacer(Modifier.height(16.dp))
    }
}

// ── Page 2: Pairing Progress / 8-Char Safety Code Confirmation / Connected / Failure Feedback ──

@Composable
private fun LanPairingSubpageContent(
    phase: LanPairingPhase,
    showFingerprint: Boolean,
    enteringWorkspace: Boolean,
    onToggleFingerprint: () -> Unit,
    onConfirmSas: (LanPairingPhase.ConfirmSas) -> Unit,
    onEnterWorkspace: (LanPeerRecord) -> Unit,
    onCancelWaiting: () -> Unit,
    onRejectSas: () -> Unit,
    onRetryFailed: (blocked: Boolean) -> Unit,
) {
    val c = UIKit.colors
    Column(
        Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 24.dp, vertical = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        when (phase) {
            is LanPairingPhase.Probing -> {
                Column(
                    Modifier.padding(vertical = 56.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    UIKitSpinner(28.dp)
                    UIKitText(phase.label, font = UIKitFonts.headline, color = c.label, align = TextAlign.Center)
                    UIKitText(
                        l10n("正在确认目标电脑可达并核验设备身份…"),
                        font = UIKitFonts.subheadline,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                }
            }

            is LanPairingPhase.WaitingAllow -> {
                Column(
                    Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(vertical = 28.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    UIKitSymbol("ShieldCheck", size = 40.dp, tint = c.green)
                    UIKitText(
                        l10n("请在「{0}」上允许配对", phase.deviceName),
                        font = UIKitFonts.title3,
                        weight = 700,
                        color = c.label,
                        align = TextAlign.Center,
                    )
                    UIKitText(
                        l10n("电脑屏幕上会弹出配对提示，点击「允许配对」后会显示 8 位安全码。"),
                        font = UIKitFonts.subheadline,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                    GlassCapsule(minHeight = 30.dp, horizontal = 12.dp) {
                        UIKitText(phase.endpoint.displayBadgeLabel(), font = UIKitFonts.caption, color = c.secondaryLabel, mono = true)
                    }
                    Spacer(Modifier.height(4.dp))
                    UIKitSpinner(22.dp)
                    GlassButton(
                        title = l10n("取消"),
                        height = 42.dp,
                        onClick = onCancelWaiting,
                    )
                }
            }

            is LanPairingPhase.ConfirmSas -> {
                val formatted = formatLanSasCode(phase.challenge.sasCode)
                Column(
                    Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(vertical = 12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    UIKitSymbol("ShieldCheck", size = 38.dp, tint = c.green)
                    UIKitText(
                        l10n("核对「{0}」的安全码", phase.deviceName),
                        font = UIKitFonts.title3,
                        weight = 700,
                        color = c.label,
                        align = TextAlign.Center,
                    )
                    UIKitText(
                        if (phase.remoteApproved) {
                            l10n("电脑端已确认，核对一致后点击下方按钮即可完成连接。")
                        } else {
                            l10n("请确认电脑与手机显示的 8 位安全码完全一致，并在电脑端点击确认。")
                        },
                        font = UIKitFonts.subheadline,
                        color = if (phase.remoteApproved) c.green else c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .clip(continuousRect(UIKitMetrics.sheetCardCornerRadius))
                            .background(c.sheetCard)
                            .border(0.75.dp, c.separator, continuousRect(UIKitMetrics.sheetCardCornerRadius))
                            .padding(vertical = 18.dp, horizontal = 16.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        UIKitText(
                            formatted,
                            font = UIKitFont(size = 36f, lineHeight = 42f, weight = 700),
                            color = c.label,
                            mono = true,
                        )
                    }

                    // Collapsible key fingerprint disclosure
                    Column(
                        Modifier.fillMaxWidth(),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            Modifier
                                .clip(CircleShape)
                                .pressable(Press.Dim, onClick = onToggleFingerprint)
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            UIKitText(
                                if (showFingerprint) l10n("收起安全指纹") else l10n("查看安全指纹"),
                                font = UIKitFonts.caption,
                                color = c.secondaryLabel,
                            )
                            UIKitSymbol(
                                if (showFingerprint) "ChevronUp" else "ChevronDown",
                                size = 13.dp,
                                tint = c.secondaryLabel,
                            )
                        }
                        AnimatedVisibility(visible = showFingerprint) {
                            UIKitText(
                                phase.challenge.fingerprint,
                                font = UIKitFonts.caption2,
                                color = c.secondaryLabel,
                                mono = true,
                                align = TextAlign.Center,
                            )
                        }
                    }

                    if (phase.confirming) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.padding(vertical = 8.dp),
                        ) {
                            UIKitSpinner(18.dp)
                            UIKitText(
                                if (phase.remoteApproved) l10n("正在建立端到端加密连接…") else l10n("已确认，等待电脑端点击确认…"),
                                font = UIKitFonts.subheadline,
                                color = c.secondaryLabel,
                            )
                        }
                    } else {
                        Column(
                            Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            GlassButton(
                                title = l10n("安全码一致，允许连接"),
                                symbol = "ShieldCheck",
                                prominent = true,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = { onConfirmSas(phase) },
                            )
                            GlassButton(
                                title = l10n("不一致，拒绝"),
                                destructive = true,
                                modifier = Modifier.fillMaxWidth(),
                                onClick = onRejectSas,
                            )
                        }
                    }
                }
            }

            is LanPairingPhase.Connected -> {
                AuthResultCard(
                    title = l10n("已连接「{0}」", phase.record.name),
                    message = l10n("已建立局域网端到端加密连接，进入工作台即可浏览项目、发起对话和查看终端。"),
                    buttonTitle = l10n("进入工作台"),
                    symbol = "CircleCheck",
                    symbolTint = c.green,
                    loading = enteringWorkspace,
                    onAction = { onEnterWorkspace(phase.record) },
                )
            }

            is LanPairingPhase.Failed -> {
                Column(
                    Modifier.widthIn(max = 420.dp).fillMaxWidth().padding(vertical = 36.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    UIKitSymbol(
                        if (phase.blocked) "ShieldAlert" else "WifiOff",
                        size = 40.dp,
                        tint = if (phase.blocked) c.orange else c.red,
                    )
                    UIKitText(
                        phase.title,
                        font = UIKitFonts.title3,
                        weight = 700,
                        color = c.label,
                        align = TextAlign.Center,
                    )
                    UIKitText(
                        phase.message,
                        font = UIKitFonts.subheadline,
                        color = c.secondaryLabel,
                        align = TextAlign.Center,
                    )
                    Spacer(Modifier.height(6.dp))
                    GlassButton(
                        title = if (phase.blocked) l10n("我知道了") else l10n("返回重试"),
                        symbol = if (phase.blocked) null else "RefreshCw",
                        prominent = true,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { onRetryFailed(phase.blocked) },
                    )
                }
            }
        }
    }
}

private fun formatLanSasCode(raw: String): String {
    val clean = raw.replace("-", "")
    return if (clean.length == 8) "${clean.substring(0, 4)}-${clean.substring(4)}" else raw
}

private fun formatLanPlatform(raw: String?): String? = when (raw?.trim()?.lowercase()) {
    "macos", "darwin" -> "macOS"
    "windows", "win32" -> "Windows"
    "linux" -> "Linux"
    null, "" -> null
    else -> raw.trim()
}
