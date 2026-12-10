package dev.agentsanywhere.v3

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeBarAction
import dev.agentsanywhere.v3.core.bridge.NativeMenuOption
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.cache.CachedAapSnapshot
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceError
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.push.AuthSessionPushRegistrar
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushSyncState
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.data.FileCacheStore
import dev.agentsanywhere.v3.data.KeystoreSecureStore
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import dev.agentsanywhere.v3.push.AndroidJPushTokenProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

sealed interface PrimaryDestination {
    data object Empty : PrimaryDestination
    data class Conversation(val deviceId: String, val sessionId: String) : PrimaryDestination
    data class Device(val deviceId: String, val initialTab: String? = null) : PrimaryDestination
    data class Drive(val path: String = "/") : PrimaryDestination
}

data class PanelSheetState(
    val deviceId: String,
    val sessionId: String,
    val tab: String = "files", // "files" | "diff" | "terminal" | "slot"
    val path: String? = null,
    val slotId: String? = null,
    val terminalId: String? = null,
)

/** Full-height native Liquid Glass Sheet hosting complex multi-field Web subviews (e.g. Agent settings, Drive move). */
data class ComplexWebSheetState(
    val kind: String,
    val title: String,
    val route: BridgeRoute,
)

sealed interface ActiveNativeOverlay {
    data class Confirm(
        val reqId: String,
        val bridge: NativeWebViewBridge,
        val title: String,
        val message: String?,
        val confirmLabel: String,
        val cancelLabel: String?,
        val destructive: Boolean,
    ) : ActiveNativeOverlay

    data class Menu(
        val reqId: String,
        val bridge: NativeWebViewBridge,
        val title: String?,
        val options: List<NativeMenuOption>,
    ) : ActiveNativeOverlay

    data class Prompt(
        val reqId: String,
        val bridge: NativeWebViewBridge,
        val title: String,
        val message: String?,
        val placeholder: String?,
        val initialValue: String?,
        val confirmLabel: String?,
    ) : ActiveNativeOverlay

    data class ImageViewer(
        val title: String?,
        val dataBase64: String?,
        val path: String?,
        val deviceId: String?,
    ) : ActiveNativeOverlay
}

data class ToastBanner(val message: String, val tone: String = "default", val id: Long = System.nanoTime())

sealed interface SasPairingUiState {
    data class Ready(val deviceId: String, val deviceName: String) : SasPairingUiState
    data class WaitingAllow(val deviceId: String, val deviceName: String, val pairingId: String) : SasPairingUiState
    data class ConfirmCode(
        val deviceId: String,
        val deviceName: String,
        val challenge: SasPairingChallenge,
        val remoteStatus: String,
        val confirming: Boolean = false,
    ) : SasPairingUiState

    data class Failed(val deviceId: String, val deviceName: String, val message: String) : SasPairingUiState
}

/**
 * Application-wide reactive coordinator uniting `:core` protocols with Jetpack Compose & dual WebView pool.
 */
class AppState(
    private val app: Application,
    val webPool: WebViewPool,
) {
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    val secureStore = KeystoreSecureStore(app)
    val identityStore = ClientIdentityStore(secureStore)
    val auth = AuthSession(secureStore)

    private val prefs = app.getSharedPreferences("aa.v3.prefs", Context.MODE_PRIVATE)
    private val jpushProvider = AndroidJPushTokenProvider(app)

    var trustStore: TrustStore = TrustStore(secureStore, auth.accountScopeKey())
        private set
    var cache: LocalCache = LocalCache(FileCacheStore(app, auth.accountScopeKey()))
        private set

    val control = ControlPlaneClient(auth)
    var tunnelPool: DeviceTunnelPool = DeviceTunnelPool(control, trustStore, identityStore)
        private set
    var sasCoordinator: SasPairingCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
        private set
    val pushCoordinator = PushCoordinator(
        registrar = AuthSessionPushRegistrar(auth),
        tokenProvider = jpushProvider,
        deviceLabel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
    )

    // ── Reactive UI state ──
    var authState by mutableStateOf<AuthState>(auth.state.value); private set
    var devices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList()); private set
    var mergeState by mutableStateOf(SessionMerge.createState()); private set
    var destination by mutableStateOf<PrimaryDestination>(PrimaryDestination.Empty); private set
    var drawerOpen by mutableStateOf(false)
    var sidebarSearch by mutableStateOf("")
    var sortMode by mutableStateOf(prefs.getString("sort_mode", "recent") ?: "recent")
    var pushEnabled by mutableStateOf(prefs.getBoolean("push_enabled", true))
    var privacyConsented by mutableStateOf(prefs.getBoolean("privacy_consented", false))
    var pushState by mutableStateOf(PushSyncState()); private set
    var lastError by mutableStateOf<String?>(null)

    // Conversation metadata extracted from AAP v0.1 watch frames
    var activeSession by mutableStateOf<AapSession?>(null); private set
    var activeLoadState by mutableStateOf<AapLoadState?>(null); private set
    var activeInteractions by mutableStateOf<List<AapInteraction>>(emptyList()); private set
    var activeQueued by mutableStateOf<List<AapQueuedMessage>>(emptyList()); private set
    var activeSlots by mutableStateOf<List<AapSlotSummary>>(emptyList()); private set
    var activeConversationStale by mutableStateOf(false); private set

    // Native sheets & overlays
    var panelSheet by mutableStateOf<PanelSheetState?>(null)
    var complexWebSheet by mutableStateOf<ComplexWebSheetState?>(null)
    var settingsOpen by mutableStateOf(false)
    var newConversationOpen by mutableStateOf(false)
    var sasPairingSheet by mutableStateOf<SasPairingUiState?>(null)
    var activeOverlay by mutableStateOf<ActiveNativeOverlay?>(null)
    var toast by mutableStateOf<ToastBanner?>(null)

    // Pending OIDC state while Chrome Custom Tabs is active
    private var pendingOidcServerUrl: String? = null
    private var pendingOidcState: String? = null

    private var controlWatchJob: Job? = null
    private var sessionWatchJob: Job? = null
    private var sasPollJob: Job? = null
    private var backgroundGraceJob: Job? = null
    private var mainDispatcher: BridgeTransportDispatcher? = null
    private var sheetDispatcher: BridgeTransportDispatcher? = null

    val mergedSessions: List<MergedSessionSummary>
        get() = SessionMerge.mergedSessions(mergeState)

    val deviceLabel: String
        get() = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" }

    init {
        wireMainBridge()
        scope.launch {
            auth.state.collect { next ->
                authState = next
                onAuthStateChanged(next)
            }
        }
        scope.launch {
            pushCoordinator.state.collect { pushState = it }
        }
    }

    private fun onAuthStateChanged(next: AuthState) {
        controlWatchJob?.cancel()
        sessionWatchJob?.cancel()
        sasPollJob?.cancel()
        mainDispatcher?.cancelAllStreams()
        sheetDispatcher?.cancelAllStreams()

        when (next) {
            AuthState.SignedOut -> {
                devices = emptyList()
                mergeState = SessionMerge.createState()
                destination = PrimaryDestination.Empty
                clearActiveConversation()
                scope.launch {
                    control.close()
                    tunnelPool.closeAll()
                }
            }
            is AuthState.SignedIn -> {
                val accountScope = auth.accountScopeKey()
                trustStore = TrustStore(secureStore, accountScope)
                cache = LocalCache(FileCacheStore(app, accountScope))
                tunnelPool = DeviceTunnelPool(control, trustStore, identityStore)
                sasCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
                wireMainBridge()

                // Instant offline-first hydration from LocalCache before control-plane connects.
                val cachedDevices = cache.devices()
                if (cachedDevices.isNotEmpty()) {
                    devices = cachedDevices
                    tunnelPool.updateDeviceHints(cachedDevices)
                    val slices = cache.allSessionSlices(cachedDevices.map { it.id })
                    mergeState = SessionMerge.createState(slices)
                }

                startControlPlaneSync()
                syncPush()
            }
        }
    }

    private fun wireMainBridge() {
        mainDispatcher?.cancelAllStreams()
        val dispatcher = BridgeTransportDispatcher(
            scope = scope,
            sendToWeb = { webPool.main.send(it) },
            tunnelPool = tunnelPool,
            authSession = auth,
        )
        mainDispatcher = dispatcher
        webPool.main.onMessage = { msg -> handleBridgeMessage(webPool.main, dispatcher, msg) }
        webPool.main.onReady = { replayCurrentRouteToMain() }
    }

    fun acquireSheetBridge(): NativeWebViewBridge {
        val bridge = webPool.acquireSheet()
        if (sheetDispatcher == null) {
            val dispatcher = BridgeTransportDispatcher(
                scope = scope,
                sendToWeb = { bridge.send(it) },
                tunnelPool = tunnelPool,
                authSession = auth,
            )
            sheetDispatcher = dispatcher
            bridge.onMessage = { msg -> handleBridgeMessage(bridge, dispatcher, msg) }
        }
        return bridge
    }

    fun closePanelSheet() {
        val hadTerminal = panelSheet?.tab == "terminal" && panelSheet?.terminalId != null
        panelSheet = null
        if (complexWebSheet == null) {
            sheetDispatcher?.cancelAllStreams()
            webPool.releaseSheet(hasActiveTerminal = hadTerminal)
        }
    }

    fun closeComplexWebSheet() {
        complexWebSheet = null
        if (panelSheet == null) {
            sheetDispatcher?.cancelAllStreams()
            webPool.releaseSheet(hasActiveTerminal = false)
        }
    }

    // ── Lifecycle (10s background grace, NEVER sends interrupt) ──

    fun onForeground() {
        backgroundGraceJob?.cancel()
        backgroundGraceJob = null
        if (authState !is AuthState.SignedIn) return
        scope.launch {
            val alive = control.checkConnection(3_000L)
            tunnelPool.checkAllConnections(3_000L)
            if (!alive || controlWatchJob?.isActive != true) {
                startControlPlaneSync()
            }
            val current = destination
            if (current is PrimaryDestination.Conversation && sessionWatchJob?.isActive != true) {
                startConversationWatch(current.deviceId, current.sessionId)
            }
        }
    }

    fun onBackground() {
        backgroundGraceJob?.cancel()
        backgroundGraceJob = scope.launch {
            delay(BACKGROUND_GRACE_MS)
            // Cancel watch streams & release sockets to save battery (NEVER sends AAP interrupt).
            sessionWatchJob?.cancel()
            controlWatchJob?.cancel()
            mainDispatcher?.cancelAllStreams()
            sheetDispatcher?.cancelAllStreams()
            control.close()
            tunnelPool.closeAll()
        }
    }

    // ── Authentication (Local + OIDC Custom Tabs) ──

    suspend fun signInLocal(serverUrl: String, email: String, password: String) {
        auth.signInLocal(serverUrl, email, password)
    }

    suspend fun launchOidc(context: Context, serverUrl: String, darkTheme: Boolean) {
        val started = auth.startOidc(serverUrl, AuthSession.DEFAULT_OIDC_REDIRECT_URI)
        pendingOidcServerUrl = serverUrl
        pendingOidcState = started.state
        CustomTabsLauncher.open(context, started.authorizeUrl, darkTheme = darkTheme)
    }

    fun handleDeepLink(uri: Uri) {
        if (uri.scheme == "agents-anywhere" && uri.host == "auth" && uri.path?.startsWith("/callback") == true) {
            val code = uri.getQueryParameter("code") ?: return
            val state = uri.getQueryParameter("state") ?: return
            val serverUrl = pendingOidcServerUrl ?: return
            if (pendingOidcState != null && pendingOidcState != state) {
                showToast("登录状态校验失败，请重试", "danger")
                return
            }
            scope.launch {
                try {
                    auth.completeOidc(serverUrl, code, state, AuthSession.DEFAULT_OIDC_REDIRECT_URI)
                    pendingOidcServerUrl = null
                    pendingOidcState = null
                } catch (err: Throwable) {
                    showToast(err.message ?: "OIDC 登录失败", "danger")
                }
            }
        }
    }

    fun handlePushDestination(dest: PushNotificationDestination) {
        if (authState !is AuthState.SignedIn) return
        val sid = dest.sessionId
        if (!dest.encryptedDevice && sid != null) {
            openConversation(dest.deviceId, sid)
        } else {
            openDevice(dest.deviceId)
        }
    }

    fun signOut() {
        scope.launch {
            auth.clientId?.let { runCatching { pushCoordinator.unregister(it) } }
            auth.signOut()
        }
    }

    // ── Control Plane Sync ──

    private fun startControlPlaneSync() {
        controlWatchJob?.cancel()
        controlWatchJob = scope.launch {
            var attempt = 0
            while (isActive && auth.isSignedIn) {
                try {
                    control.watchDevices().collect { ev ->
                        attempt = 0
                        lastError = null
                        applyDeviceEvent(ev)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    lastError = err.message ?: "无法连接控制面"
                    delay((1_500L shl attempt.coerceAtMost(4)).coerceAtMost(20_000L))
                    attempt += 1
                }
            }
        }
        scope.launch { refreshAllSessions() }
    }

    private fun applyDeviceEvent(ev: dev.agentsanywhere.v3.core.generated.WatchDevicesEvent) {
        val next = when (ev.type) {
            "snapshot" -> ev.devices.orEmpty()
            "upsert" -> {
                val d = ev.device ?: return
                if (devices.any { it.id == d.id }) devices.map { if (it.id == d.id) d else it } else devices + d
            }
            "remove" -> {
                val id = ev.deviceId ?: return
                mergeState = SessionMerge.removeDevice(mergeState, id)
                devices.filterNot { it.id == id }
            }
            else -> return
        }
        devices = next
        tunnelPool.updateDeviceHints(next)
        cache.saveDevices(next)
    }

    suspend fun refreshAllSessions() {
        val localE2ee = trustStore.localE2eeDeviceIds()
        try {
            val results = control.listSessionsOnce()
            for (r in results) {
                val payload = r.value?.let { v ->
                    DeviceSessionSlicePayload(
                        projects = v.projects.orEmpty(),
                        sessions = v.sessions.orEmpty().map { s ->
                            MergedSessionSummary(
                                id = s.id,
                                title = s.title,
                                agent = s.agent,
                                deviceId = s.deviceId,
                                cwd = s.cwd,
                                state = s.state,
                                unread = s.unread == true,
                                pinned = s.pinned == true,
                                updatedAt = s.updatedAt,
                            )
                        },
                    )
                }
                val merged = MergeDeviceResult(
                    deviceId = r.deviceId,
                    status = r.status,
                    value = payload,
                    error = r.error?.let { MergeDeviceError(it.code, it.message) },
                )
                mergeState = SessionMerge.applyEvent(mergeState, MergeEventSource.CONTROL_PLANE, merged, localE2ee)
                if (r.status == "ok" && payload != null && r.deviceId !in localE2ee) {
                    cache.saveSessionSlice(r.deviceId, payload)
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            Log.w(TAG, "Control plane listSessionsOnce failed: ${err.message}")
        }

        // Refresh paired online encrypted devices directly over their Noise_IK tunnels.
        for (dev in devices) {
            if (dev.presence == "online" && trustStore.record(dev.id) != null) {
                scope.launch { refreshEncryptedDeviceSessions(dev.id) }
            }
        }
    }

    private suspend fun refreshEncryptedDeviceSessions(deviceId: String) {
        val localE2ee = trustStore.localE2eeDeviceIds()
        try {
            val sessions = tunnelPool.aapSessions(deviceId).getSessions(summaryOnly = true).sessions
            val projects = runCatching {
                tunnelPool.deviceClient(deviceId).listProjects().projects.map { it.cwd }
            }.getOrDefault(emptyList())
            val summaries = sessions.map { SessionMerge.fromAapSession(deviceId, it) }
            val payload = DeviceSessionSlicePayload(projects = projects, sessions = summaries)
            mergeState = SessionMerge.applyEvent(
                mergeState,
                MergeEventSource.CLIENT_TUNNEL,
                MergeDeviceResult(deviceId = deviceId, status = "ok", value = payload),
                localE2ee,
            )
            cache.saveSessionSlice(deviceId, payload)
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            val code = (err as? PairingException)?.code?.wire ?: "tunnel_error"
            mergeState = SessionMerge.applyEvent(
                mergeState,
                MergeEventSource.CLIENT_TUNNEL,
                MergeDeviceResult(
                    deviceId = deviceId,
                    status = "error",
                    error = MergeDeviceError(code, err.message ?: "Tunnel error"),
                ),
                localE2ee,
            )
        }
    }

    // ── Navigation ──

    fun openConversation(deviceId: String, sessionId: String) {
        drawerOpen = false
        destination = PrimaryDestination.Conversation(deviceId, sessionId)
        val isEncrypted = tunnelPool.requiresE2ee(deviceId)
        webPool.main.navigate(
            BridgeRoute(
                kind = "chat",
                deviceId = deviceId,
                sessionId = sessionId,
                encrypted = isEncrypted,
                me = auth.currentUser?.displayName,
            ),
        )
        startConversationWatch(deviceId, sessionId)
    }

    fun openDevice(deviceId: String, tab: String? = null) {
        drawerOpen = false
        sessionWatchJob?.cancel()
        clearActiveConversation()
        val device = devices.firstOrNull { it.id == deviceId }
        if (device != null && device.modeHint == "encrypted" && trustStore.record(deviceId) == null) {
            sasPairingSheet = SasPairingUiState.Ready(deviceId, device.name)
            return
        }
        destination = PrimaryDestination.Device(deviceId, tab)
        webPool.main.navigate(
            BridgeRoute(
                kind = "device",
                deviceId = deviceId,
                tab = tab,
                encrypted = tunnelPool.requiresE2ee(deviceId),
            ),
        )
    }

    fun openDrive(path: String = "/") {
        drawerOpen = false
        sessionWatchJob?.cancel()
        clearActiveConversation()
        destination = PrimaryDestination.Drive(path)
        webPool.main.navigate(BridgeRoute(kind = "drive", path = path))
    }

    fun openPanelSheet(tab: String, path: String? = null, slotId: String? = null, terminalId: String? = null) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        panelSheet = PanelSheetState(
            deviceId = conv.deviceId,
            sessionId = conv.sessionId,
            tab = tab,
            path = path,
            slotId = slotId,
            terminalId = terminalId,
        )
        val sheetBridge = acquireSheetBridge()
        sheetBridge.navigate(
            BridgeRoute(
                kind = "panel",
                deviceId = conv.deviceId,
                sessionId = conv.sessionId,
                tab = tab,
                path = path,
                slotId = slotId,
                terminalId = terminalId,
                encrypted = tunnelPool.requiresE2ee(conv.deviceId),
            ),
        )
    }

    private fun replayCurrentRouteToMain() {
        when (val d = destination) {
            PrimaryDestination.Empty -> Unit
            is PrimaryDestination.Conversation -> {
                webPool.main.navigate(
                    BridgeRoute(
                        kind = "chat",
                        deviceId = d.deviceId,
                        sessionId = d.sessionId,
                        encrypted = tunnelPool.requiresE2ee(d.deviceId),
                        me = auth.currentUser?.displayName,
                    ),
                )
                cache.conversationSnapshot(d.deviceId, d.sessionId)?.let { cached ->
                    webPool.main.send(NativeToWebMessage.AapCached(d.deviceId, d.sessionId, cached.snapshot))
                }
            }
            is PrimaryDestination.Device -> {
                webPool.main.navigate(
                    BridgeRoute(kind = "device", deviceId = d.deviceId, tab = d.initialTab, encrypted = tunnelPool.requiresE2ee(d.deviceId)),
                )
            }
            is PrimaryDestination.Drive -> {
                webPool.main.navigate(BridgeRoute(kind = "drive", path = d.path))
            }
        }
    }

    // ── Active Conversation AAP Streaming & Actions ──

    private fun clearActiveConversation() {
        activeSession = null
        activeLoadState = null
        activeInteractions = emptyList()
        activeQueued = emptyList()
        activeSlots = emptyList()
        activeConversationStale = false
    }

    private fun startConversationWatch(deviceId: String, sessionId: String) {
        sessionWatchJob?.cancel()
        clearActiveConversation()

        // Immediately paint offline cached AAP snapshot if available.
        cache.conversationSnapshot(deviceId, sessionId)?.let { cached ->
            activeConversationStale = true
            cached.metadata()?.let { meta ->
                activeSession = meta.session
                activeLoadState = meta.load
                activeQueued = meta.queued
                activeInteractions = meta.interactions
                activeSlots = meta.slots
            }
            webPool.main.send(NativeToWebMessage.AapCached(deviceId, sessionId, cached.snapshot))
        }

        sessionWatchJob = scope.launch {
            var attempt = 0
            while (isActive) {
                try {
                    val client = tunnelPool.aapSessions(deviceId)
                    client.watch(sessionId = sessionId).collect { env ->
                        attempt = 0
                        activeConversationStale = false
                        env.session?.let { activeSession = it }
                        env.load?.let { activeLoadState = it }
                        env.queued?.let { activeQueued = it }
                        env.interactions?.let { activeInteractions = it }
                        env.snapshotMetadata?.let { meta ->
                            activeSlots = meta.slots
                            val rawSnapshot = (env.raw as? JsonObject)?.get("snapshot")
                            if (rawSnapshot != null) {
                                cache.saveConversationSnapshot(CachedAapSnapshot(deviceId, sessionId, rawSnapshot))
                                webPool.main.send(NativeToWebMessage.AapSnapshot(deviceId, sessionId, rawSnapshot))
                            }
                        } ?: run {
                            env.slotSummary?.let { updated ->
                                activeSlots = if (activeSlots.any { it.id == updated.id }) {
                                    activeSlots.map { if (it.id == updated.id) updated else it }
                                } else {
                                    activeSlots + updated
                                }
                            }
                            env.deletedSlotId?.let { id ->
                                activeSlots = activeSlots.filterNot { it.id == id }
                            }
                            webPool.main.send(NativeToWebMessage.AapEvent(deviceId, sessionId, env.raw))
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (err.code == PairingErrorCode.E2E_NOT_PAIRED) {
                        val name = devices.firstOrNull { it.id == deviceId }?.name ?: deviceId
                        sasPairingSheet = SasPairingUiState.Ready(deviceId, name)
                    } else {
                        showToast(err.message, "danger")
                    }
                    return@launch
                } catch (err: Throwable) {
                    activeConversationStale = true
                    delay((1_500L shl attempt.coerceAtMost(4)).coerceAtMost(15_000L))
                    attempt += 1
                }
            }
        }
    }

    fun sendMessage(text: String, delivery: String = "auto") {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        scope.launch {
            try {
                tunnelPool.aapSessions(conv.deviceId).send(
                    sessionId = conv.sessionId,
                    parts = listOf(AapContentPart.text(trimmed)),
                    delivery = delivery,
                )
            } catch (err: Throwable) {
                showToast(err.message ?: "发送失败", "danger")
            }
        }
    }

    fun interruptActiveTurn() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                tunnelPool.aapSessions(conv.deviceId).interrupt(conv.sessionId)
            } catch (err: Throwable) {
                showToast(err.message ?: "停止失败", "danger")
            }
        }
    }

    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                tunnelPool.aapSessions(conv.deviceId).interact(
                    sessionId = conv.sessionId,
                    interactionId = interactionId,
                    actionId = actionId,
                    input = input,
                )
            } catch (err: Throwable) {
                showToast(err.message ?: "操作失败", "danger")
            }
        }
    }

    fun updateSelection(selectionId: String, update: AapSelectionUpdate) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                val updated = tunnelPool.aapSessions(conv.deviceId)
                    .setSelections(conv.sessionId, mapOf(selectionId to update))
                activeSession = activeSession?.copy(selections = updated)
            } catch (err: Throwable) {
                showToast(err.message ?: "切换配置失败", "danger")
            }
        }
    }

    fun cancelQueued(queueId: String) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            runCatching { tunnelPool.aapSessions(conv.deviceId).cancelQueued(conv.sessionId, queueId) }
                .onFailure { showToast(it.message ?: "取消排队失败", "danger") }
        }
    }

    fun promoteQueued(queueId: String, mode: String = "steer") {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            runCatching { tunnelPool.aapSessions(conv.deviceId).promoteQueued(conv.sessionId, queueId, mode) }
                .onFailure { showToast(it.message ?: "插话发送失败", "danger") }
        }
    }

    suspend fun loadAgentsForDevice(deviceId: String): List<AapAgentDescriptor> =
        tunnelPool.aapAgents(deviceId).getAgents()

    suspend fun createConversation(deviceId: String, agentId: String?, cwd: String?, initialPrompt: String?) {
        val parts = initialPrompt?.trim()?.takeIf { it.isNotEmpty() }?.let { listOf(AapContentPart.text(it)) }
        val created = tunnelPool.aapSessions(deviceId).create(
            agent = agentId,
            cwd = cwd?.trim()?.takeIf { it.isNotEmpty() },
            initialParts = parts,
        )
        val summary = SessionMerge.fromAapSession(deviceId, created.session)
        mergeState = SessionMerge.prependSession(mergeState, summary)
        newConversationOpen = false
        openConversation(deviceId, created.session.id)
    }

    // ── Commit-Reveal 8-Digit SAS Pairing ──

    fun startSasPairing(deviceId: String, deviceName: String) {
        sasPollJob?.cancel()
        sasPairingSheet = SasPairingUiState.WaitingAllow(deviceId, deviceName, pairingId = "")
        sasPollJob = scope.launch {
            try {
                val started = sasCoordinator.start(deviceId, deviceLabel)
                sasPairingSheet = SasPairingUiState.WaitingAllow(deviceId, deviceName, started.pairingId)
                while (isActive) {
                    delay(1_500L)
                    val poll = sasCoordinator.poll(deviceId, started.pairingId)
                    val challenge = poll.challenge
                    if (challenge != null) {
                        sasPairingSheet = SasPairingUiState.ConfirmCode(
                            deviceId = deviceId,
                            deviceName = deviceName,
                            challenge = challenge,
                            remoteStatus = poll.status,
                        )
                    } else {
                        val current = sasPairingSheet
                        if (current is SasPairingUiState.ConfirmCode) {
                            sasPairingSheet = current.copy(remoteStatus = poll.status)
                        }
                    }
                    if (poll.status in setOf("rejected", "expired", "invalidated")) {
                        sasPairingSheet = SasPairingUiState.Failed(
                            deviceId = deviceId,
                            deviceName = deviceName,
                            message = when (poll.status) {
                                "rejected" -> "对方拒绝了本次配对请求"
                                "expired" -> "配对已超时，请重新发起"
                                else -> "配对校验失败，请重新发起"
                            },
                        )
                        return@launch
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                sasPairingSheet = SasPairingUiState.Failed(
                    deviceId = deviceId,
                    deviceName = deviceName,
                    message = err.message ?: "发起配对失败",
                )
            }
        }
    }

    fun confirmSasCodeMatch() {
        val current = sasPairingSheet as? SasPairingUiState.ConfirmCode ?: return
        if (current.confirming) return
        sasPairingSheet = current.copy(confirming = true)
        sasPollJob?.cancel()
        scope.launch {
            try {
                sasCoordinator.confirmAndVerify(
                    deviceId = current.deviceId,
                    devicePub = current.challenge.devicePub,
                    deviceNameHint = current.deviceName,
                ) {
                    tunnelPool.verifyPairedConnection(current.deviceId)
                }
                sasPairingSheet = null
                showToast("已完成端到端加密配对（绿锁已激活）", "success")
                refreshEncryptedDeviceSessions(current.deviceId)
            } catch (err: Throwable) {
                sasPairingSheet = SasPairingUiState.Failed(
                    deviceId = current.deviceId,
                    deviceName = current.deviceName,
                    message = err.message ?: "加密握手验证失败",
                )
            }
        }
    }

    fun dismissSasPairing() {
        sasPollJob?.cancel()
        val current = sasPairingSheet
        if (current is SasPairingUiState.WaitingAllow && current.pairingId.isNotEmpty()) {
            sasCoordinator.cancel(current.pairingId)
        }
        sasPairingSheet = null
    }

    fun removeDeviceTrust(deviceId: String) {
        trustStore.remove(deviceId)
        scope.launch { tunnelPool.invalidate(deviceId) }
        showToast("已移除该设备的加密配对记录")
    }

    // ── Bridge Message Handling (aa.native/3) ──

    private fun handleBridgeMessage(
        bridge: NativeWebViewBridge,
        dispatcher: BridgeTransportDispatcher,
        msg: WebToNativeMessage,
    ) {
        if (dispatcher.handle(msg)) return

        when (msg) {
            is WebToNativeMessage.Copy -> {
                val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("Agents Anywhere", msg.text))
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
                )
            }
            is WebToNativeMessage.UiMenu -> {
                activeOverlay = ActiveNativeOverlay.Menu(
                    reqId = msg.reqId,
                    bridge = bridge,
                    title = msg.title,
                    options = msg.options,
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
                val initial = ActiveNativeOverlay.ImageViewer(
                    title = msg.title,
                    dataBase64 = msg.dataBase64,
                    path = msg.path,
                    deviceId = msg.deviceId,
                )
                activeOverlay = initial
                val devId = msg.deviceId
                val imgPath = msg.path
                if (msg.dataBase64 == null && devId != null && imgPath != null) {
                    scope.launch {
                        runCatching {
                            val res = tunnelPool.deviceClient(devId).fsRead(filePath = imgPath)
                            if (activeOverlay == initial) {
                                activeOverlay = initial.copy(dataBase64 = res.content)
                            }
                        }.onFailure { err ->
                            showToast(err.message ?: "无法加载图片", "danger")
                        }
                    }
                }
            }
            is WebToNativeMessage.AapLoadOlder -> {
                scope.launch {
                    try {
                        val slice = tunnelPool.aapSessions(msg.deviceId).getTimelineRaw(
                            sessionId = msg.sessionId,
                            beforeTurnSeq = msg.beforeTurnSeq,
                            epoch = msg.epoch,
                        )
                        bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, slice))
                    } catch (err: Throwable) {
                        showToast(err.message ?: "加载历史消息失败", "danger")
                    }
                }
            }
            is WebToNativeMessage.AapInteract -> {
                respondInteraction(msg.interactionId, msg.actionId, msg.input)
            }
            is WebToNativeMessage.AapOpenSlot -> {
                openPanelSheet(tab = "subagent", slotId = msg.slotId)
            }
            is WebToNativeMessage.NavOpenPanel -> {
                openPanelSheet(tab = msg.tab, path = msg.path, slotId = msg.slotId, terminalId = msg.terminalId)
            }
            is WebToNativeMessage.NavOpenFile -> {
                val lower = msg.path.lowercase()
                if (lower.endsWith(".pdf") || lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
                    openBinaryFileExternally(msg.deviceId, msg.path)
                } else {
                    openPanelSheet(tab = "file", path = msg.path)
                }
            }
            is WebToNativeMessage.NavOpenSheet -> {
                val route = BridgeRoute(
                    kind = "sheet",
                    deviceId = msg.deviceId,
                    sessionId = msg.sessionId,
                    tab = msg.tab ?: msg.kind,
                    path = msg.path,
                )
                complexWebSheet = ComplexWebSheetState(
                    kind = msg.kind,
                    title = msg.title ?: msg.kind,
                    route = route,
                )
                val sheetBridge = acquireSheetBridge()
                sheetBridge.navigate(route)
            }
            is WebToNativeMessage.NavOpenPreview -> CustomTabsLauncher.open(app, msg.url)
            is WebToNativeMessage.NavOpenLink -> CustomTabsLauncher.open(app, msg.url)
            is WebToNativeMessage.NavOpenDrive -> openDrive(msg.refOrPath)
            else -> Unit
        }
    }

    private fun openBinaryFileExternally(deviceId: String, path: String) {
        scope.launch {
            try {
                val res = tunnelPool.deviceClient(deviceId).fsRead(filePath = path)
                val content = res.content
                val bytes = if (res.encoding == "base64") {
                    Base64.decode(content, Base64.DEFAULT)
                } else {
                    content.toByteArray(Charsets.UTF_8)
                }
                val fileName = path.substringAfterLast('/')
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

    // ── Settings & Preferences ──

    fun updateSortMode(mode: String) {
        sortMode = mode
        prefs.edit().putString("sort_mode", mode).apply()
    }

    fun updatePushEnabled(enabled: Boolean) {
        pushEnabled = enabled
        prefs.edit().putBoolean("push_enabled", enabled).apply()
        syncPush()
    }

    fun grantPrivacyConsent() {
        privacyConsented = true
        prefs.edit().putBoolean("privacy_consented", true).apply()
        syncPush()
    }

    private fun syncPush() {
        val cid = auth.clientId ?: return
        scope.launch {
            pushCoordinator.syncRegistration(
                clientId = cid,
                enabledByUser = pushEnabled,
                privacyConsented = privacyConsented,
            )
        }
    }

    fun clearOfflineCache() {
        cache.clear()
        showToast("离线缓存已清空")
    }

    fun showToast(message: String, tone: String = "default") {
        val next = ToastBanner(message = message, tone = tone)
        toast = next
        scope.launch {
            delay(2_400L)
            if (toast?.id == next.id) toast = null
        }
    }

    companion object {
        private const val TAG = "AAv3State"
        private const val BACKGROUND_GRACE_MS = 10_000L
    }
}
