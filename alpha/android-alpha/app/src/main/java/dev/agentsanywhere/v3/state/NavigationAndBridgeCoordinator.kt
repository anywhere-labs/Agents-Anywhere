package dev.agentsanywhere.v3.state

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.util.Base64
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.DeviceSettingsSection
import dev.agentsanywhere.v3.NewSessionPrefill
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.ToastBanner
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.UnifiedDeviceReconciler
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.sync.DevicePathResolver
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import dev.anywherelabs.uikit.MenuRequest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Owns primary navigation destinations, modal sheet / overlay / toast UI state,
 * persistent Main & Sheet WebView bridge dispatchers (`aa.native/3`), and native
 * WebView-initiated file/overlay/clipboard actions.
 */
@Stable
class NavigationAndBridgeCoordinator(
    private val app: Application,
    private val webPool: WebViewPool,
    private val auth: AuthSession,
    private val scope: CoroutineScope,
    private val bridgeScope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val isSignedInCloud: Boolean
        val tunnelPool: DeviceTunnelPool
        val subscriptionUsageStore: SubscriptionUsageStore
        val devices: List<ListDevicesResponseDeviceRecord>
        val activeSession: AapSession?
        val activeSnapshotRaw: JsonElement?
        val mergeState: SessionMergeState
        fun lanDeviceMeta(deviceId: String): LanDeviceMeta?
        fun resolveDeviceColor(deviceId: String): String?
        fun resolveDeviceName(deviceId: String): String
        fun isDevicePaired(deviceId: String): Boolean
        fun resolveHelpCenterUrl(slug: String? = null): String
        fun onActivateEncryptedDevice(deviceId: String)
        fun onRecordSessionOpened(deviceId: String, sessionId: String)
        fun onMarkSessionReadOnOpen(deviceId: String, sessionId: String)
        fun onOpenOrReconnectConversationWatch(deviceId: String, sessionId: String)
        fun onStopConversationWatch(clearState: Boolean)
        fun onPublishPushRuntimeSnapshot()
        fun onSyncLiveUpdateFromMerged()
        fun onEvaluateBackgroundKeepAlive()
        suspend fun onRefreshDeviceProjects(deviceId: String)
        fun onLoadOlderTimeline(bridge: NativeWebViewBridge, msg: WebToNativeMessage.AapLoadOlder)
        fun onRespondInteraction(interactionId: String, actionId: String, input: JsonElement?)
        fun onOpenSasPairingReady(deviceId: String, deviceName: String)
        fun onRecordFeatureUsed(feature: String)
    }

    var destination by mutableStateOf<PrimaryDestination>(PrimaryDestination.NewSession())
        private set
    var drawerOpen by mutableStateOf(false)
    var splitSidebarOpen by mutableStateOf(true)
    var mainHasActiveTerminals by mutableStateOf(false)
        private set
    var sheetHasActiveTerminals by mutableStateOf(false)
        private set

    // Native sheets & overlays
    var panelSheet by mutableStateOf<PanelSheetState?>(null)
    var complexWebSheet by mutableStateOf<ComplexWebSheetState?>(null)
    var deviceSettingsRequest by mutableStateOf<DeviceSettingsRequest?>(null)
    var settingsOpen by mutableStateOf(false)
    /** Optional target section when opening Settings via an `aa://settings/<section>` navigation link. */
    var pendingSettingsSection by mutableStateOf<String?>(null)
    /** Active `SettingsSheet` navigation handler for embedded Model Gateway / Sync PIN routes. */
    var onSettingsWebNav: ((tab: String, path: String?, slotId: String?) -> Boolean)? = null
    /** Active `DeviceSettingsSheet` navigation handler for embedded General actions (e.g. remote device sign-out). */
    var onDeviceSettingsWebNav: ((tab: String) -> Boolean)? = null
    var newConversationOpen by mutableStateOf(false)
    var newSessionPrefill by mutableStateOf(NewSessionPrefill())
    var sessionDetailsOpen by mutableStateOf(false)
    var exportContextOpen by mutableStateOf(false)
    var renameSessionPrompt by mutableStateOf<Triple<String, String, String>?>(null) // (deviceId, sessionId, currentTitle)
    var activeMenu by mutableStateOf<MenuRequest?>(null)
    var activeOverlay by mutableStateOf<ActiveNativeOverlay?>(null)
    var toast by mutableStateOf<ToastBanner?>(null)

    private var mainDispatcher: BridgeTransportDispatcher? = null
    private var sheetDispatcher: BridgeTransportDispatcher? = null

    fun activeSessionCwdFor(deviceId: String): String? {
        val conv = destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            host.activeSession?.cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            host.mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == conv.sessionId }
                ?.cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return null
    }

    fun resolveActiveSessionFilePath(deviceId: String, rawPath: String): String {
        val resolved = DevicePathResolver.resolveDevicePath(
            rawPath = rawPath,
            cwd = activeSessionCwdFor(deviceId),
        )
        return resolved.ifBlank { rawPath }
    }

    fun wireDeviceFileReader() {
        webPool.setDeviceFileReader { deviceId, path ->
            runCatching {
                val resolvedPath = resolveActiveSessionFilePath(deviceId, path)
                val res = host.tunnelPool.withDeviceClient(deviceId) { it.fsRead(filePath = resolvedPath) }
                if (res.encoding == "base64") {
                    Base64.decode(res.content, Base64.DEFAULT)
                } else {
                    res.content.toByteArray(Charsets.UTF_8)
                }
            }.getOrNull()
        }
    }

    fun wireMainBridge() {
        mainDispatcher?.cancelAllStreams()
        val dispatcher = BridgeTransportDispatcher(
            scope = bridgeScope,
            sendToWeb = { webPool.main.send(it) },
            tunnelPool = host.tunnelPool,
            authSession = auth,
            registerHttpBlob = { bytes, mime -> webPool.sharedBlobStore.register(bytes, mime) },
            defaultDeviceId = {
                when (val d = destination) {
                    is PrimaryDestination.Conversation -> d.deviceId
                    is PrimaryDestination.Device -> d.deviceId
                    else -> null
                }
            },
            onActiveTerminalsChanged = { active ->
                scope.launch {
                    mainHasActiveTerminals = active
                    host.onEvaluateBackgroundKeepAlive()
                }
            },
        )
        mainHasActiveTerminals = false
        mainDispatcher = dispatcher
        webPool.main.onMessage = { msg -> handleBridgeMessage(webPool.main, dispatcher, msg) }
        webPool.main.onReady = { replayCurrentRouteToMain() }
    }

    fun acquireSheetBridge(): NativeWebViewBridge {
        val bridge = webPool.acquireSheet()
        sheetDispatcher?.cancelAllStreams()
        sheetHasActiveTerminals = false
        val dispatcher = BridgeTransportDispatcher(
            scope = bridgeScope,
            sendToWeb = { bridge.send(it) },
            tunnelPool = host.tunnelPool,
            authSession = auth,
            registerHttpBlob = { bytes, mime -> webPool.sharedBlobStore.register(bytes, mime) },
            defaultDeviceId = {
                panelSheet?.deviceId
                    ?: deviceSettingsRequest?.deviceId
                    ?: (destination as? PrimaryDestination.Conversation)?.deviceId
                    ?: (destination as? PrimaryDestination.Device)?.deviceId
            },
            onActiveTerminalsChanged = { active ->
                scope.launch {
                    sheetHasActiveTerminals = active
                    host.onEvaluateBackgroundKeepAlive()
                }
            },
        )
        sheetDispatcher = dispatcher
        bridge.onMessage = { msg -> handleBridgeMessage(bridge, dispatcher, msg) }
        return bridge
    }

    fun cancelAllBridgeStreams() {
        mainDispatcher?.cancelAllStreams()
        sheetDispatcher?.cancelAllStreams()
    }

    fun resetForSignedOut() {
        mainHasActiveTerminals = false
        sheetHasActiveTerminals = false
        cancelAllBridgeStreams()
        destination = PrimaryDestination.NewSession()
    }

    fun broadcastChromePrefs(payload: Map<String, JsonElement>) {
        val msg = NativeToWebMessage.ChromePrefs(payload)
        webPool.main.send(msg)
        webPool.sheetIfCreated?.send(msg)
    }

    fun closePanelSheet() {
        panelSheet = null
        if (complexWebSheet == null && deviceSettingsRequest == null && !settingsOpen) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            sheetHasActiveTerminals = false
            webPool.releaseSheet(hasActiveTerminal = false)
            host.onEvaluateBackgroundKeepAlive()
        }
    }

    fun closeComplexWebSheet() {
        complexWebSheet = null
        if (panelSheet == null && deviceSettingsRequest == null && !settingsOpen) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            sheetHasActiveTerminals = false
            webPool.releaseSheet(hasActiveTerminal = false)
            host.onEvaluateBackgroundKeepAlive()
        }
    }

    fun closeDeviceSettingsSheet() {
        val targetDeviceId = deviceSettingsRequest?.deviceId
        deviceSettingsRequest = null
        if (panelSheet == null && complexWebSheet == null && !settingsOpen) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            sheetHasActiveTerminals = false
            webPool.releaseSheet(hasActiveTerminal = false)
            host.onEvaluateBackgroundKeepAlive()
        }
        if (targetDeviceId != null && host.devices.any { it.id == targetDeviceId }) {
            scope.launch { host.onRefreshDeviceProjects(targetDeviceId) }
        }
    }

    fun releaseSettingsSheetBridgeIfIdle() {
        if (panelSheet == null && complexWebSheet == null && deviceSettingsRequest == null && !settingsOpen) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            sheetHasActiveTerminals = false
            webPool.releaseSheet(hasActiveTerminal = false)
            host.onEvaluateBackgroundKeepAlive()
        }
    }

    fun clearSheetsAndDrawerForLanExit() {
        settingsOpen = false
        deviceSettingsRequest = null
        panelSheet = null
        complexWebSheet = null
        drawerOpen = false
    }

    fun resetDestinationToNewSession(deviceId: String? = null) {
        destination = PrimaryDestination.NewSession(deviceId)
    }

    fun setDestinationDirect(next: PrimaryDestination) {
        destination = next
    }

    // ── Bridge Device Payload & Route Replay ──

    fun devicesJsonForBridge(): JsonElement =
        UnifiedDeviceReconciler.buildDevicesBridgeJson(
            devices = host.devices,
            resolveEffectiveColor = host::resolveDeviceColor,
            lanMetaForDevice = host::lanDeviceMeta,
        )

    private fun pairedDeviceIdsForBridge(): List<String> =
        host.devices.filter { host.isDevicePaired(it.id) }.map { it.id }

    fun pushDevicesToActiveWebViews() {
        val dest = destination
        if (!webPool.main.isReady) return
        when (dest) {
            is PrimaryDestination.Device -> {
                val isEnc = host.tunnelPool.requiresE2ee(dest.deviceId)
                webPool.main.send(
                    NativeToWebMessage.ChromeRoute(
                        BridgeRoute(
                            kind = "device",
                            deviceId = dest.deviceId,
                            tab = dest.initialTab,
                            encrypted = isEnc,
                            paired = if (isEnc) host.isDevicePaired(dest.deviceId) else null,
                            me = auth.currentUser?.label,
                            userId = auth.currentUser?.id,
                            devices = devicesJsonForBridge(),
                        ),
                    ),
                )
            }
            is PrimaryDestination.Orches -> {
                webPool.main.send(
                    NativeToWebMessage.ChromeRoute(
                        BridgeRoute(
                            kind = "orches",
                            me = auth.currentUser?.label,
                            userId = auth.currentUser?.id,
                            devices = devicesJsonForBridge(),
                            pairedDeviceIds = pairedDeviceIdsForBridge(),
                        ),
                    ),
                )
            }
            is PrimaryDestination.Conversation -> {
                val dev = host.devices.firstOrNull { it.id == dest.deviceId } ?: return
                val shared = DeviceSync.isSharedDevice(dev)
                val ownerName = if (shared) dev.ownerDisplayName else null
                val current = webPool.main.activeRoute
                if (
                    current != null &&
                    current.kind == "chat" &&
                    current.deviceId == dest.deviceId &&
                    current.sessionId == dest.sessionId &&
                    (current.isShared != shared || current.sharedOwnerName != ownerName)
                ) {
                    val isEnc = host.tunnelPool.requiresE2ee(dest.deviceId)
                    webPool.main.syncRouteMetadata(
                        BridgeRoute(
                            kind = "chat",
                            deviceId = dest.deviceId,
                            sessionId = dest.sessionId,
                            encrypted = isEnc,
                            paired = if (isEnc) host.isDevicePaired(dest.deviceId) else null,
                            me = auth.currentUser?.label,
                            userId = auth.currentUser?.id,
                            isShared = shared,
                            sharedOwnerName = ownerName,
                        ),
                    )
                }
            }
            else -> Unit
        }
    }

    fun replayCurrentRouteToMain() {
        when (val d = destination) {
            is PrimaryDestination.NewSession -> Unit
            is PrimaryDestination.Conversation -> {
                val isEnc = host.tunnelPool.requiresE2ee(d.deviceId)
                val dev = host.devices.firstOrNull { it.id == d.deviceId }
                val shared: Boolean? = dev?.let(DeviceSync::isSharedDevice)
                webPool.main.navigate(
                    BridgeRoute(
                        kind = "chat",
                        deviceId = d.deviceId,
                        sessionId = d.sessionId,
                        encrypted = isEnc,
                        paired = if (isEnc) host.isDevicePaired(d.deviceId) else null,
                        me = auth.currentUser?.label,
                        userId = auth.currentUser?.id,
                        isShared = shared,
                        sharedOwnerName = if (shared == true) dev.ownerDisplayName else null,
                    ),
                )
                host.activeSnapshotRaw?.let { snap ->
                    webPool.main.send(NativeToWebMessage.AapSnapshot(d.deviceId, d.sessionId, snap))
                }
            }
            is PrimaryDestination.Device -> {
                val isEnc = host.tunnelPool.requiresE2ee(d.deviceId)
                webPool.main.navigate(
                    BridgeRoute(
                        kind = "device",
                        deviceId = d.deviceId,
                        tab = d.initialTab,
                        encrypted = isEnc,
                        paired = if (isEnc) host.isDevicePaired(d.deviceId) else null,
                        userId = auth.currentUser?.id,
                        devices = devicesJsonForBridge(),
                    ),
                )
            }
            is PrimaryDestination.Drive -> {
                webPool.main.navigate(BridgeRoute(kind = "drive", path = d.path, userId = auth.currentUser?.id))
            }
            PrimaryDestination.Orches -> {
                webPool.main.navigate(
                    BridgeRoute(
                        kind = "orches",
                        me = auth.currentUser?.label,
                        userId = auth.currentUser?.id,
                        devices = devicesJsonForBridge(),
                        pairedDeviceIds = pairedDeviceIdsForBridge(),
                    ),
                )
            }
        }
    }

    // ── Primary Navigation Actions ──

    fun openConversation(deviceId: String, sessionId: String) {
        activeMenu = null
        drawerOpen = false
        host.onRecordSessionOpened(deviceId, sessionId)
        host.onActivateEncryptedDevice(deviceId)
        destination = PrimaryDestination.Conversation(deviceId, sessionId)
        host.onPublishPushRuntimeSnapshot()
        host.onSyncLiveUpdateFromMerged()
        host.onMarkSessionReadOnOpen(deviceId, sessionId)

        val isEncrypted = host.tunnelPool.requiresE2ee(deviceId)
        val dev = host.devices.firstOrNull { it.id == deviceId }
        val shared: Boolean? = dev?.let(DeviceSync::isSharedDevice)
        webPool.main.navigate(
            BridgeRoute(
                kind = "chat",
                deviceId = deviceId,
                sessionId = sessionId,
                encrypted = isEncrypted,
                paired = if (isEncrypted) host.isDevicePaired(deviceId) else null,
                me = auth.currentUser?.label,
                userId = auth.currentUser?.id,
                isShared = shared,
                sharedOwnerName = if (shared == true) dev.ownerDisplayName else null,
            ),
        )
        if (!host.isDebugDemoActive) {
            host.onOpenOrReconnectConversationWatch(deviceId, sessionId)
        }
    }

    fun openDevice(deviceId: String, tab: String? = null, closeDrawer: Boolean = true) {
        activeMenu = null
        if (closeDrawer) drawerOpen = false
        host.onStopConversationWatch(true)
        val device = host.devices.firstOrNull { it.id == deviceId }
        val isEncrypted = (device?.modeHint == "encrypted") || host.tunnelPool.requiresE2ee(deviceId)
        val paired = if (isEncrypted) host.isDevicePaired(deviceId) else null
        if (paired != false) {
            host.onActivateEncryptedDevice(deviceId)
        }
        destination = PrimaryDestination.Device(deviceId, tab)
        if (!host.isDebugDemoActive) {
            when (tab?.trim()?.lowercase()) {
                "terminals" -> host.onRecordFeatureUsed("terminal")
                "files" -> host.onRecordFeatureUsed("files")
                "previews" -> host.onRecordFeatureUsed("port_preview")
            }
        }
        host.onPublishPushRuntimeSnapshot()
        webPool.main.navigate(
            BridgeRoute(
                kind = "device",
                deviceId = deviceId,
                tab = tab,
                encrypted = isEncrypted,
                paired = paired,
                me = auth.currentUser?.label,
                userId = auth.currentUser?.id,
                devices = devicesJsonForBridge(),
            ),
        )
    }

    fun openDrive(path: String = "/") {
        if (!host.isSignedInCloud) return
        activeMenu = null
        drawerOpen = false
        host.onStopConversationWatch(true)
        destination = PrimaryDestination.Drive(path)
        webPool.main.navigate(
            BridgeRoute(
                kind = "drive",
                path = path,
                me = auth.currentUser?.label,
                userId = auth.currentUser?.id,
            ),
        )
    }

    fun openOrches() {
        activeMenu = null
        drawerOpen = false
        host.onStopConversationWatch(true)
        destination = PrimaryDestination.Orches
        if (!host.isDebugDemoActive) host.onRecordFeatureUsed("orches_cloud")
        webPool.main.navigate(
            BridgeRoute(
                kind = "orches",
                me = auth.currentUser?.label,
                userId = auth.currentUser?.id,
                devices = devicesJsonForBridge(),
                pairedDeviceIds = pairedDeviceIdsForBridge(),
            ),
        )
    }

    fun openNewConversation(deviceId: String? = null, agentId: String? = null, cwd: String? = null) {
        activeMenu = null
        drawerOpen = false
        host.onStopConversationWatch(true)
        newSessionPrefill = NewSessionPrefill(deviceId, agentId, cwd)
        destination = PrimaryDestination.NewSession(deviceId, agentId, cwd)
    }

    fun openDeviceSettings(deviceId: String, section: DeviceSettingsSection? = null) {
        activeMenu = null
        // Keep the sidebar drawer open behind the modal sheet (1:1 iOS `SidebarView.swift`).
        deviceSettingsRequest = DeviceSettingsRequest(deviceId = deviceId, initialSection = section)
    }

    fun openPanelSheet(tab: String, path: String? = null, slotId: String? = null, terminalId: String? = null) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        if (!host.isDebugDemoActive) {
            when (tab.trim().lowercase()) {
                "terminal" -> host.onRecordFeatureUsed("terminal")
                "files", "file" -> host.onRecordFeatureUsed("files")
                "diff" -> host.onRecordFeatureUsed("git_diff")
            }
        }
        panelSheet = PanelSheetState(
            deviceId = conv.deviceId,
            sessionId = conv.sessionId,
            tab = tab,
            path = path,
            slotId = slotId,
            terminalId = terminalId,
        )
    }

    fun panelBridgeRoute(panel: PanelSheetState): BridgeRoute {
        val encrypted = host.tunnelPool.requiresE2ee(panel.deviceId)
        return BridgeRoute(
            kind = "panel",
            deviceId = panel.deviceId,
            sessionId = panel.sessionId,
            tab = panel.tab,
            path = panel.path,
            slotId = panel.slotId,
            terminalId = panel.terminalId,
            encrypted = encrypted,
            paired = if (encrypted) host.isDevicePaired(panel.deviceId) else null,
            userId = auth.currentUser?.id,
        )
    }

    fun openRenameConversationPrompt(deviceId: String, sessionId: String, currentTitle: String) {
        renameSessionPrompt = Triple(deviceId, sessionId, currentTitle)
    }

    // ── Bridge Message Handling (aa.native/3) ──

    private fun handleBridgeMessage(
        bridge: NativeWebViewBridge,
        dispatcher: BridgeTransportDispatcher,
        msg: WebToNativeMessage,
    ) {
        if (msg is WebToNativeMessage.RpcUnary &&
            msg.service == "aa.v3.Agents" &&
            msg.method in USAGE_INVALIDATING_AGENT_METHODS
        ) {
            val agentId = (msg.payload as? JsonObject)?.get("agent_id")?.let { (it as? JsonPrimitive)?.content }
            if (!agentId.isNullOrBlank()) {
                host.subscriptionUsageStore.invalidate(msg.deviceId, agentId)
            } else {
                host.subscriptionUsageStore.invalidateDevice(msg.deviceId)
            }
        }
        if (dispatcher.handle(msg)) return

        when (msg) {
            is WebToNativeMessage.Copy -> {
                copyToClipboard(msg.text)
                showToast("已复制")
            }
            is WebToNativeMessage.UiToast -> showToast(msg.message, msg.tone)
            is WebToNativeMessage.UiConfirm -> {
                activeOverlay = ActiveNativeOverlay.Confirm(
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
                activeOverlay = ActiveNativeOverlay.Menu(
                    reqId = msg.reqId,
                    bridge = bridge,
                    title = msg.title,
                    options = msg.options,
                    anchor = msg.anchor,
                )
            }
            is WebToNativeMessage.UiPrompt -> {
                activeOverlay = ActiveNativeOverlay.Prompt(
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
                    ?: panelSheet?.deviceId
                    ?: (destination as? PrimaryDestination.Conversation)?.deviceId
                    ?: (destination as? PrimaryDestination.Device)?.deviceId
                    ?: deviceSettingsRequest?.deviceId
                activeOverlay = ActiveNativeOverlay.ImageViewer(
                    title = msg.title,
                    dataBase64 = msg.dataBase64,
                    path = msg.path,
                    deviceId = resolvedDeviceId,
                )
            }
            is WebToNativeMessage.AapLoadOlder -> host.onLoadOlderTimeline(bridge, msg)
            is WebToNativeMessage.AapInteract -> host.onRespondInteraction(msg.interactionId, msg.actionId, msg.input)
            is WebToNativeMessage.AapOpenSlot -> openPanelSheet(tab = "subagent", slotId = msg.slotId)
            is WebToNativeMessage.NavOpenPanel -> {
                if (settingsOpen && onSettingsWebNav?.invoke(msg.tab, msg.path, msg.slotId) == true) {
                    // Handled inside SettingsSheet's native nav stack (Model Gateway editor / Sync PIN).
                } else if (deviceSettingsRequest != null && onDeviceSettingsWebNav?.invoke(msg.tab) == true) {
                    // Handled inside DeviceSettingsSheet (remote device sign-out confirmation).
                } else if (msg.tab == "close") {
                    if (deviceSettingsRequest != null) {
                        closeDeviceSettingsSheet()
                    } else {
                        closePanelSheet()
                    }
                } else {
                    openPanelSheet(msg.tab, msg.path, msg.slotId, msg.terminalId)
                }
            }
            is WebToNativeMessage.NavOpenFile -> {
                val resolvedPath = resolveActiveSessionFilePath(msg.deviceId, msg.path)
                val lower = resolvedPath.lowercase()
                if (lower.endsWith(".pdf") || lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
                    openBinaryFileExternally(msg.deviceId, resolvedPath)
                } else {
                    openPanelSheet(tab = "file", path = resolvedPath)
                }
            }
            is WebToNativeMessage.NavDownloadFile -> {
                downloadAndShareDeviceFile(msg.deviceId, msg.path, msg.filename)
            }
            is WebToNativeMessage.NavOpenSession -> {
                panelSheet = null
                complexWebSheet = null
                openConversation(msg.deviceId, msg.sessionId)
            }
            is WebToNativeMessage.NavOpenNewSession -> {
                panelSheet = null
                complexWebSheet = null
                openNewConversation(msg.deviceId, msg.agentId, msg.cwd)
            }
            is WebToNativeMessage.NavOpenDeviceSettings -> {
                panelSheet = null
                complexWebSheet = null
                openDeviceSettings(msg.deviceId, DeviceSettingsSection.fromWire(msg.section))
            }
            is WebToNativeMessage.NavPairDevice -> {
                panelSheet = null
                complexWebSheet = null
                host.onOpenSasPairingReady(msg.deviceId, host.resolveDeviceName(msg.deviceId))
            }
            is WebToNativeMessage.NavExportContext -> {
                val active = destination as? PrimaryDestination.Conversation
                if (active != null && active.deviceId == msg.deviceId && active.sessionId == msg.sessionId) {
                    panelSheet = null
                    complexWebSheet = null
                    exportContextOpen = true
                }
            }
            is WebToNativeMessage.NavOpenRoute -> {
                when (msg.kind) {
                    "device" -> {
                        val devId = msg.deviceId?.takeIf { it.isNotBlank() } ?: return
                        panelSheet = null
                        complexWebSheet = null
                        val settingsSection = DeviceSettingsSection.fromWire(msg.section)
                        if (settingsSection != null) {
                            openDeviceSettings(devId, settingsSection)
                            return
                        }
                        val normalizedTab = msg.tab?.trim()?.lowercase()
                        val validTab = when (normalizedTab) {
                            "overview", "conversations", "terminals", "files", "previews", "logs" -> normalizedTab
                            "sessions" -> "conversations"
                            else -> null
                        }
                        openDevice(devId, tab = validTab)
                    }
                    "orches" -> {
                        panelSheet = null
                        complexWebSheet = null
                        openOrches()
                    }
                    "settings" -> {
                        panelSheet = null
                        complexWebSheet = null
                        pendingSettingsSection = msg.section
                        settingsOpen = true
                    }
                    "help" -> {
                        CustomTabsLauncher.open(app, host.resolveHelpCenterUrl(msg.slug))
                    }
                    else -> Unit
                }
            }
            is WebToNativeMessage.NavOpenSheet -> {
                val route = BridgeRoute(
                    kind = "sheet",
                    deviceId = msg.deviceId,
                    sessionId = msg.sessionId,
                    tab = msg.tab ?: msg.kind,
                    path = msg.path,
                    userId = auth.currentUser?.id,
                )
                complexWebSheet = ComplexWebSheetState(
                    kind = msg.kind,
                    title = msg.title ?: msg.kind,
                    route = route,
                )
            }
            is WebToNativeMessage.NavOpenPreview -> CustomTabsLauncher.open(app, msg.url)
            is WebToNativeMessage.NavOpenLink -> CustomTabsLauncher.open(app, msg.url)
            is WebToNativeMessage.NavOpenDrive -> {
                if (!host.isSignedInCloud) {
                    showToast("云盘需要登录云端账号后使用。", "info")
                } else {
                    panelSheet = null
                    complexWebSheet = null
                    openDrive(msg.refOrPath)
                }
            }
            else -> Unit
        }
    }

    fun copyToClipboard(text: String) {
        val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText(AppChannelConfig.current.appName, text))
    }

    private fun openBinaryFileExternally(deviceId: String, path: String) {
        val resolvedPath = resolveActiveSessionFilePath(deviceId, path)
        scope.launch {
            try {
                val res = host.tunnelPool.withDeviceClient(deviceId) { it.fsRead(filePath = resolvedPath) }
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
                val file = withContext(Dispatchers.IO) { FileIntentLauncher.writePreviewFile(app, fileName, bytes) }
                if (!FileIntentLauncher.openWithSystemViewer(app, file, mime)) {
                    showToast("未找到可打开该文件的应用", "warning")
                }
            } catch (err: Throwable) {
                showToast(err.message ?: "无法预览文件", "danger")
            }
        }
    }

    private fun downloadAndShareDeviceFile(deviceId: String, path: String, suggestedFilename: String? = null) {
        val resolvedPath = resolveActiveSessionFilePath(deviceId, path).trim()
        if (resolvedPath.isEmpty()) return
        showToast("正在下载文件…", "info")
        scope.launch {
            try {
                FileIntentLauncher.downloadAndShare(
                    context = app,
                    displayName = FileIntentLauncher.sanitizeDownloadFileName(suggestedFilename, resolvedPath),
                    readChunk = { offset, maxBytes ->
                        host.tunnelPool.withDeviceClient(deviceId) {
                            it.fsRead(filePath = resolvedPath, maxBytes = maxBytes, offsetBytes = offset)
                        }
                    },
                    onOversize = { showToast("文件超过 10 MB，请使用「转存到云盘」下载。", "warning") },
                    onShareFailed = { showToast("未能打开系统分享面板", "warning") },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                showToast(err.message ?: "文件下载失败", "danger")
            }
        }
    }

    fun resolveConfirmOverlay(confirmed: Boolean) {
        val ov = activeOverlay as? ActiveNativeOverlay.Confirm ?: return
        activeOverlay = null
        ov.bridge.send(NativeToWebMessage.UiResult(ov.reqId, buildJsonObject { put("confirmed", confirmed) }))
    }

    fun resolveMenuOverlay(selectedId: String?) {
        val ov = activeOverlay as? ActiveNativeOverlay.Menu ?: return
        activeOverlay = null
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
        val ov = activeOverlay as? ActiveNativeOverlay.Prompt ?: return
        activeOverlay = null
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

    fun showToast(
        message: String,
        tone: String = "default",
        actionLabel: String? = null,
        onAction: (() -> Unit)? = null,
    ) {
        val next = ToastBanner(message = message, tone = tone, actionLabel = actionLabel, onAction = onAction)
        toast = next
        val durationMs = if (actionLabel != null) 4_200L else 2_400L
        scope.launch {
            delay(durationMs)
            if (toast?.id == next.id) toast = null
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
