package dev.agentsanywhere.v3.bridge

import dev.agentsanywhere.v3.i18n.l10n

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.util.Base64
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.AppShellAssembly
import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.AAJsonExplicitNulls
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.services.BridgeTransportDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.sync.DevicePathResolver
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Coordinates the `aa.native/3` bidirectional WebView bridge lifecycle (main + modal sheet
 * `BridgeTransportDispatcher` instances backed by `bridgeMainScope` / `bridgeSheetScope` forked
 * under `accountScope`), route projection, native overlay resolution, and device file actions.
 */
internal class AppBridgeCoordinator(
    private val assembly: AppShellAssembly,
    private val ioDispatcher: CoroutineDispatcher,
    private val bridgeDispatcher: CoroutineDispatcher,
) {
    private var mainBridgeDispatcher: BridgeTransportDomain? = null
    private var sheetDispatcher: BridgeTransportDomain? = null
    private var bridgeMainScope: Scope? = null
    private var bridgeSheetScope: Scope? = null
    private var lastMainRouteKey: String? = null

    fun onAccountScopeReset() {
        bridgeMainScope = null
        bridgeSheetScope = null
        mainBridgeDispatcher = null
        sheetDispatcher = null
        lastMainRouteKey = null
    }

    fun cancelAllActiveStreams() {
        mainBridgeDispatcher?.cancelAll(includeTerminals = true)
        sheetDispatcher?.cancelAll(includeTerminals = true)
    }

    fun wireDeviceFileReader() {
        assembly.webPool.setDeviceFileReader { deviceId, path ->
            runCatching {
                val resolvedPath = resolveActiveSessionFilePath(deviceId, path)
                val res = assembly.kernel.tunnels.withDeviceClient(deviceId) { it.fsRead(filePath = resolvedPath) }
                if (res.encoding == "base64") {
                    Base64.decode(res.content, Base64.DEFAULT)
                } else {
                    res.content.toByteArray(Charsets.UTF_8)
                }
            }.getOrNull()
        }
    }

    fun wireMainBridge() {
        mainBridgeDispatcher?.cancelAll(includeTerminals = true)
        bridgeMainScope?.disposeAsync()
        bridgeMainScope = null
        mainBridgeDispatcher = null
        lastMainRouteKey = null
        val boundScope = assembly.kernel.accountScope
        val mainScope = try {
            boundScope.fork("bridge-main", dispatcher = bridgeDispatcher)
        } catch (_: ScopeDisposedException) {
            return
        }
        bridgeMainScope = mainScope
        val dispatcher = BridgeTransportDispatcher(
            bridgeScope = mainScope,
            sendToWeb = { assembly.webPool.main.send(it) },
            tunnelPool = assembly.kernel.tunnels,
            authSession = assembly.kernel.auth,
            registerHttpBlob = { bytes, mime -> assembly.webPool.sharedBlobStore.register(bytes, mime) },
            defaultDeviceId = {
                when (val d = assembly.navigation.destination) {
                    is PrimaryDestination.Conversation -> d.deviceId
                    is PrimaryDestination.Device -> d.deviceId
                    else -> null
                }
            },
            onActiveTerminalsChanged = { active ->
                launchOn(boundScope) {
                    assembly.conversation.mainHasActiveTerminals = active
                    assembly.keepAliveCoordinator.evaluateBackgroundKeepAlive()
                }
            },
        )
        assembly.conversation.mainHasActiveTerminals = false
        mainBridgeDispatcher = dispatcher
        try {
            mainScope.provide(DomainKeys.bridgeTransport, dispatcher)
        } catch (_: ScopeDisposedException) {
            // Bridge scope disposed concurrently; ignore safely.
        }
        assembly.webPool.main.onMessage = { msg -> handleBridgeMessage(assembly.webPool.main, dispatcher, msg) }
        assembly.webPool.main.onReady = { replayCurrentRouteToMain() }
    }

    fun acquireSheetBridge(): NativeWebViewBridge {
        val bridge = assembly.webPool.acquireSheet()
        sheetDispatcher?.cancelAll(includeTerminals = true)
        bridgeSheetScope?.disposeAsync()
        bridgeSheetScope = null
        sheetDispatcher = null
        assembly.conversation.sheetHasActiveTerminals = false
        val boundScope = assembly.kernel.accountScope
        val sheetScope = try {
            boundScope.fork("bridge-sheet", dispatcher = bridgeDispatcher)
        } catch (_: ScopeDisposedException) {
            bridge.onMessage = {}
            return bridge
        }
        bridgeSheetScope = sheetScope
        val dispatcher = BridgeTransportDispatcher(
            bridgeScope = sheetScope,
            sendToWeb = { bridge.send(it) },
            tunnelPool = assembly.kernel.tunnels,
            authSession = assembly.kernel.auth,
            registerHttpBlob = { bytes, mime -> assembly.webPool.sharedBlobStore.register(bytes, mime) },
            defaultDeviceId = {
                assembly.navigation.panelSheet?.deviceId
                    ?: assembly.navigation.deviceSettingsRequest?.deviceId
                    ?: (assembly.navigation.destination as? PrimaryDestination.Conversation)?.deviceId
                    ?: (assembly.navigation.destination as? PrimaryDestination.Device)?.deviceId
            },
            onActiveTerminalsChanged = { active ->
                launchOn(boundScope) {
                    assembly.conversation.sheetHasActiveTerminals = active
                    assembly.keepAliveCoordinator.evaluateBackgroundKeepAlive()
                }
            },
        )
        sheetDispatcher = dispatcher
        try {
            sheetScope.provide(DomainKeys.bridgeTransport, dispatcher)
        } catch (_: ScopeDisposedException) {
            // Bridge scope disposed concurrently; ignore safely.
        }
        bridge.onMessage = { msg -> handleBridgeMessage(bridge, dispatcher, msg) }
        return bridge
    }

    fun closePanelSheet() {
        assembly.navigation.panelSheet = null
        releaseSettingsSheetBridgeIfIdle()
    }

    fun closeComplexWebSheet() {
        assembly.navigation.complexWebSheet = null
        releaseSettingsSheetBridgeIfIdle()
    }

    fun closeDeviceSettingsSheet() {
        val targetDeviceId = assembly.navigation.deviceSettingsRequest?.deviceId
        assembly.navigation.deviceSettingsRequest = null
        releaseSettingsSheetBridgeIfIdle()
        if (targetDeviceId != null && assembly.workspace.devices.any { it.id == targetDeviceId }) {
            launchOn(assembly.kernel.accountScope) { assembly.workspace.refreshDeviceProjects(targetDeviceId) }
        }
    }

    fun releaseSettingsSheetBridgeIfIdle() {
        val nav = assembly.navigation
        if (nav.panelSheet == null && nav.complexWebSheet == null && nav.deviceSettingsRequest == null && !nav.settingsOpen) {
            sheetDispatcher?.cancelAll(includeTerminals = true)
            bridgeSheetScope?.disposeAsync()
            bridgeSheetScope = null
            sheetDispatcher = null
            assembly.conversation.sheetHasActiveTerminals = false
            assembly.webPool.releaseSheet(hasActiveTerminal = false)
            assembly.keepAliveCoordinator.evaluateBackgroundKeepAlive()
        }
    }

    /**
     * Serializes devices with explicit `"color": null` so WebView `MobileEmbedProviders` clears stale cached colors,
     * plus optional `is_lan` / `lan_*` fields so embedded `web-v3` Device pages hide `Previews` and show jump-host info.
     */
    fun devicesJsonForBridge(): JsonElement {
        val elements = assembly.workspace.devices.map { rawDev ->
            val dev = if (DeviceSync.isSharedDevice(rawDev)) {
                rawDev.copy(color = assembly.deviceTopology.resolveDeviceColor(rawDev.id))
            } else {
                rawDev
            }
            val baseObj = AAJsonExplicitNulls.encodeToJsonElement(
                ListDevicesResponseDeviceRecord.serializer(),
                dev,
            ) as? JsonObject
            val meta = assembly.workspace.lanDeviceMeta(dev.id)
            if (baseObj == null || meta == null) {
                baseObj ?: JsonNull
            } else {
                buildJsonObject {
                    for ((k, v) in baseObj) put(k, v)
                    put("is_lan", true)
                    when (meta) {
                        is LanDeviceMeta.Direct -> {
                            val activeEp = meta.runtime.activeEndpoint
                            val epKey = activeEp?.key ?: meta.record.pinnedEndpoint ?: meta.record.lastGoodEndpoint
                            if (epKey != null) put("lan_endpoint", epKey)
                            activeEp?.kind?.let { put("lan_endpoint_kind", it) }
                            meta.record.pinnedEndpoint?.let { put("lan_pinned_endpoint", it) }
                            meta.record.cloudDeviceId?.let { put("lan_cloud_device_id", it) }
                        }
                        is LanDeviceMeta.Relayed -> {
                            meta.entry.activeEndpoint?.let { put("lan_endpoint", it) }
                            meta.entry.activeEndpointKind?.let { put("lan_endpoint_kind", it) }
                            put("lan_relay_host_id", meta.entry.relayHostDeviceId)
                            put("lan_relay_host_name", meta.entry.relayHostName)
                            put("lan_via_cloud", meta.entry.viaCloud)
                            meta.entry.cloudDeviceId?.let { put("lan_cloud_device_id", it) }
                        }
                    }
                }
            }
        }
        return JsonArray(elements)
    }

    fun pairedDeviceIdsForBridge(): List<String> =
        assembly.workspace.devices.filter { assembly.deviceTopology.isDevicePaired(it.id) }.map { it.id }

    fun pushDevicesToActiveWebViews() {
        val dest = assembly.navigation.destination
        if (!assembly.webPool.main.isReady) return
        when (dest) {
            is PrimaryDestination.Device -> {
                val isEnc = assembly.kernel.tunnels.requiresE2ee(dest.deviceId)
                assembly.webPool.main.send(
                    NativeToWebMessage.ChromeRoute(
                        BridgeRoute(
                            kind = "device",
                            deviceId = dest.deviceId,
                            tab = dest.initialTab,
                            encrypted = isEnc,
                            paired = if (isEnc) assembly.deviceTopology.isDevicePaired(dest.deviceId) else null,
                            me = assembly.kernel.auth.currentUser?.label,
                            userId = assembly.kernel.auth.currentUser?.id,
                            devices = devicesJsonForBridge(),
                        ),
                    ),
                )
            }
            is PrimaryDestination.Orches -> {
                assembly.webPool.main.send(
                    NativeToWebMessage.ChromeRoute(
                        BridgeRoute(
                            kind = "orches",
                            me = assembly.kernel.auth.currentUser?.label,
                            userId = assembly.kernel.auth.currentUser?.id,
                            devices = devicesJsonForBridge(),
                            pairedDeviceIds = pairedDeviceIdsForBridge(),
                        ),
                    ),
                )
            }
            is PrimaryDestination.Conversation -> {
                val dev = assembly.workspace.devices.firstOrNull { it.id == dest.deviceId } ?: return
                val shared = DeviceSync.isSharedDevice(dev)
                val ownerName = if (shared) dev.ownerDisplayName else null
                val current = assembly.webPool.main.activeRoute
                if (
                    current != null &&
                    current.kind == "chat" &&
                    current.deviceId == dest.deviceId &&
                    current.sessionId == dest.sessionId &&
                    (current.isShared != shared || current.sharedOwnerName != ownerName)
                ) {
                    val isEnc = assembly.kernel.tunnels.requiresE2ee(dest.deviceId)
                    assembly.webPool.main.syncRouteMetadata(
                        BridgeRoute(
                            kind = "chat",
                            deviceId = dest.deviceId,
                            sessionId = dest.sessionId,
                            encrypted = isEnc,
                            paired = if (isEnc) assembly.deviceTopology.isDevicePaired(dest.deviceId) else null,
                            me = assembly.kernel.auth.currentUser?.label,
                            userId = assembly.kernel.auth.currentUser?.id,
                            isShared = shared,
                            sharedOwnerName = ownerName,
                        ),
                    )
                }
            }
            else -> Unit
        }
    }

    fun panelBridgeRoute(panel: PanelSheetState): BridgeRoute {
        val encrypted = assembly.kernel.tunnels.requiresE2ee(panel.deviceId)
        return BridgeRoute(
            kind = "panel",
            deviceId = panel.deviceId,
            sessionId = panel.sessionId,
            tab = panel.tab,
            path = panel.path,
            slotId = panel.slotId,
            terminalId = panel.terminalId,
            encrypted = encrypted,
            paired = if (encrypted) assembly.deviceTopology.isDevicePaired(panel.deviceId) else null,
            userId = assembly.kernel.auth.currentUser?.id,
        )
    }

    private fun mainRouteKeyFor(dest: PrimaryDestination): String? = when (dest) {
        is PrimaryDestination.NewSession -> null
        is PrimaryDestination.Conversation -> "chat:${dest.deviceId}:${dest.sessionId}"
        is PrimaryDestination.Device -> "device:${dest.deviceId}"
        is PrimaryDestination.Drive -> "drive"
        PrimaryDestination.Orches -> "orches"
    }

    fun navigateMainForDestination(
        dest: PrimaryDestination,
        replayActiveSnapshot: Boolean = false,
        overrideEncrypted: Boolean? = null,
        overridePaired: Boolean? = null,
    ) {
        val nextRouteKey = mainRouteKeyFor(dest)
        if (nextRouteKey != null) {
            if (lastMainRouteKey != null && lastMainRouteKey != nextRouteKey) {
                mainBridgeDispatcher?.resetRouteScope()
            }
            lastMainRouteKey = nextRouteKey
        }
        when (dest) {
            is PrimaryDestination.NewSession -> Unit
            is PrimaryDestination.Conversation -> {
                val isEnc = overrideEncrypted ?: assembly.kernel.tunnels.requiresE2ee(dest.deviceId)
                val dev = assembly.workspace.devices.firstOrNull { it.id == dest.deviceId }
                val shared: Boolean? = dev?.let(DeviceSync::isSharedDevice)
                assembly.webPool.main.navigate(
                    BridgeRoute(
                        kind = "chat",
                        deviceId = dest.deviceId,
                        sessionId = dest.sessionId,
                        encrypted = isEnc,
                        paired = overridePaired ?: if (isEnc) assembly.deviceTopology.isDevicePaired(dest.deviceId) else null,
                        me = assembly.kernel.auth.currentUser?.label,
                        userId = assembly.kernel.auth.currentUser?.id,
                        isShared = shared,
                        sharedOwnerName = if (shared == true) dev.ownerDisplayName else null,
                    ),
                )
                if (replayActiveSnapshot) {
                    assembly.conversation.activeSnapshotRaw?.let { snap ->
                        assembly.webPool.main.send(NativeToWebMessage.AapSnapshot(dest.deviceId, dest.sessionId, snap))
                    }
                }
            }
            is PrimaryDestination.Device -> {
                val isEnc = overrideEncrypted ?: assembly.kernel.tunnels.requiresE2ee(dest.deviceId)
                assembly.webPool.main.navigate(
                    BridgeRoute(
                        kind = "device",
                        deviceId = dest.deviceId,
                        tab = dest.initialTab,
                        encrypted = isEnc,
                        paired = overridePaired ?: if (isEnc) assembly.deviceTopology.isDevicePaired(dest.deviceId) else null,
                        me = assembly.kernel.auth.currentUser?.label,
                        userId = assembly.kernel.auth.currentUser?.id,
                        devices = devicesJsonForBridge(),
                    ),
                )
            }
            is PrimaryDestination.Drive -> {
                assembly.webPool.main.navigate(
                    BridgeRoute(
                        kind = "drive",
                        path = dest.path,
                        me = assembly.kernel.auth.currentUser?.label,
                        userId = assembly.kernel.auth.currentUser?.id,
                    ),
                )
            }
            PrimaryDestination.Orches -> {
                assembly.webPool.main.navigate(
                    BridgeRoute(
                        kind = "orches",
                        me = assembly.kernel.auth.currentUser?.label,
                        userId = assembly.kernel.auth.currentUser?.id,
                        devices = devicesJsonForBridge(),
                        pairedDeviceIds = pairedDeviceIdsForBridge(),
                    ),
                )
            }
        }
    }

    fun replayCurrentRouteToMain() =
        navigateMainForDestination(assembly.navigation.destination, replayActiveSnapshot = true)

    private fun handleBridgeMessage(
        bridge: NativeWebViewBridge,
        dispatcher: BridgeTransportDomain,
        msg: WebToNativeMessage,
    ) {
        if (msg is WebToNativeMessage.RpcUnary &&
            msg.service == "aa.v3.Agents" &&
            msg.method in USAGE_INVALIDATING_AGENT_METHODS
        ) {
            val agentId = (msg.payload as? JsonObject)?.get("agent_id")?.let { (it as? JsonPrimitive)?.content }
            if (!agentId.isNullOrBlank()) {
                assembly.kernel.subscriptionUsageStore.invalidate(msg.deviceId, agentId)
            } else {
                assembly.kernel.subscriptionUsageStore.invalidateDevice(msg.deviceId)
            }
        }
        if (dispatcher.handle(msg)) return

        val nav = assembly.navigation
        when (msg) {
            is WebToNativeMessage.Copy -> {
                copyToClipboard(msg.text)
                nav.showToast(l10n("已复制"))
            }
            is WebToNativeMessage.UiToast -> nav.showToast(msg.message, msg.tone)
            is WebToNativeMessage.UiConfirm -> {
                nav.activeOverlay = ActiveNativeOverlay.Confirm(
                    reqId = msg.reqId,
                    bridge = bridge,
                    title = msg.title,
                    message = msg.message,
                    confirmLabel = msg.confirmLabel,
                    cancelLabel = msg.cancelLabel,
                    destructive = msg.destructive,
                    anchor = msg.anchor,
                )
            }
            is WebToNativeMessage.UiMenu -> {
                nav.activeOverlay = ActiveNativeOverlay.Menu(
                    reqId = msg.reqId,
                    bridge = bridge,
                    title = msg.title,
                    options = msg.options,
                    anchor = msg.anchor,
                )
            }
            is WebToNativeMessage.UiPrompt -> {
                nav.activeOverlay = ActiveNativeOverlay.Prompt(
                    reqId = msg.reqId,
                    bridge = bridge,
                    title = msg.title,
                    message = msg.message,
                    placeholder = msg.placeholder,
                    initialValue = msg.initialValue,
                    confirmLabel = msg.confirmLabel,
                )
            }
            is WebToNativeMessage.UiImageViewer -> {
                val resolvedDeviceId = msg.deviceId
                    ?: nav.panelSheet?.deviceId
                    ?: (nav.destination as? PrimaryDestination.Conversation)?.deviceId
                    ?: (nav.destination as? PrimaryDestination.Device)?.deviceId
                    ?: nav.deviceSettingsRequest?.deviceId
                nav.activeOverlay = ActiveNativeOverlay.ImageViewer(
                    title = msg.title,
                    dataBase64 = msg.dataBase64,
                    path = msg.path,
                    deviceId = resolvedDeviceId,
                )
            }
            is WebToNativeMessage.AapLoadOlder -> {
                val boundScope = assembly.kernel.accountScope
                launchOn(boundScope) {
                    try {
                        val slice = assembly.kernel.tunnels.withAapSessions(msg.deviceId) {
                            it.getTimelineRaw(
                                sessionId = msg.sessionId,
                                beforeTurnSeq = msg.beforeTurnSeq,
                                epoch = msg.epoch,
                            )
                        }
                        if (boundScope.isDisposed) return@launchOn
                        val liveConv = nav.destination as? PrimaryDestination.Conversation
                        if (liveConv?.deviceId == msg.deviceId && liveConv.sessionId == msg.sessionId) {
                            (slice as? JsonObject)?.get("has_more")?.bool?.let { assembly.conversation.activeHasMore = it }
                        }
                        bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, slice))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: Throwable) {
                        if (boundScope.isDisposed) return@launchOn
                        // Release WebView's `loadingOlder` spinner on error / epoch_mismatch
                        // while preserving the last known `has_more` state instead of forcing `true`.
                        val fallback = buildJsonObject {
                            put("epoch", msg.epoch.orEmpty())
                            put("turns", JsonArray(emptyList()))
                            put("has_more", assembly.conversation.activeHasMore)
                        }
                        bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, fallback))
                        nav.showToast(err.message ?: l10n("加载历史消息失败"), "danger")
                    }
                }
            }
            is WebToNativeMessage.AapInteract -> assembly.conversationActions.respondInteraction(msg.interactionId, msg.actionId, msg.input)
            is WebToNativeMessage.AapOpenSlot -> nav.openPanelSheet(tab = "subagent", slotId = msg.slotId)
            is WebToNativeMessage.NavOpenPanel -> {
                if (nav.settingsOpen && nav.onSettingsWebNav?.invoke(msg.tab, msg.path, msg.slotId) == true) {
                    // Handled inside SettingsSheet's native nav stack (Model Gateway editor / Sync PIN).
                } else if (nav.deviceSettingsRequest != null && nav.onDeviceSettingsWebNav?.invoke(msg.tab) == true) {
                    // Handled inside DeviceSettingsSheet (remote device sign-out confirmation).
                } else if (msg.tab == "close") {
                    if (nav.deviceSettingsRequest != null) {
                        closeDeviceSettingsSheet()
                    } else {
                        closePanelSheet()
                    }
                } else {
                    nav.openPanelSheet(msg.tab, msg.path, msg.slotId, msg.terminalId)
                }
            }
            is WebToNativeMessage.NavOpenFile -> {
                val resolvedPath = resolveActiveSessionFilePath(msg.deviceId, msg.path)
                val lower = resolvedPath.lowercase()
                if (lower.endsWith(".pdf") || lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
                    openBinaryFileExternally(msg.deviceId, resolvedPath)
                } else {
                    nav.openPanelSheet(tab = "file", path = resolvedPath)
                }
            }
            is WebToNativeMessage.NavDownloadFile -> {
                downloadAndShareDeviceFile(msg.deviceId, msg.path, msg.filename)
            }
            is WebToNativeMessage.NavOpenSession -> {
                nav.panelSheet = null
                nav.complexWebSheet = null
                nav.openConversation(msg.deviceId, msg.sessionId)
            }
            is WebToNativeMessage.NavOpenNewSession -> {
                nav.panelSheet = null
                nav.complexWebSheet = null
                nav.openNewConversation(msg.deviceId, msg.agentId, msg.cwd)
            }
            is WebToNativeMessage.NavOpenDeviceSettings -> {
                nav.panelSheet = null
                nav.complexWebSheet = null
                nav.openDeviceSettings(msg.deviceId, DeviceSettingsSection.fromWire(msg.section))
            }
            is WebToNativeMessage.NavPairDevice -> {
                nav.panelSheet = null
                nav.complexWebSheet = null
                nav.sasPairingSheet = SasPairingUiState.Ready(msg.deviceId, assembly.deviceTopology.resolveDeviceName(msg.deviceId))
            }
            is WebToNativeMessage.NavExportContext -> {
                val active = nav.destination as? PrimaryDestination.Conversation
                if (active != null && active.deviceId == msg.deviceId && active.sessionId == msg.sessionId) {
                    nav.panelSheet = null
                    nav.complexWebSheet = null
                    nav.exportContextOpen = true
                }
            }
            is WebToNativeMessage.NavOpenRoute -> handleNavOpenRoute(msg)
            is WebToNativeMessage.NavOpenSheet -> {
                val route = BridgeRoute(
                    kind = "sheet",
                    deviceId = msg.deviceId,
                    sessionId = msg.sessionId,
                    tab = msg.tab ?: msg.kind,
                    path = msg.path,
                    userId = assembly.kernel.auth.currentUser?.id,
                )
                nav.complexWebSheet = ComplexWebSheetState(
                    kind = msg.kind,
                    title = msg.title ?: msg.kind,
                    route = route,
                )
            }
            is WebToNativeMessage.NavOpenPreview -> CustomTabsLauncher.open(assembly.app, msg.url)
            is WebToNativeMessage.NavOpenLink -> CustomTabsLauncher.open(assembly.app, msg.url)
            is WebToNativeMessage.NavOpenDrive -> {
                if (!assembly.workspace.isSignedInCloud) {
                    nav.showToast(l10n("云盘需要登录云端账号后使用。"), "info")
                } else {
                    nav.panelSheet = null
                    nav.complexWebSheet = null
                    nav.openDrive(msg.refOrPath)
                }
            }
            else -> Unit
        }
    }

    private fun handleNavOpenRoute(msg: WebToNativeMessage.NavOpenRoute) {
        val nav = assembly.navigation
        when (msg.kind) {
            "device" -> {
                val devId = msg.deviceId?.takeIf { it.isNotBlank() } ?: return
                nav.panelSheet = null
                nav.complexWebSheet = null
                val settingsSection = DeviceSettingsSection.fromWire(msg.section)
                if (settingsSection != null) {
                    nav.openDeviceSettings(devId, settingsSection)
                    return
                }
                val normalizedTab = msg.tab?.trim()?.lowercase()
                val validTab = when (normalizedTab) {
                    "overview", "conversations", "terminals", "files", "previews", "logs" -> normalizedTab
                    "sessions" -> "conversations"
                    else -> null
                }
                nav.openDevice(devId, tab = validTab)
            }
            "orches" -> {
                nav.panelSheet = null
                nav.complexWebSheet = null
                nav.openOrches()
            }
            "settings" -> {
                nav.panelSheet = null
                nav.complexWebSheet = null
                nav.pendingSettingsSection = msg.section
                nav.settingsOpen = true
            }
            "help" -> CustomTabsLauncher.open(assembly.app, assembly.workspace.resolveHelpCenterUrl(msg.slug))
            else -> Unit
        }
    }

    fun copyToClipboard(text: String) {
        val cm = assembly.app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText(AppChannelConfig.current.appName, text))
    }

    private fun openBinaryFileExternally(deviceId: String, path: String) {
        val resolvedPath = resolveActiveSessionFilePath(deviceId, path)
        val boundScope = assembly.kernel.accountScope
        launchOn(boundScope) {
            try {
                val res = assembly.kernel.tunnels.withDeviceClient(deviceId) { it.fsRead(filePath = resolvedPath) }
                if (boundScope.isDisposed) return@launchOn
                val bytes = if (res.encoding == "base64") {
                    Base64.decode(res.content, Base64.DEFAULT)
                } else {
                    res.content.toByteArray(Charsets.UTF_8)
                }
                val fileName = resolvedPath.substringAfterLast('/').substringAfterLast('\\').ifBlank { "file" }
                val mime = when {
                    fileName.endsWith(".pdf", true) -> "application/pdf"
                    fileName.endsWith(".docx", true) -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                    fileName.endsWith(".xlsx", true) -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    else -> "*/*"
                }
                val file = withContext(ioDispatcher) { FileIntentLauncher.writePreviewFile(assembly.app, fileName, bytes) }
                if (!boundScope.isDisposed && !FileIntentLauncher.openWithSystemViewer(assembly.app, file, mime)) {
                    assembly.navigation.showToast(l10n("未找到可打开该文件的应用"), "warning")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (!boundScope.isDisposed) {
                    assembly.navigation.showToast(err.message ?: l10n("无法预览文件"), "danger")
                }
            }
        }
    }

    private fun downloadAndShareDeviceFile(deviceId: String, path: String, suggestedFilename: String? = null) {
        val resolvedPath = resolveActiveSessionFilePath(deviceId, path).trim()
        if (resolvedPath.isEmpty()) return
        assembly.navigation.showToast(l10n("正在下载文件…"), "info")
        val boundScope = assembly.kernel.accountScope
        launchOn(boundScope) {
            try {
                FileIntentLauncher.downloadAndShare(
                    context = assembly.app,
                    displayName = FileIntentLauncher.sanitizeDownloadFileName(suggestedFilename, resolvedPath),
                    readChunk = { offset, maxBytes ->
                        assembly.kernel.tunnels.withDeviceClient(deviceId) {
                            it.fsRead(filePath = resolvedPath, maxBytes = maxBytes, offsetBytes = offset)
                        }
                    },
                    onOversize = { assembly.navigation.showToast(l10n("文件超过 10 MB，请使用「转存到云盘」下载。"), "warning") },
                    onShareFailed = { assembly.navigation.showToast(l10n("未能打开系统分享面板"), "warning") },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (!boundScope.isDisposed) {
                    assembly.navigation.showToast(err.message ?: l10n("文件下载失败"), "danger")
                }
            }
        }
    }

    fun resolveConfirmOverlay(confirmed: Boolean) {
        val ov = assembly.navigation.activeOverlay as? ActiveNativeOverlay.Confirm ?: return
        assembly.navigation.activeOverlay = null
        ov.bridge.send(NativeToWebMessage.UiResult(ov.reqId, buildJsonObject { put("confirmed", confirmed) }))
    }

    fun resolveMenuOverlay(selectedId: String?) {
        val ov = assembly.navigation.activeOverlay as? ActiveNativeOverlay.Menu ?: return
        assembly.navigation.activeOverlay = null
        ov.bridge.send(
            NativeToWebMessage.UiResult(
                ov.reqId,
                buildJsonObject {
                    if (selectedId != null) put("selected_id", selectedId) else put("selected_id", JsonNull)
                },
            ),
        )
    }

    fun resolvePromptOverlay(value: String?) {
        val ov = assembly.navigation.activeOverlay as? ActiveNativeOverlay.Prompt ?: return
        assembly.navigation.activeOverlay = null
        ov.bridge.send(
            NativeToWebMessage.UiResult(
                ov.reqId,
                buildJsonObject {
                    if (value != null) {
                        put("cancelled", false)
                        put("value", value)
                    } else {
                        put("cancelled", true)
                    }
                },
            ),
        )
    }

    fun chromePrefsPayload(): Map<String, JsonElement> = mapOf(
        "detail" to JsonPrimitive(assembly.settings.chatDetail),
        "subagent_detail" to JsonPrimitive(assembly.settings.subagentDetail),
        "send_while_running" to JsonPrimitive(assembly.settings.sendWhileRunning),
    )

    fun broadcastChromePrefs() {
        val msg = NativeToWebMessage.ChromePrefs(chromePrefsPayload())
        assembly.webPool.main.send(msg)
        assembly.webPool.sheetIfCreated?.send(msg)
    }

    private fun activeSessionCwdFor(deviceId: String): String? {
        val conv = assembly.navigation.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            assembly.conversation.activeSession?.cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            assembly.workspace.mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == conv.sessionId }
                ?.cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return null
    }

    private fun resolveActiveSessionFilePath(deviceId: String, rawPath: String): String {
        val resolved = DevicePathResolver.resolveDevicePath(
            rawPath = rawPath,
            cwd = activeSessionCwdFor(deviceId),
        )
        return resolved.ifBlank { rawPath }
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit) {
        if (scope.isDisposed) return
        try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            // Scope disposed concurrently; ignore safely.
        }
    }

    companion object {
        private val USAGE_INVALIDATING_AGENT_METHODS = setOf(
            "set_provider",
            "remove_provider",
            "switch_provider",
            "apply_agent_config",
            "restore_agent_config",
            "sign_out",
            "save_provider",
            "use_official_login",
            "set_active_provider",
            "update_settings",
        )
    }
}
