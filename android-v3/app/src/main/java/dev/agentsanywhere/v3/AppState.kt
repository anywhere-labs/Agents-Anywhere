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
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonExplicitNulls
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapCapabilityState
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapInspectContextResponse
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapInteractionAction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelection
import dev.agentsanywhere.v3.core.aap.AapSelectionOption
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.aap.AapUsageSummary
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.FsListResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.UserView
import dev.agentsanywhere.v3.core.bridge.BridgeAnchorRect
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeMenuOption
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.composer.AapChecklistLogic
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.composer.QueuedMessageRecall
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.composer.SessionExportBuilder
import dev.agentsanywhere.v3.design.MenuRequest
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.HiddenDeviceItems
import dev.agentsanywhere.v3.core.merge.MergeDeviceError
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarSections
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.push.AuthSessionPushRegistrar
import dev.agentsanywhere.v3.core.push.LiveUpdateArbitrator
import dev.agentsanywhere.v3.core.push.LiveUpdateCandidate
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushSyncState
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.data.FileCacheStore
import dev.agentsanywhere.v3.data.KeystoreSecureStore
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import dev.agentsanywhere.v3.push.AndroidJPushTokenProvider
import dev.agentsanywhere.v3.push.LiveUpdateManager
import io.github.t4wefan.meshcall.MethodNotFoundException
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.util.concurrent.ConcurrentHashMap

sealed interface PrimaryDestination {
    data class NewSession(
        val deviceId: String? = null,
        val agentId: String? = null,
        val cwd: String? = null,
    ) : PrimaryDestination
    data class Conversation(val deviceId: String, val sessionId: String) : PrimaryDestination
    data class Device(val deviceId: String, val initialTab: String? = null) : PrimaryDestination
    data class Drive(val path: String = "/") : PrimaryDestination
}

data class PanelSheetState(
    val deviceId: String,
    val sessionId: String,
    val tab: String = "files", // "files" | "diff" | "terminal" | "file" | "subagent"
    val path: String? = null,
    val slotId: String? = null,
    val terminalId: String? = null,
)

data class ComplexWebSheetState(
    val kind: String,
    val title: String,
    val route: BridgeRoute,
)

enum class DeviceSettingsSection(val wire: String, val title: String, val symbol: String) {
    GENERAL("general", "通用", "SlidersHorizontal"),
    ENCRYPTION("encryption", "远程与加密", "ShieldCheck"),
    PERMISSIONS("permissions", "外部控制", "Zap"),
    HIDDEN("hidden", "已隐藏", "EyeOff");

    companion object {
        fun fromWire(raw: String?): DeviceSettingsSection? =
            entries.firstOrNull { it.wire.equals(raw?.trim(), ignoreCase = true) }
    }
}

data class DeviceSettingsRequest(
    val deviceId: String,
    val initialSection: DeviceSettingsSection? = null,
)

data class NewSessionPrefill(
    val deviceId: String? = null,
    val agentId: String? = null,
    val cwd: String? = null,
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
        val anchor: BridgeAnchorRect? = null,
    ) : ActiveNativeOverlay

    data class Menu(
        val reqId: String,
        val bridge: NativeWebViewBridge,
        val title: String?,
        val options: List<NativeMenuOption>,
        val anchor: BridgeAnchorRect? = null,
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

data class ToastBanner(
    val message: String,
    val tone: String = "default",
    val actionLabel: String? = null,
    val onAction: (() -> Unit)? = null,
    val id: Long = System.nanoTime(),
)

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

    data class Paired(val deviceId: String, val deviceName: String) : SasPairingUiState

    data class Failed(val deviceId: String, val deviceName: String, val message: String) : SasPairingUiState
}

/** Local draft attachment ready to be uploaded via [AttachmentTransferService] on send. */
data class LocalDraftAttachment(
    val id: String = java.util.UUID.randomUUID().toString(),
    val filename: String,
    val mimeType: String? = null,
    val bytes: ByteArray? = null,
    val workspacePath: String? = null,
    val sizeBytes: Long = bytes?.size?.toLong() ?: 0L,
)

/**
 * Application-wide reactive coordinator uniting `:core` protocols with Jetpack Compose,
 * single persistent WebView, live per-device `watch_sessions`, unified hide/recovery,
 * Plan A ApprovalDock, 120Hz Composer + QueuedMessageBar, and Live Updates.
 */
class AppState(
    private val app: Application,
    val webPool: WebViewPool,
) {
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    val secureStore = KeystoreSecureStore(app)
    val identityStore = ClientIdentityStore(secureStore)
    val auth = AuthSession(secureStore)
    val liveUpdates = LiveUpdateManager(app)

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
    var attachmentTransfer: AttachmentTransferService = AttachmentTransferService(auth, tunnelPool)
        private set
    val pushCoordinator = PushCoordinator(
        registrar = AuthSessionPushRegistrar(auth),
        tokenProvider = jpushProvider,
        deviceLabel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
    )

    // ── Reactive UI state ──
    var authResolved by mutableStateOf(false); private set
    var authState by mutableStateOf<AuthState>(auth.state.value); private set
    var devices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList()); private set
    var devicesLoaded by mutableStateOf(false); private set
    var devicesError by mutableStateOf<String?>(null); private set
    var deviceInfoById by mutableStateOf<Map<String, CachedDeviceInfoState>>(emptyMap()); private set
    var trustStoreRevision by mutableIntStateOf(0); private set
    var encryptedConnectionErrorByDevice by mutableStateOf<Map<String, String>>(emptyMap()); private set
    var mergeState by mutableStateOf(SessionMerge.createState()); private set
    var projectsByDevice by mutableStateOf<Map<String, List<SidebarProjectInput>>>(emptyMap()); private set
    var sortModeByDevice by mutableStateOf<Map<String, SessionSortMode>>(emptyMap()); private set
    var destination by mutableStateOf<PrimaryDestination>(PrimaryDestination.NewSession()); private set
    var drawerOpen by mutableStateOf(false)
    var sortMode by mutableStateOf(prefs.getString("sort_mode", "recent") ?: "recent")
    var appearance by mutableStateOf(prefs.getString("appearance", "system") ?: "system")
    var chatFontSize by mutableStateOf(prefs.getString("chat_font_size", "standard") ?: "standard")
    var chatDetail by mutableStateOf(prefs.getString("chat_detail", "normal") ?: "normal")
    var composerPlacement by mutableStateOf(prefs.getString("composer_placement", "auto") ?: "auto")
    var sendWhileRunning by mutableStateOf(prefs.getString("send_while_running", "queue") ?: "queue")
    var mainHasActiveTerminals by mutableStateOf(false); private set
    var pushEnabled by mutableStateOf(prefs.getBoolean("push_enabled", true))
    var privacyConsented by mutableStateOf(prefs.getBoolean("privacy_consented", false))
    var pushState by mutableStateOf(PushSyncState()); private set
    var lastError by mutableStateOf<String?>(null)
    var connectivityEpoch by mutableIntStateOf(0); private set

    // Active conversation AAP metadata + Tool context + Checklist Todo
    var activeSession by mutableStateOf<AapSession?>(null); private set
    var activeLoadState by mutableStateOf<AapLoadState?>(null); private set
    var activeInteractions by mutableStateOf<List<AapInteraction>>(emptyList()); private set
    var activeQueued by mutableStateOf<List<AapQueuedMessage>>(emptyList()); private set
    var activeSlots by mutableStateOf<List<AapSlotSummary>>(emptyList()); private set
    var activeSnapshotRaw by mutableStateOf<JsonElement?>(null); private set
    var activeToolItems by mutableStateOf<Map<String, JsonElement>>(emptyMap()); private set
    var activeTodoEntries by mutableStateOf<List<AapChecklistEntry>?>(null); private set
    var activeTodoLoading by mutableStateOf(false); private set
    var activeTodoError by mutableStateOf<String?>(null); private set
    var activeConversationStale by mutableStateOf(false); private set
    var activeConversationReconnecting by mutableStateOf(false); private set
    var activeConversationErrorBanner by mutableStateOf<String?>(null)
    var isSendingMessage by mutableStateOf(false); private set
    var isUploadingAttachment by mutableStateOf(false); private set
    /** Consumed once by `Composer` when user taps ✏️ Edit on a queued message (`6a2e873cd`). */
    var pendingRecalledDraft by mutableStateOf<RecalledQueuedDraft?>(null)
    /** Consumed once by `Composer` when user picks photos or files via system picker. */
    var pendingPickedAttachments by mutableStateOf<List<LocalDraftAttachment>>(emptyList())

    // Native sheets & overlays
    var panelSheet by mutableStateOf<PanelSheetState?>(null)
    var complexWebSheet by mutableStateOf<ComplexWebSheetState?>(null)
    var deviceSettingsRequest by mutableStateOf<DeviceSettingsRequest?>(null)
    var settingsOpen by mutableStateOf(false)
    var newConversationOpen by mutableStateOf(false)
    var newSessionPrefill by mutableStateOf(NewSessionPrefill())
    var sasPairingSheet by mutableStateOf<SasPairingUiState?>(null)
    var sessionDetailsOpen by mutableStateOf(false)
    var exportContextOpen by mutableStateOf(false)
    var renameSessionPrompt by mutableStateOf<Triple<String, String, String>?>(null) // (deviceId, sessionId, currentTitle)
    var pinnedLiveUpdateKey by mutableStateOf<String?>(null)
    var activeMenu by mutableStateOf<MenuRequest?>(null)
    var activeOverlay by mutableStateOf<ActiveNativeOverlay?>(null)
    var toast by mutableStateOf<ToastBanner?>(null)
    var debugDemoActive by mutableStateOf(false); private set
    var debugForceScrollToBottom by mutableStateOf(false); private set
    var debugTodoExpanded by mutableStateOf(false); private set

    // Pending OIDC state while Chrome Custom Tabs is active
    private var pendingOidcServerUrl: String? = null
    private var pendingOidcState: String? = null

    private var controlWatchJob: Job? = null
    private var sessionWatchJob: Job? = null
    private var todoWatchJob: Job? = null
    private var sasPollJob: Job? = null
    private var mainDispatcher: BridgeTransportDispatcher? = null
    private var sheetDispatcher: BridgeTransportDispatcher? = null
    private val deviceSessionWatchers = ConcurrentHashMap<String, Job>()
    private val deviceWatchers = ConcurrentHashMap<String, Job>()
    private val slicePersistJobs = ConcurrentHashMap<String, Job>()
    private val activatedEncryptedDevices = ConcurrentHashMap.newKeySet<String>()
    private var activeAccountScopeKey: String? = null
    @Volatile private var isAppForegrounded = true
    @Volatile private var hasEnteredBackground = false

    val mergedSessions: List<MergedSessionSummary>
        get() = SessionMerge.mergedSessions(mergeState)

    val visibleMergedSessions: List<MergedSessionSummary>
        get() = SidebarTree.filterVisibleSessions(mergedSessions, projectsByDevice)

    val deviceLabel: String
        get() = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" }

    val primaryChecklistSlot: AapSlotSummary?
        get() = AapChecklistLogic.selectPrimarySlot(activeSlots)

    val checklistProgress: AapChecklistProgress?
        get() = primaryChecklistSlot?.let { AapChecklistLogic.readProgress(it, activeTodoEntries) }

    val showsTodoPill: Boolean
        get() = AapChecklistLogic.shouldDisplayPill(
            sessionRunning = activeSession?.status == "running" || activeSession?.status == "waiting_interaction",
            slot = primaryChecklistSlot,
            progress = checklistProgress,
            entries = activeTodoEntries,
        )

    init {
        wireDeviceFileReader()
        wireMainBridge()
        authResolved = true
        scope.launch {
            auth.state.collect { next ->
                if (!debugDemoActive) {
                    authState = next
                    onAuthStateChanged(next)
                }
            }
        }
        scope.launch {
            pushCoordinator.state.collect { pushState = it }
        }
    }

    private fun wireDeviceFileReader() {
        webPool.setDeviceFileReader { deviceId, path ->
            runCatching {
                val res = tunnelPool.withDeviceClient(deviceId) { it.fsRead(filePath = path) }
                if (res.encoding == "base64") {
                    Base64.decode(res.content, Base64.DEFAULT)
                } else {
                    res.content.toByteArray(Charsets.UTF_8)
                }
            }.getOrNull()
        }
    }

    private fun onAuthStateChanged(next: AuthState) {
        when (next) {
            AuthState.SignedOut -> {
                activeAccountScopeKey = null
                controlWatchJob?.cancel()
                sessionWatchJob?.cancel()
                todoWatchJob?.cancel()
                sasPollJob?.cancel()
                cancelAllDeviceWatchers()
                mainDispatcher?.cancelAllStreams()
                sheetDispatcher?.cancelAllStreams()
                devices = emptyList()
                devicesLoaded = false
                devicesError = null
                deviceInfoById = emptyMap()
                projectsByDevice = emptyMap()
                sortModeByDevice = emptyMap()
                encryptedConnectionErrorByDevice = emptyMap()
                activatedEncryptedDevices.clear()
                trustStoreRevision += 1
                mergeState = SessionMerge.createState()
                destination = PrimaryDestination.NewSession()
                clearActiveConversation()
                liveUpdates.dismiss()
                scope.launch {
                    control.close()
                    tunnelPool.closeAll()
                }
            }
            is AuthState.SignedIn -> {
                val accountScope = auth.accountScopeKey()
                // Token refreshes & profile updates re-emit `AuthState.SignedIn` for the SAME account:
                // NEVER tear down active `controlWatchJob` / `tunnelPool` / watchers mid-flight!
                if (activeAccountScopeKey == accountScope) {
                    return
                }
                activeAccountScopeKey = accountScope
                controlWatchJob?.cancel()
                sessionWatchJob?.cancel()
                todoWatchJob?.cancel()
                sasPollJob?.cancel()
                cancelAllDeviceWatchers()
                mainDispatcher?.cancelAllStreams()
                sheetDispatcher?.cancelAllStreams()
                trustStore = TrustStore(secureStore, accountScope)
                cache = LocalCache(FileCacheStore(app, accountScope)).also { it.purgeLegacySnapshots() }
                tunnelPool = DeviceTunnelPool(control, trustStore, identityStore)
                sasCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
                attachmentTransfer = AttachmentTransferService(auth, tunnelPool)
                deviceInfoById = emptyMap()
                projectsByDevice = emptyMap()
                sortModeByDevice = emptyMap()
                encryptedConnectionErrorByDevice = emptyMap()
                activatedEncryptedDevices.clear()
                activatedEncryptedDevices.addAll(trustStore.localE2eeDeviceIds())
                trustStoreRevision += 1
                wireMainBridge()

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
            registerHttpBlob = { bytes, mime -> webPool.sharedBlobStore.register(bytes, mime) },
            defaultDeviceId = {
                when (val d = destination) {
                    is PrimaryDestination.Conversation -> d.deviceId
                    is PrimaryDestination.Device -> d.deviceId
                    else -> null
                }
            },
            onActiveTerminalsChanged = { active -> mainHasActiveTerminals = active },
        )
        mainHasActiveTerminals = false
        mainDispatcher = dispatcher
        webPool.main.onMessage = { msg -> handleBridgeMessage(webPool.main, dispatcher, msg) }
        webPool.main.onReady = { replayCurrentRouteToMain() }
    }

    fun acquireSheetBridge(): NativeWebViewBridge {
        val bridge = webPool.acquireSheet()
        sheetDispatcher?.cancelAllStreams()
        val dispatcher = BridgeTransportDispatcher(
            scope = scope,
            sendToWeb = { bridge.send(it) },
            tunnelPool = tunnelPool,
            authSession = auth,
            registerHttpBlob = { bytes, mime -> webPool.sharedBlobStore.register(bytes, mime) },
            defaultDeviceId = {
                panelSheet?.deviceId
                    ?: deviceSettingsRequest?.deviceId
                    ?: (destination as? PrimaryDestination.Conversation)?.deviceId
                    ?: (destination as? PrimaryDestination.Device)?.deviceId
            },
        )
        sheetDispatcher = dispatcher
        bridge.onMessage = { msg -> handleBridgeMessage(bridge, dispatcher, msg) }
        return bridge
    }

    fun closePanelSheet() {
        panelSheet = null
        if (complexWebSheet == null && deviceSettingsRequest == null) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            webPool.releaseSheet(hasActiveTerminal = false)
        }
    }

    fun closeComplexWebSheet() {
        complexWebSheet = null
        if (panelSheet == null && deviceSettingsRequest == null) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            webPool.releaseSheet(hasActiveTerminal = false)
        }
    }

    fun closeDeviceSettingsSheet() {
        val targetDeviceId = deviceSettingsRequest?.deviceId
        deviceSettingsRequest = null
        if (panelSheet == null && complexWebSheet == null) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            webPool.releaseSheet(hasActiveTerminal = false)
        }
        if (targetDeviceId != null) {
            scope.launch { refreshDeviceProjects(targetDeviceId) }
        }
    }

    // ── Lifecycle (`e868433ff` + `a46cf8752`: immediate background stop, clean foreground rebuild) ──

    fun onForeground() {
        isAppForegrounded = true
        if (debugDemoActive || authState !is AuthState.SignedIn) return
        // Match iOS `handleForegroundWake`: only recover connections when returning from background,
        // never cancel the initial cold-start handshake that `onAuthStateChanged` just launched.
        if (!hasEnteredBackground) return
        hasEnteredBackground = false
        wakeRealtimeSync()
    }

    /** Immediately wakes watch streams & refreshes projects on Android network recovery. */
    fun onNetworkAvailable() {
        if (!isAppForegrounded || debugDemoActive || authState !is AuthState.SignedIn) return
        wakeRealtimeSync()
    }

    private fun wakeRealtimeSync() {
        scope.launch {
            val alive = control.checkConnection(3_000L)
            val pruned = tunnelPool.checkAllConnections(3_000L)
            connectivityEpoch += 1
            if (!alive || controlWatchJob?.isActive != true) {
                startControlPlaneSync()
            } else {
                syncDeviceWatchers(forceRebuild = true)
                refreshAllDeviceProjects()
            }
            val current = destination
            if (current is PrimaryDestination.Conversation &&
                (sessionWatchJob?.isActive != true || activeConversationStale || current.deviceId in pruned)
            ) {
                startConversationWatch(current.deviceId, current.sessionId)
            }
        }
    }

    fun onBackground() {
        isAppForegrounded = false
        hasEnteredBackground = true
        if (debugDemoActive) return
        // Immediately stop background watch streams to save battery (NEVER sends AAP interrupt!).
        cancelAllDeviceWatchers()
        sessionWatchJob?.cancel()
        todoWatchJob?.cancel()
        controlWatchJob?.cancel()
        mainDispatcher?.cancelAllStreams()
        sheetDispatcher?.cancelAllStreams()
        scope.launch {
            control.close()
            tunnelPool.closeAll()
        }
    }

    // ── Authentication ──

    suspend fun signInLocal(serverUrl: String, email: String, password: String) {
        auth.signInLocal(serverUrl, email, password)
    }

    suspend fun enterSignedInWorkspace() {
        auth.activateStoredSession()
    }

    suspend fun prepareOidcAuthorizeUrl(serverUrl: String): String {
        val started = auth.startOidc(serverUrl, AuthSession.DEFAULT_OIDC_REDIRECT_URI)
        pendingOidcServerUrl = serverUrl
        pendingOidcState = started.state
        return started.authorizeUrl
    }

    suspend fun launchOidc(context: Context, serverUrl: String, darkTheme: Boolean) {
        val url = prepareOidcAuthorizeUrl(serverUrl)
        CustomTabsLauncher.open(context, url, darkTheme = darkTheme)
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
        debugDemoActive = false
        scope.launch {
            auth.clientId?.let { runCatching { pushCoordinator.unregister(it) } }
            auth.signOut()
        }
    }

    // ── Control Plane + Per-Device Live `watch_sessions` (`e868433ff`) ──

    fun isDevicePaired(deviceId: String): Boolean = trustStore.record(deviceId) != null

    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean {
        if (device.presence != "online") return false
        return if (device.modeHint == "encrypted") isDevicePaired(device.id) else true
    }

    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        val rec = trustStore.record(device.id) ?: return false
        if (rec.requireE2ee && device.modeHint != "encrypted") return true
        val hint = device.e2ePublicKeyHint
        return !hint.isNullOrBlank() && hint != rec.devicePub
    }

    /**
     * Unified device display name fallback order (PR #1046):
     * `settings.device_name` -> control-plane `device.name` -> `status.device_name` -> cleaned `hostname` -> `device_id`.
     */
    fun resolveDeviceName(deviceId: String): String {
        val dev = devices.firstOrNull { it.id == deviceId }
        val info = deviceInfoById[deviceId]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName = info?.settings?.deviceName,
            deviceName = dev?.name,
            statusName = info?.status?.deviceName,
            hostname = info?.status?.hostname,
            deviceId = deviceId,
        )
    }

    fun pairedClientsRevision(deviceId: String): Int =
        deviceInfoById[deviceId]?.pairedClientsRevision ?: 0

    fun activateEncryptedDevice(deviceId: String) {
        if (isDevicePaired(deviceId)) {
            activatedEncryptedDevices.add(deviceId)
        }
    }

    private fun startControlPlaneSync() {
        controlWatchJob?.cancel()
        controlWatchJob = scope.launch {
            var attempt = 0
            while (isActive && auth.isSignedIn) {
                try {
                    control.watchDevices().collect { ev ->
                        attempt = 0
                        lastError = null
                        devicesError = null
                        devicesLoaded = true
                        applyDeviceEvent(ev)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    val msg = err.message ?: "无法连接控制面"
                    lastError = msg
                    devicesError = msg
                    delay((1_500L shl attempt.coerceAtMost(4)).coerceAtMost(20_000L))
                    attempt += 1
                }
            }
        }
        scope.launch { refreshAllSessions() }
    }

    private fun applyDeviceEvent(ev: WatchDevicesEvent) {
        when (ev.type) {
            "snapshot" -> applyDevicesSnapshot(ev.devices.orEmpty())
            "upsert" -> {
                val nextDev = ev.device ?: return
                applyDeviceUpsert(nextDev)
            }
            "remove" -> {
                val id = ev.deviceId ?: return
                applyDeviceRemoved(id)
            }
            else -> return
        }
    }

    private fun applyDevicesSnapshot(nextList: List<ListDevicesResponseDeviceRecord>) {
        val prevById = devices.associateBy { it.id }
        val nextIds = nextList.map { it.id }.toSet()

        // Clean up any device that disappeared from the authoritative snapshot.
        for (oldId in prevById.keys) {
            if (oldId !in nextIds) {
                cleanupRemovedDevice(oldId)
            }
        }

        devices = nextList
        tunnelPool.updateDeviceHints(nextList)
        cache.saveDevices(nextList)
        syncTrustHintsAndAppearance(nextList)

        if (prevById.isNotEmpty()) {
            for (dev in nextList) {
                applyDeviceTransition(prevById[dev.id], dev, skipNormalRefresh = true)
            }
        }

        mergeState = SessionMerge.retainDevices(mergeState, nextIds)
        projectsByDevice = projectsByDevice.filterKeys { it in nextIds }
        deviceInfoById = deviceInfoById.filterKeys { it in nextIds }
        sortModeByDevice = sortModeByDevice.filterKeys { it in nextIds }
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice.filterKeys { it in nextIds }

        syncDeviceWatchers(forceRebuild = false)
        refreshAllDeviceProjects()
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
    }

    private fun applyDeviceUpsert(nextDev: ListDevicesResponseDeviceRecord) {
        val prevDev = devices.firstOrNull { it.id == nextDev.id }
        val nextList = if (prevDev != null) {
            devices.map { if (it.id == nextDev.id) nextDev else it }
        } else {
            devices + nextDev
        }
        devices = nextList
        tunnelPool.updateDeviceHints(listOf(nextDev))
        cache.saveDevices(nextList)
        syncTrustHintsAndAppearance(listOf(nextDev))

        val transition = applyDeviceTransition(prevDev, nextDev, skipNormalRefresh = false)
        syncDeviceWatchers(forceRebuild = false)
        if (transition.appearanceChanged || prevDev == null || prevDev.presence != nextDev.presence || prevDev.modeHint != nextDev.modeHint) {
            pushDevicesToActiveWebViews()
            refreshLiveUpdatesForDeviceChange()
        }
    }

    private fun applyDeviceRemoved(deviceId: String) {
        cleanupRemovedDevice(deviceId)
        devices = devices.filterNot { it.id == deviceId }
        cache.saveDevices(devices)
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
    }

    private fun cleanupRemovedDevice(deviceId: String) {
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceWatchers.remove(deviceId)?.cancel()
        slicePersistJobs.remove(deviceId)?.cancel()
        tunnelPool.removeDeviceHints(deviceId)
        scope.launch { tunnelPool.invalidate(deviceId) }
        deviceInfoById = deviceInfoById - deviceId
        projectsByDevice = projectsByDevice - deviceId
        sortModeByDevice = sortModeByDevice - deviceId
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
        activatedEncryptedDevices.remove(deviceId)
        mergeState = SessionMerge.removeDevice(mergeState, deviceId)
        cache.removeSessionSlice(deviceId)
        val conv = destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            sessionWatchJob?.cancel()
            todoWatchJob?.cancel()
            clearActiveConversation()
        }
    }

    private fun syncTrustHintsAndAppearance(list: List<ListDevicesResponseDeviceRecord>) {
        var trustChanged = false
        var nextInfoMap = deviceInfoById
        for (dev in list) {
            if (trustStore.updateNameHint(dev.id, dev.name)) {
                trustChanged = true
            }
            val currentInfo = nextInfoMap[dev.id]
            if (currentInfo != null) {
                val patched = currentInfo.patchAppearance(
                    name = dev.name,
                    hasColorPatch = true,
                    color = dev.color,
                )
                if (patched !== currentInfo) {
                    nextInfoMap = nextInfoMap + (dev.id to patched)
                }
            }
        }
        if (nextInfoMap !== deviceInfoById) {
            deviceInfoById = nextInfoMap
        }
        if (trustChanged) {
            trustStoreRevision += 1
        }
    }

    private fun applyDeviceTransition(
        prevDev: ListDevicesResponseDeviceRecord?,
        nextDev: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Boolean,
    ): dev.agentsanywhere.v3.core.sync.DeviceUpsertTransition {
        val id = nextDev.id
        val hasTrust = isDevicePaired(id)
        val isActivatedEncrypted = hasTrust && (id in activatedEncryptedDevices)
        val transition = DeviceSync.classifyDeviceUpsertTransition(
            prev = prevDev,
            next = nextDev,
            hasTrust = hasTrust,
            isActivatedEncrypted = isActivatedEncrypted,
        )

        if (transition.wentOffline) {
            deviceSessionWatchers.remove(id)?.cancel()
            deviceWatchers.remove(id)?.cancel()
            scope.launch { tunnelPool.invalidate(id) }
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            deviceInfoById[id]?.let { existing ->
                deviceInfoById = deviceInfoById + (id to existing.clearError())
            }
            // Preserve cached sessions read-only while marking slice offline & stale.
            mergeState = SessionMerge.markDeviceOffline(mergeState, id)
        }

        if (transition.switchedToEncryptedUnpaired) {
            // E2EE zero-plaintext-residue redline: close tunnel and purge all cached plaintext data.
            deviceSessionWatchers.remove(id)?.cancel()
            deviceWatchers.remove(id)?.cancel()
            slicePersistJobs.remove(id)?.cancel()
            scope.launch { tunnelPool.invalidate(id) }
            deviceInfoById = deviceInfoById - id
            projectsByDevice = projectsByDevice - id
            sortModeByDevice = sortModeByDevice - id
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            mergeState = SessionMerge.removeDevice(mergeState, id)
            cache.removeSessionSlice(id)
            val conv = destination as? PrimaryDestination.Conversation
            if (conv?.deviceId == id) {
                sessionWatchJob?.cancel()
                todoWatchJob?.cancel()
                clearActiveConversation()
                sasPairingSheet = SasPairingUiState.Ready(id, resolveDeviceName(id))
            }
        }

        if (transition.switchedToNormal) {
            deviceSessionWatchers.remove(id)?.cancel()
            deviceWatchers.remove(id)?.cancel()
            scope.launch { tunnelPool.invalidate(id) }
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            deviceInfoById[id]?.let { existing ->
                deviceInfoById = deviceInfoById + (id to existing.clearError())
            }
        }

        if (transition.shouldAutoReconnectEncrypted) {
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            deviceInfoById[id]?.let { existing ->
                deviceInfoById = deviceInfoById + (id to existing.clearError())
            }
            scope.launch {
                runCatching { tunnelPool.tunnel(id, forceRefresh = true) }
                    .onFailure { err ->
                        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (id to (err.message ?: "重连加密设备失败"))
                    }
                refreshDeviceProjects(id)
                restartWatchersForDevice(id)
                val conv = destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id && (sessionWatchJob?.isActive != true || activeConversationStale)) {
                    startConversationWatch(conv.deviceId, conv.sessionId)
                }
            }
        }

        if (transition.shouldRefreshNormalOnline && !skipNormalRefresh) {
            deviceInfoById[id]?.let { existing ->
                deviceInfoById = deviceInfoById + (id to existing.clearError())
            }
            scope.launch {
                refreshDeviceProjects(id)
                restartWatchersForDevice(id)
                val conv = destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id && (sessionWatchJob?.isActive != true || activeConversationStale)) {
                    startConversationWatch(conv.deviceId, conv.sessionId)
                }
            }
        }

        return transition
    }

    private fun cancelAllDeviceWatchers() {
        val sessionJobs = deviceSessionWatchers.values.toList()
        deviceSessionWatchers.clear()
        sessionJobs.forEach { it.cancel() }

        val devJobs = deviceWatchers.values.toList()
        deviceWatchers.clear()
        devJobs.forEach { it.cancel() }
    }

    private fun restartWatchersForDevice(deviceId: String) {
        if (debugDemoActive || !isAppForegrounded) return
        val dev = devices.firstOrNull { it.id == deviceId } ?: return
        if (!isDeviceAccessible(dev)) return
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceWatchers.remove(deviceId)?.cancel()
        deviceSessionWatchers[deviceId] = scope.launch { runDeviceSessionsWatchLoop(deviceId) }
        deviceWatchers[deviceId] = scope.launch { runDeviceWatchLoop(deviceId) }
    }

    private fun syncDeviceWatchers(forceRebuild: Boolean) {
        if (debugDemoActive || !isAppForegrounded) return
        val desired = devices.filter(::isDeviceAccessible).map { it.id }.toSet()
        for (existingId in deviceSessionWatchers.keys.toList()) {
            if (forceRebuild || existingId !in desired) {
                deviceSessionWatchers.remove(existingId)?.cancel()
            }
        }
        for (existingId in deviceWatchers.keys.toList()) {
            if (forceRebuild || existingId !in desired) {
                deviceWatchers.remove(existingId)?.cancel()
            }
        }
        for (deviceId in desired) {
            if (deviceSessionWatchers[deviceId]?.isActive != true) {
                deviceSessionWatchers[deviceId] = scope.launch {
                    runDeviceSessionsWatchLoop(deviceId)
                }
            }
            if (deviceWatchers[deviceId]?.isActive != true) {
                deviceWatchers[deviceId] = scope.launch {
                    runDeviceWatchLoop(deviceId)
                }
            }
        }
    }

    private suspend fun runDeviceSessionsWatchLoop(deviceId: String) {
        var attempt = 0
        while (scope.isActive && auth.isSignedIn && isAppForegrounded) {
            val dev = devices.firstOrNull { it.id == deviceId }
            if (dev == null || !isDeviceAccessible(dev)) return
            val streamStartedAt = System.currentTimeMillis()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = tunnelPool.openAapSessionsWatchStream(deviceId, summaryOnly = true)
                tunnelId = openedTunnelId
                if (dev.modeHint == "encrypted") {
                    activatedEncryptedDevices.add(deviceId)
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
                }
                flow.collect { ev ->
                    if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                        attempt = 0
                    }
                    val res = SessionMerge.applyWatchEventTracked(mergeState, deviceId, ev)
                    mergeState = res.state
                    if (res.changed) {
                        scheduleSlicePersist(deviceId)
                        syncLiveUpdateFromMerged()
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (DeviceSync.isMethodNotFoundError(err)) {
                    // Older Connector doesn't support watch_sessions; stop reconnecting cleanly.
                    return
                }
                if (err is PairingException) {
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (deviceId to err.message)
                    return
                }
                if (err is PermissionDeniedException) {
                    return
                }
                Log.w(TAG, "watch_sessions($deviceId) dropped: ${err.message}")
                tunnelId?.let { tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !auth.isSignedIn || !isAppForegrounded) return
            if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                attempt = 0
            }
            delay((2_000L shl attempt.coerceAtMost(4)).coerceAtMost(30_000L))
            attempt += 1
        }
    }

    /**
     * Live `aa.v3.Device/watch` stream per accessible online device (PR #1046):
     * - `snapshot` / `projects_updated`: immediately refreshes persistent projects (create/rename/pin/hide/restore/reorder/delete).
     * - `snapshot` / `settings_updated`: patches `deviceInfoById` (preserving `runtimes` & `agentScratchDirs`),
     *   updates `sortModeByDevice`, authoritative device name/color (including `null` clear), `trustStore` name hint,
     *   open Device WebViews, and Live Updates.
     * - `paired_clients_updated`: bumps `pairedClientsRevision` so open Remote & Encryption settings refresh live.
     * - Legacy Connector `method_not_found`: exits gracefully without busy-looping.
     */
    private suspend fun runDeviceWatchLoop(deviceId: String) {
        var attempt = 0
        while (scope.isActive && auth.isSignedIn && isAppForegrounded) {
            val dev = devices.firstOrNull { it.id == deviceId }
            if (dev == null || !isDeviceAccessible(dev)) return
            val streamStartedAt = System.currentTimeMillis()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = tunnelPool.openDeviceWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (dev.modeHint == "encrypted") {
                    activatedEncryptedDevices.add(deviceId)
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
                }
                flow.collect { ev ->
                    if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                        attempt = 0
                    }
                    when (ev.type) {
                        "snapshot", "projects_updated" -> {
                            ev.projects?.let { list ->
                                projectsByDevice = projectsByDevice + (deviceId to list.map(SidebarProjectInput::fromRecord))
                            }
                            if (ev.type == "snapshot") {
                                ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                            }
                        }
                        "settings_updated" -> {
                            ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                        }
                        "paired_clients_updated" -> {
                            val current = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
                            deviceInfoById = deviceInfoById + (deviceId to current.bumpPairedClients())
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (DeviceSync.isMethodNotFoundError(err)) {
                    Log.i(TAG, "Device/watch($deviceId) not supported by older Connector; using fallback polling")
                    return
                }
                if (err is PairingException) {
                    val current = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
                    deviceInfoById = deviceInfoById + (deviceId to current.withError(err.code.wire, err.message))
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (deviceId to err.message)
                    return
                }
                if (err is PermissionDeniedException) {
                    return
                }
                Log.w(TAG, "Device/watch($deviceId) dropped: ${err.message}")
                tunnelId?.let { tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !auth.isSignedIn || !isAppForegrounded) return
            if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                attempt = 0
            }
            delay((1_000L shl attempt.coerceAtMost(4)).coerceAtMost(30_000L))
            attempt += 1
        }
    }

    private fun applyLiveDeviceInfo(deviceId: String, info: DeviceWatchEventDeviceInfo) {
        val currentDev = devices.firstOrNull { it.id == deviceId }
        val prevInfo = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        val patchedInfo = prevInfo.patchFromDeviceInfo(info, fallbackMode = currentDev?.modeHint)
        if (patchedInfo !== prevInfo) {
            deviceInfoById = deviceInfoById + (deviceId to patchedInfo)
        }
        sortModeByDevice = sortModeByDevice + (deviceId to SessionSortMode.fromWire(info.settings.sortMode))

        val nextName = info.settings.deviceName?.trim()?.takeIf { it.isNotEmpty() }
            ?: info.deviceName.trim().takeIf { it.isNotEmpty() }
        val nextColor = DeviceSync.normalizeDeviceColor(info.deviceColor ?: info.settings.deviceColor)

        var appearanceChanged = false
        if (currentDev != null) {
            val resolvedName = nextName ?: currentDev.name
            val colorChanged = DeviceSync.normalizeDeviceColor(currentDev.color) != nextColor
            val nameChanged = currentDev.name != resolvedName
            if (nameChanged || colorChanged) {
                appearanceChanged = true
                val nextDevices = devices.map { d ->
                    if (d.id == deviceId) d.copy(name = resolvedName, color = nextColor) else d
                }
                devices = nextDevices
                cache.saveDevices(nextDevices)
            }
        }
        if (nextName != null && trustStore.updateNameHint(deviceId, nextName)) {
            trustStoreRevision += 1
        }
        if (appearanceChanged) {
            pushDevicesToActiveWebViews()
            refreshLiveUpdatesForDeviceChange()
        }
    }

    /**
     * Subscribes to `aa.v3.Agents/watch` for [deviceId] (used by `NewSessionScreen` for live available agents).
     * Gracefully exits on older Connectors returning `method_not_found`.
     */
    suspend fun watchAgentsForDevice(
        deviceId: String,
        onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit,
    ) {
        var attempt = 0
        val byId = LinkedHashMap<String, AgentsListResponseAgentInfo>()
        while (scope.isActive && auth.isSignedIn && isAppForegrounded) {
            val dev = devices.firstOrNull { it.id == deviceId }
            if (dev == null || !isDeviceAccessible(dev)) return
            val streamStartedAt = System.currentTimeMillis()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = tunnelPool.openAgentsWatchStream(deviceId)
                tunnelId = openedTunnelId
                flow.collect { ev ->
                    if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                        attempt = 0
                    }
                    val updated = DeviceSync.applyAgentsWatchEvent(byId, ev)
                    byId.clear()
                    byId.putAll(updated)
                    val list = byId.values.toList()
                    deviceInfoById[deviceId]?.let { existing ->
                        val synced = existing.syncAgentInfos(list)
                        if (synced !== existing) {
                            deviceInfoById = deviceInfoById + (deviceId to synced)
                        }
                    }
                    onAgentsUpdated(list)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (DeviceSync.isMethodNotFoundError(err) || err is PairingException || err is PermissionDeniedException) {
                    return
                }
                tunnelId?.let { tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !auth.isSignedIn || !isAppForegrounded) return
            if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                attempt = 0
            }
            delay((2_000L shl attempt.coerceAtMost(3)).coerceAtMost(15_000L))
            attempt += 1
        }
    }

    /** Updates device name and/or color (passing `hasColor = true, color = null` clears color) with optimistic sync. */
    suspend fun updateDeviceAppearance(
        deviceId: String,
        name: String? = null,
        hasColor: Boolean = false,
        color: String? = null,
    ) {
        val trimmedName = name?.trim()?.takeIf { it.isNotEmpty() }
        val normalizedColor = if (hasColor) DeviceSync.normalizeDeviceColor(color) else null
        val dev = devices.firstOrNull { it.id == deviceId }
        if (dev != null && isDeviceAccessible(dev)) {
            val payload = buildJsonObject {
                if (trimmedName != null) put("device_name", trimmedName)
                if (hasColor) {
                    if (normalizedColor != null) put("device_color", normalizedColor)
                    else put("device_color", JsonNull)
                }
            }
            if (payload.isNotEmpty()) {
                tunnelPool.invokeWhitelistedUnary(deviceId, "aa.v3.Device", "update_settings", payload)
            }
        } else {
            if (trimmedName != null) control.renameDevice(deviceId, trimmedName)
            if (hasColor) control.setDeviceColor(deviceId, normalizedColor)
        }
        val nextDevices = devices.map { d ->
            if (d.id != deviceId) d
            else d.copy(
                name = trimmedName ?: d.name,
                color = if (hasColor) normalizedColor else d.color,
            )
        }
        devices = nextDevices
        cache.saveDevices(nextDevices)
        deviceInfoById[deviceId]?.let { existing ->
            deviceInfoById = deviceInfoById + (
                deviceId to existing.patchAppearance(
                    name = trimmedName,
                    hasColorPatch = hasColor,
                    color = normalizedColor,
                )
            )
        }
        if (trimmedName != null && trustStore.updateNameHint(deviceId, trimmedName)) {
            trustStoreRevision += 1
        }
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
    }

    private fun scheduleSlicePersist(deviceId: String) {
        slicePersistJobs.remove(deviceId)?.cancel()
        slicePersistJobs[deviceId] = scope.launch {
            delay(SLICE_PERSIST_DEBOUNCE_MS)
            val slice = mergeState.byDevice[deviceId] ?: return@launch
            withContext(Dispatchers.IO) {
                cache.saveSessionSlice(
                    deviceId,
                    DeviceSessionSlicePayload(projects = slice.projects, sessions = slice.sessions),
                )
            }
        }
    }

    fun refreshNow() {
        if (debugDemoActive) return
        scope.launch {
            runCatching {
                val list = control.listDevices()
                devicesLoaded = true
                devicesError = null
                applyDevicesSnapshot(list)
                refreshAllSessions()
            }.onFailure { err ->
                if (err is CancellationException) throw err
                devicesError = err.message ?: "刷新设备失败"
            }
        }
    }

    suspend fun refreshAllSessions() {
        val localE2ee = trustStore.localE2eeDeviceIds()
        try {
            val results = control.listSessionsOnce()
            for (r in results) {
                // Never overwrite a device already fed by a live direct `watch_sessions` stream (`e868433ff`).
                if (mergeState.hasLiveTunnelSlice(r.deviceId)) continue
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
                    scheduleSlicePersist(r.deviceId)
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            Log.w(TAG, "Control plane listSessionsOnce failed: ${err.message}")
        }

        syncDeviceWatchers(forceRebuild = false)
        refreshAllDeviceProjects()
        syncLiveUpdateFromMerged()
    }

    private fun refreshAllDeviceProjects() {
        for (dev in devices) {
            if (isDeviceAccessible(dev)) {
                scope.launch { refreshDeviceProjects(dev.id) }
            }
        }
    }

    suspend fun refreshDeviceProjects(deviceId: String) {
        if (debugDemoActive) return
        runCatching {
            val resp = tunnelPool.withDeviceClient(deviceId) { it.listProjects(includeArchived = true) }
            projectsByDevice = projectsByDevice + (deviceId to resp.projects.map(SidebarProjectInput::fromRecord))
            val info = runCatching { tunnelPool.withDeviceClient(deviceId) { it.info() } }.getOrNull()
            if (info != null) {
                val dev = devices.firstOrNull { it.id == deviceId }
                val prevInfo = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
                deviceInfoById = deviceInfoById + (deviceId to prevInfo.patchFromDeviceInfo(info, fallbackMode = dev?.modeHint))
                sortModeByDevice = sortModeByDevice + (deviceId to SessionSortMode.fromWire(info.settings.sortMode))
            }
        }
    }

    // ── SidebarTree Helpers & Unified Hide / Recovery (`5f44a9843`) ──

    fun sidebarSections(
        deviceIds: List<String>,
        filterDeviceId: String = "all",
        filterAgentId: String = "all",
    ): SidebarSections = SidebarTree.buildProjects(
        deviceIds = deviceIds,
        sessions = mergedSessions,
        projectsByDevice = projectsByDevice,
        sortModeByDevice = sortModeByDevice,
        globalSortOverride = SessionSortMode.fromWire(sortMode),
        filterDeviceId = filterDeviceId,
        filterAgentId = filterAgentId,
    )

    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems =
        SidebarTree.collectHiddenItemsForDevice(
            deviceId = deviceId,
            sessions = mergedSessions,
            records = projectsByDevice[deviceId].orEmpty(),
        )

    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) {
        val prevRec = projectsByDevice[deviceId].orEmpty().firstOrNull {
            (projectId != null && it.id == projectId) || SidebarTree.projectCwdOf(it.cwd) == SidebarTree.projectCwdOf(cwd)
        }
        val wasPinned = prevRec?.pinned == true
        scope.launch {
            try {
                val resolvedId = if (debugDemoActive) {
                    projectId ?: "demo-proj-${cwd.hashCode()}"
                } else {
                    projectId ?: tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                }
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) {
                        it.updateProject(id = resolvedId, pinned = false, archived = true)
                    }
                }
                val updated = projectsByDevice[deviceId].orEmpty().let { list ->
                    if (list.any { it.id == resolvedId }) {
                        list.map { if (it.id == resolvedId) it.copy(archived = true, pinned = false) else it }
                    } else {
                        list + SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = false, archived = true)
                    }
                }
                projectsByDevice = projectsByDevice + (deviceId to updated)
                showToast(
                    message = "已隐藏项目「$name」",
                    actionLabel = "撤销",
                    onAction = { restoreProject(deviceId, resolvedId, restorePinned = wasPinned) },
                )
            } catch (err: Throwable) {
                showToast(err.message ?: "隐藏项目失败", "danger")
            }
        }
    }

    fun restoreProject(deviceId: String, projectId: String, restorePinned: Boolean = false) {
        scope.launch {
            try {
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) {
                        it.updateProject(id = projectId, pinned = if (restorePinned) true else null, archived = false)
                    }
                }
                projectsByDevice = projectsByDevice + (
                    deviceId to projectsByDevice[deviceId].orEmpty().map {
                        if (it.id == projectId) it.copy(archived = false, pinned = if (restorePinned) true else it.pinned) else it
                    }
                )
                showToast("已恢复项目显示", "success")
            } catch (err: Throwable) {
                showToast(err.message ?: "恢复项目失败", "danger")
            }
        }
    }

    fun hideSession(deviceId: String, sessionId: String) {
        val current = mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId } ?: return
        val wasPinned = current.pinned
        scope.launch {
            try {
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) { client ->
                        if (wasPinned) client.setSessionPinned(sessionId, false)
                        client.setSessionArchived(sessionId, archived = true)
                    }
                }
                mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, pinned = false, archived = true)
                scheduleSlicePersist(deviceId)
                if (destination == PrimaryDestination.Conversation(deviceId, sessionId)) {
                    destination = PrimaryDestination.NewSession()
                    clearActiveConversation()
                }
                showToast(
                    message = "已隐藏对话「${current.title.ifBlank { "未命名对话" }}」",
                    actionLabel = "撤销",
                    onAction = { restoreSession(deviceId, sessionId, restorePinned = wasPinned) },
                )
            } catch (err: Throwable) {
                showToast(err.message ?: "隐藏对话失败", "danger")
            }
        }
    }

    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) {
        val session = mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
        val hiddenParent = session?.let {
            SidebarTree.findHiddenParentProject(it, projectsByDevice[deviceId].orEmpty())
        }
        scope.launch {
            try {
                if (hiddenParent != null) {
                    if (!debugDemoActive) {
                        tunnelPool.withDeviceClient(deviceId) { it.updateProject(id = hiddenParent.id, archived = false) }
                    }
                    projectsByDevice = projectsByDevice + (
                        deviceId to projectsByDevice[deviceId].orEmpty().map {
                            if (it.id == hiddenParent.id) it.copy(archived = false) else it
                        }
                    )
                }
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) { client ->
                        client.setSessionArchived(sessionId, archived = false)
                        if (restorePinned) client.setSessionPinned(sessionId, true)
                    }
                }
                mergeState = SessionMerge.patchSessionMeta(
                    mergeState,
                    deviceId,
                    sessionId,
                    pinned = if (restorePinned) true else null,
                    archived = false,
                )
                scheduleSlicePersist(deviceId)
                val msg = if (hiddenParent != null) {
                    "已恢复对话，并同时恢复所属项目「${hiddenParent.name}」"
                } else {
                    "已恢复对话显示"
                }
                showToast(msg, "success")
            } catch (err: Throwable) {
                showToast(err.message ?: "恢复对话失败", "danger")
            }
        }
    }

    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) {
        scope.launch {
            try {
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, pinned) }
                }
                mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, pinned = pinned)
                scheduleSlicePersist(deviceId)
            } catch (err: Throwable) {
                showToast(err.message ?: "更新置顶状态失败", "danger")
            }
        }
    }

    fun renameSession(deviceId: String, sessionId: String, newTitle: String) {
        val trimmed = newTitle.trim()
        if (trimmed.isEmpty()) return
        scope.launch {
            try {
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) { it.renameSession(sessionId, trimmed) }
                }
                mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, title = trimmed)
                if (activeSession?.id == sessionId) {
                    activeSession = activeSession?.copy(title = trimmed)
                }
                scheduleSlicePersist(deviceId)
            } catch (err: Throwable) {
                showToast(err.message ?: "重命名失败", "danger")
            }
        }
    }

    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) {
        scope.launch {
            try {
                val resolvedId = if (debugDemoActive) {
                    projectId ?: "demo-proj-${cwd.hashCode()}"
                } else {
                    projectId ?: tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                }
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) { it.updateProject(id = resolvedId, pinned = pinned) }
                }
                projectsByDevice = projectsByDevice + (
                    deviceId to projectsByDevice[deviceId].orEmpty().let { list ->
                        if (list.any { it.id == resolvedId }) {
                            list.map { if (it.id == resolvedId) it.copy(pinned = pinned) else it }
                        } else {
                            list + SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = pinned)
                        }
                    }
                )
            } catch (err: Throwable) {
                showToast(err.message ?: "更新项目置顶失败", "danger")
            }
        }
    }

    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) {
        val trimmed = newName.trim()
        if (trimmed.isEmpty() || trimmed == currentName) return
        scope.launch {
            try {
                val resolvedId = if (debugDemoActive) {
                    projectId ?: "demo-proj-${cwd.hashCode()}"
                } else {
                    projectId ?: tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = currentName).id }
                }
                if (!debugDemoActive) {
                    tunnelPool.withDeviceClient(deviceId) { it.updateProject(id = resolvedId, name = trimmed) }
                }
                projectsByDevice = projectsByDevice + (
                    deviceId to projectsByDevice[deviceId].orEmpty().let { list ->
                        if (list.any { it.id == resolvedId }) {
                            list.map { if (it.id == resolvedId) it.copy(name = trimmed) else it }
                        } else {
                            list + SidebarProjectInput(id = resolvedId, cwd = cwd, name = trimmed, pinned = false, manual = true)
                        }
                    }
                )
                showToast("已重命名项目", "success")
            } catch (err: Throwable) {
                showToast(err.message ?: "重命名项目失败", "danger")
            }
        }
    }

    fun createProject(deviceId: String, cwd: String, name: String? = null) {
        val trimmedCwd = cwd.trim()
        if (trimmedCwd.isEmpty()) return
        scope.launch {
            try {
                val record = if (debugDemoActive) {
                    null
                } else {
                    tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = trimmedCwd, name = name?.trim()?.ifEmpty { null }) }
                }
                val resolvedId = record?.id ?: "demo-proj-${trimmedCwd.hashCode()}"
                val resolvedName = record?.name ?: name?.trim()?.ifEmpty { null }
                    ?: trimmedCwd.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifBlank { trimmedCwd }
                val entry = SidebarProjectInput(
                    id = resolvedId,
                    cwd = record?.cwd ?: trimmedCwd,
                    name = resolvedName,
                    pinned = record?.pinned ?: false,
                    sortKey = record?.sortKey ?: "",
                    archived = false,
                    manual = true,
                )
                projectsByDevice = projectsByDevice + (
                    deviceId to (projectsByDevice[deviceId].orEmpty().filterNot { it.id == resolvedId } + entry)
                )
                showToast("已添加项目「$resolvedName」", "success")
            } catch (err: Throwable) {
                showToast(err.message ?: "添加项目失败", "danger")
            }
        }
    }

    fun markAllSessionsRead() {
        val unreadList = visibleMergedSessions.filter { it.unread }
        if (unreadList.isEmpty()) return
        var nextMerge = mergeState
        val touchedDevices = LinkedHashSet<String>()
        for (s in unreadList) {
            nextMerge = SessionMerge.patchSessionMeta(nextMerge, s.deviceId, s.id, unread = false)
            touchedDevices += s.deviceId
        }
        mergeState = nextMerge
        for (devId in touchedDevices) scheduleSlicePersist(devId)
        if (debugDemoActive) return
        scope.launch {
            for (s in unreadList) {
                runCatching {
                    tunnelPool.withDeviceClient(s.deviceId) { it.markSessionRead(s.id, unread = false) }
                }
            }
        }
    }

    // ── Navigation ──

    /** Serializes devices with explicit `"color": null` so WebView `MobileEmbedProviders` clears stale cached colors. */
    fun devicesJsonForBridge(): JsonElement =
        AAJsonExplicitNulls.encodeToJsonElement(ListSerializer(ListDevicesResponseDeviceRecord.serializer()), devices)

    private fun pushDevicesToActiveWebViews() {
        val dest = destination
        if (dest is PrimaryDestination.Device && webPool.main.isReady) {
            val isEnc = tunnelPool.requiresE2ee(dest.deviceId)
            webPool.main.send(
                NativeToWebMessage.ChromeRoute(
                    BridgeRoute(
                        kind = "device",
                        deviceId = dest.deviceId,
                        tab = dest.initialTab,
                        encrypted = isEnc,
                        paired = if (isEnc) isDevicePaired(dest.deviceId) else null,
                        me = auth.currentUser?.label,
                        userId = auth.currentUser?.id,
                        devices = devicesJsonForBridge(),
                    ),
                ),
            )
        }
    }

    private fun refreshLiveUpdatesForDeviceChange() {
        val activeConv = destination as? PrimaryDestination.Conversation
        if (activeConv != null && activeSession != null) {
            syncLiveUpdateFromActive(activeConv.deviceId, activeConv.sessionId)
        } else {
            syncLiveUpdateFromMerged()
        }
    }

    fun openConversation(deviceId: String, sessionId: String) {
        activeMenu = null
        drawerOpen = false
        activateEncryptedDevice(deviceId)
        destination = PrimaryDestination.Conversation(deviceId, sessionId)
        val wasUnread = mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == sessionId }?.unread == true
        if (wasUnread) {
            mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, unread = false)
            scheduleSlicePersist(deviceId)
            if (!debugDemoActive) {
                scope.launch {
                    runCatching {
                        tunnelPool.withDeviceClient(deviceId) { it.markSessionRead(sessionId, unread = false) }
                    }
                }
            }
        }
        val isEncrypted = tunnelPool.requiresE2ee(deviceId)
        webPool.main.navigate(
            BridgeRoute(
                kind = "chat",
                deviceId = deviceId,
                sessionId = sessionId,
                encrypted = isEncrypted,
                paired = if (isEncrypted) isDevicePaired(deviceId) else null,
                me = auth.currentUser?.label,
                userId = auth.currentUser?.id,
            ),
        )
        if (!debugDemoActive) {
            startConversationWatch(deviceId, sessionId)
        }
    }

    fun openDevice(deviceId: String, tab: String? = null) {
        activeMenu = null
        drawerOpen = false
        sessionWatchJob?.cancel()
        todoWatchJob?.cancel()
        clearActiveConversation()
        val device = devices.firstOrNull { it.id == deviceId }
        if (device != null && device.modeHint == "encrypted" && !isDevicePaired(deviceId)) {
            sasPairingSheet = SasPairingUiState.Ready(deviceId, resolveDeviceName(deviceId))
            return
        }
        activateEncryptedDevice(deviceId)
        val isEncrypted = tunnelPool.requiresE2ee(deviceId)
        destination = PrimaryDestination.Device(deviceId, tab)
        webPool.main.navigate(
            BridgeRoute(
                kind = "device",
                deviceId = deviceId,
                tab = tab,
                encrypted = isEncrypted,
                paired = if (isEncrypted) isDevicePaired(deviceId) else null,
                me = auth.currentUser?.label,
                userId = auth.currentUser?.id,
                devices = devicesJsonForBridge(),
            ),
        )
    }

    fun openDrive(path: String = "/") {
        activeMenu = null
        drawerOpen = false
        sessionWatchJob?.cancel()
        todoWatchJob?.cancel()
        clearActiveConversation()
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

    fun openNewConversation(deviceId: String? = null, agentId: String? = null, cwd: String? = null) {
        activeMenu = null
        drawerOpen = false
        sessionWatchJob?.cancel()
        todoWatchJob?.cancel()
        clearActiveConversation()
        newSessionPrefill = NewSessionPrefill(deviceId, agentId, cwd)
        destination = PrimaryDestination.NewSession(deviceId, agentId, cwd)
    }

    fun openDeviceSettings(deviceId: String, section: DeviceSettingsSection? = null) {
        activeMenu = null
        drawerOpen = false
        deviceSettingsRequest = DeviceSettingsRequest(deviceId = deviceId, initialSection = section)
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
                paired = if (tunnelPool.requiresE2ee(conv.deviceId)) isDevicePaired(conv.deviceId) else null,
                userId = auth.currentUser?.id,
            ),
        )
    }

    private fun replayCurrentRouteToMain() {
        when (val d = destination) {
            is PrimaryDestination.NewSession -> Unit
            is PrimaryDestination.Conversation -> {
                val isEnc = tunnelPool.requiresE2ee(d.deviceId)
                webPool.main.navigate(
                    BridgeRoute(
                        kind = "chat",
                        deviceId = d.deviceId,
                        sessionId = d.sessionId,
                        encrypted = isEnc,
                        paired = if (isEnc) isDevicePaired(d.deviceId) else null,
                        me = auth.currentUser?.label,
                        userId = auth.currentUser?.id,
                    ),
                )
                activeSnapshotRaw?.let { snap ->
                    webPool.main.send(NativeToWebMessage.AapSnapshot(d.deviceId, d.sessionId, snap))
                }
            }
            is PrimaryDestination.Device -> {
                val isEnc = tunnelPool.requiresE2ee(d.deviceId)
                webPool.main.navigate(
                    BridgeRoute(
                        kind = "device",
                        deviceId = d.deviceId,
                        tab = d.initialTab,
                        encrypted = isEnc,
                        paired = if (isEnc) isDevicePaired(d.deviceId) else null,
                        userId = auth.currentUser?.id,
                        devices = devicesJsonForBridge(),
                    ),
                )
            }
            is PrimaryDestination.Drive -> {
                webPool.main.navigate(BridgeRoute(kind = "drive", path = d.path, userId = auth.currentUser?.id))
            }
        }
    }

    // ── Active Conversation AAP Streaming, Todo Slot Watch & Actions ──

    private fun clearActiveConversation() {
        activeSession = null
        activeLoadState = null
        activeInteractions = emptyList()
        activeQueued = emptyList()
        activeSlots = emptyList()
        activeSnapshotRaw = null
        activeToolItems = emptyMap()
        activeTodoEntries = null
        activeTodoLoading = false
        activeTodoError = null
        activeConversationStale = false
        activeConversationReconnecting = false
        activeConversationErrorBanner = null
    }

    fun reconnectActiveConversation() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        startConversationWatch(conv.deviceId, conv.sessionId)
    }

    private fun startConversationWatch(deviceId: String, sessionId: String) {
        sessionWatchJob?.cancel()
        todoWatchJob?.cancel()
        clearActiveConversation()

        sessionWatchJob = scope.launch {
            var attempt = 0
            while (isActive) {
                try {
                    val flow = tunnelPool.withAapSessions(deviceId) { it.watch(sessionId = sessionId) }
                    flow.collect { env ->
                        attempt = 0
                        activeConversationStale = false
                        activeConversationReconnecting = false
                        env.session?.let { activeSession = it }
                        env.load?.let { activeLoadState = it }
                        env.queued?.let { activeQueued = it }
                        env.interactions?.let { activeInteractions = it }
                        env.snapshotMetadata?.let { meta ->
                            activeSlots = meta.slots
                            val rawSnapshot = (env.raw as? JsonObject)?.get("snapshot")
                            if (rawSnapshot != null) {
                                activeSnapshotRaw = rawSnapshot
                                activeToolItems = InteractionToolContext.indexToolItems(rawSnapshot)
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
                            val rawObj = env.raw as? JsonObject
                            if (rawObj?.get("type")?.let { (it as? JsonPrimitive)?.content } == "item_upsert") {
                                val item = rawObj["item"]
                                val itemObj = item as? JsonObject
                                if ((itemObj?.get("type") as? JsonPrimitive)?.content == "tool") {
                                    val id = (itemObj["id"] as? JsonPrimitive)?.content
                                    if (!id.isNullOrEmpty()) {
                                        activeToolItems = activeToolItems + (id to item)
                                    }
                                }
                            }
                            webPool.main.send(NativeToWebMessage.AapEvent(deviceId, sessionId, env.raw))
                        }
                        syncLiveUpdateFromActive(deviceId, sessionId)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    activeConversationReconnecting = false
                    if (err.code == PairingErrorCode.E2E_NOT_PAIRED) {
                        sasPairingSheet = SasPairingUiState.Ready(deviceId, resolveDeviceName(deviceId))
                    } else {
                        activeConversationErrorBanner = err.message
                    }
                    return@launch
                } catch (_: Throwable) {
                    activeConversationStale = true
                    activeConversationReconnecting = true
                    delay((1_500L shl attempt.coerceAtMost(4)).coerceAtMost(15_000L))
                    attempt += 1
                }
            }
        }
    }

    fun startWatchingTodoSlot(slotId: String) {
        if (debugDemoActive) return
        val conv = destination as? PrimaryDestination.Conversation ?: return
        todoWatchJob?.cancel()
        activeTodoLoading = true
        activeTodoError = null
        todoWatchJob = scope.launch {
            try {
                val flow = tunnelPool.withAapSessions(conv.deviceId) { it.watchSlotRaw(conv.sessionId, slotId) }
                flow.collect { raw ->
                    activeTodoLoading = false
                    activeTodoError = null
                    AapChecklistLogic.parseEntries(raw)?.let { activeTodoEntries = it }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                activeTodoLoading = false
                activeTodoError = err.message ?: "无法加载待办事项"
            }
        }
    }

    fun stopWatchingTodoSlot() {
        todoWatchJob?.cancel()
        todoWatchJob = null
    }

    fun toolContextFor(interaction: AapInteraction): InteractionToolContext {
        val itemId = interaction.itemId ?: return InteractionToolContext.EMPTY
        return InteractionToolContext.extract(activeToolItems[itemId], interaction.title)
    }

    fun sendMessage(
        text: String,
        attachments: List<LocalDraftAttachment> = emptyList(),
        delivery: String = "auto",
    ) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        if (debugDemoActive) {
            showToast("演示模式下已模拟发送", "success")
            return
        }
        scope.launch {
            isSendingMessage = true
            try {
                val parts = mutableListOf<AapContentPart>()
                if (trimmed.isNotEmpty()) parts += AapContentPart.text(trimmed)
                if (attachments.isNotEmpty()) {
                    isUploadingAttachment = true
                    for (att in attachments) {
                        val wp = att.workspacePath
                        if (!wp.isNullOrBlank()) {
                            parts += AapContentPart.fileRef(path = wp, label = att.filename)
                        } else if (att.bytes != null) {
                            val saved = attachmentTransfer.upload(
                                input = AttachmentUploadInput(
                                    filename = att.filename,
                                    mimeType = att.mimeType ?: "application/octet-stream",
                                    data = att.bytes,
                                ),
                                deviceId = conv.deviceId,
                                sessionId = conv.sessionId,
                                cwd = activeSession?.cwd,
                            )
                            parts += saved.toAapContentPart()
                        }
                    }
                    isUploadingAttachment = false
                }
                tunnelPool.withAapSessions(conv.deviceId) {
                    it.send(sessionId = conv.sessionId, parts = parts, delivery = delivery)
                }
            } catch (err: Throwable) {
                showToast(err.message ?: "发送失败", "danger")
            } finally {
                isUploadingAttachment = false
                isSendingMessage = false
            }
        }
    }

    fun executeSlashCommand(command: AapCommand, args: String? = null) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                tunnelPool.withAapSessions(conv.deviceId) {
                    it.runCommand(sessionId = conv.sessionId, commandId = command.id, args = args)
                }
            } catch (err: Throwable) {
                showToast(err.message ?: "执行命令失败", "danger")
            }
        }
    }

    fun compactActiveContext() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        val compactAction = activeSession?.actions?.firstOrNull { it.id == "compact" } ?: return
        scope.launch {
            try {
                tunnelPool.withAapSessions(conv.deviceId) {
                    it.runAction(sessionId = conv.sessionId, actionId = compactAction.id)
                }
                showToast("已开始压缩上下文", "success")
            } catch (err: Throwable) {
                showToast(err.message ?: "压缩上下文失败", "danger")
            }
        }
    }

    fun forkActiveSession() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                val forked = tunnelPool.withAapSessions(conv.deviceId) { it.fork(sessionId = conv.sessionId) }
                showToast("已创建分叉对话", "success")
                openConversation(conv.deviceId, forked.id)
            } catch (err: Throwable) {
                showToast(err.message ?: "分叉对话失败", "danger")
            }
        }
    }

    fun reloadActiveSession() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                tunnelPool.withAapSessions(conv.deviceId) {
                    it.runAction(sessionId = conv.sessionId, actionId = "reload")
                }
                showToast("已重载会话", "success")
            } catch (err: Throwable) {
                showToast(err.message ?: "重载会话失败", "danger")
            }
        }
    }

    fun openRenameConversationPrompt(deviceId: String, sessionId: String, currentTitle: String) {
        renameSessionPrompt = Triple(deviceId, sessionId, currentTitle)
    }

    fun isLiveUpdatePinned(deviceId: String, sessionId: String): Boolean =
        pinnedLiveUpdateKey == "$deviceId:$sessionId"

    fun togglePinLiveUpdate(deviceId: String, sessionId: String) {
        val key = "$deviceId:$sessionId"
        if (pinnedLiveUpdateKey == key) {
            pinnedLiveUpdateKey = null
            showToast("已取消固定实时通知")
        } else {
            pinnedLiveUpdateKey = key
            showToast("已固定到实时通知")
        }
    }

    fun exportLoadedMessagesJson() {
        val artifact = SessionExportBuilder.buildPrettyJson(activeSnapshotRaw, activeSession)
        if (artifact == null) {
            showToast("当前暂无可导出的消息", "warning")
            return
        }
        shareExportArtifact(artifact, mimeType = "application/json")
    }

    fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String = "text/markdown") {
        scope.launch {
            try {
                val file = withContext(Dispatchers.IO) {
                    FileIntentLauncher.writePreviewFile(app, artifact.fileName, artifact.content.toByteArray(Charsets.UTF_8))
                }
                if (!FileIntentLauncher.shareFile(app, file, mimeType)) {
                    showToast("未找到可分享文件的应用", "warning")
                }
            } catch (err: Throwable) {
                showToast(err.message ?: "导出文件失败", "danger")
            }
        }
    }

    fun handoffContextToNewSession(artifact: SessionExportArtifact) {
        val conv = destination as? PrimaryDestination.Conversation
        pendingRecalledDraft = RecalledQueuedDraft(
            text = "以下是上一段对话的上下文摘要，请继续：\n\n${artifact.content}",
            attachmentParts = emptyList(),
        )
        openNewConversation(
            deviceId = conv?.deviceId,
            agentId = activeSession?.agent?.id,
            cwd = activeSession?.cwd,
        )
    }

    fun uploadFilesToDrive(files: List<LocalDraftAttachment>, folder: String) {
        if (files.isEmpty()) return
        showToast("正在上传 ${files.size} 个文件…")
        scope.launch {
            var succeeded = 0
            var lastError: String? = null
            for (att in files) {
                val bytes = att.bytes ?: continue
                try {
                    attachmentTransfer.uploadToDriveFolder(
                        filename = att.filename,
                        mimeType = att.mimeType,
                        data = bytes,
                        folder = folder,
                    )
                    succeeded += 1
                } catch (err: Throwable) {
                    lastError = err.message
                }
            }
            if (succeeded > 0) {
                webPool.main.triggerAction("drive.refresh")
                showToast(if (succeeded == files.size) "已上传 $succeeded 个文件" else "已上传 $succeeded/${files.size} 个文件", "success")
            } else {
                showToast(lastError ?: "上传失败", "danger")
            }
        }
    }

    fun interruptActiveTurn() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                tunnelPool.withAapSessions(conv.deviceId) { it.interrupt(conv.sessionId) }
            } catch (err: Throwable) {
                showToast(err.message ?: "停止失败", "danger")
            }
        }
    }

    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null) {
        if (debugDemoActive) {
            activeInteractions = activeInteractions.filterNot { it.id == interactionId }
            showToast("已响应审批操作", "success")
            return
        }
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                tunnelPool.withAapSessions(conv.deviceId) {
                    it.interact(
                        sessionId = conv.sessionId,
                        interactionId = interactionId,
                        actionId = actionId,
                        input = input,
                    )
                }
            } catch (err: Throwable) {
                showToast(err.message ?: "操作失败", "danger")
            }
        }
    }

    fun updateSelection(selectionId: String, update: AapSelectionUpdate) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        if (debugDemoActive) {
            val nextVal = when (update) {
                is AapSelectionUpdate.Text -> JsonPrimitive(update.value)
                is AapSelectionUpdate.Toggle -> JsonPrimitive(update.value)
                is AapSelectionUpdate.Multi -> JsonPrimitive(update.values.joinToString(","))
            }
            activeSession = activeSession?.copy(
                selections = activeSession?.selections.orEmpty().map {
                    if (it.id == selectionId) it.copy(value = nextVal) else it
                },
            )
            return
        }
        scope.launch {
            try {
                val updated = tunnelPool.withAapSessions(conv.deviceId) {
                    it.setSelections(conv.sessionId, mapOf(selectionId to update))
                }
                activeSession = activeSession?.copy(selections = updated)
            } catch (err: Throwable) {
                showToast(err.message ?: "切换配置失败", "danger")
            }
        }
    }

    fun cancelQueued(queueId: String) {
        if (debugDemoActive) {
            activeQueued = activeQueued.filterNot { it.id == queueId }
            return
        }
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            runCatching {
                tunnelPool.withAapSessions(conv.deviceId) { it.cancelQueued(conv.sessionId, queueId) }
            }.onFailure { showToast(it.message ?: "取消排队失败", "danger") }
        }
    }

    fun promoteQueued(queueId: String, mode: String = "steer") {
        if (debugDemoActive) {
            activeQueued = activeQueued.filterNot { it.id == queueId }
            showToast("已立即插话发送", "success")
            return
        }
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            runCatching {
                tunnelPool.withAapSessions(conv.deviceId) { it.promoteQueued(conv.sessionId, queueId, mode) }
            }.onFailure { showToast(it.message ?: "插话发送失败", "danger") }
        }
    }

    /** Recalls a queued message back into the Composer preserving BOTH text & attachments (`6a2e873cd`). */
    fun recallQueuedForEdit(queued: AapQueuedMessage) {
        val draft = QueuedMessageRecall.extractDraft(queued)
        pendingRecalledDraft = draft
        cancelQueued(queued.id)
    }

    suspend fun searchDeviceFiles(deviceId: String, cwd: String, query: String): List<String> =
        searchDeviceFileEntries(deviceId, cwd, query, maxResults = 15L).map { it.path }

    suspend fun searchDeviceFileEntries(
        deviceId: String,
        cwd: String,
        query: String,
        maxResults: Long = 50L,
    ): List<dev.agentsanywhere.v3.core.generated.FsEntry> =
        runCatching {
            tunnelPool.withDeviceClient(deviceId) { it.fsSearch(cwd = cwd, query = query, maxResults = maxResults) }.entries
        }.getOrDefault(emptyList())

    suspend fun fetchSubscriptionUsage(
        deviceId: String,
        agentId: String,
        refresh: Boolean = false,
    ): dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse =
        tunnelPool.withAgentsClient(deviceId) {
            it.subscriptionUsage(agentId = agentId, refresh = if (refresh) true else null)
        }

    suspend fun loadAgentsForDevice(deviceId: String): List<AapAgentDescriptor> =
        tunnelPool.withAapAgents(deviceId) { it.getAgents() }

    suspend fun inspectContextForDevice(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        draftSelections: Map<String, AapSelectionUpdate>? = null,
    ): AapInspectContextResponse? = runCatching {
        tunnelPool.withAapAgents(deviceId) {
            it.inspectContext(agent = agentId, cwd = cwd, draftSelections = draftSelections)
        }
    }.getOrNull()

    suspend fun listDeviceDirectory(deviceId: String, dirPath: String): FsListResponse =
        tunnelPool.withDeviceClient(deviceId) { it.fsList(dirPath = dirPath) }

    suspend fun readRemoteDeviceFileBytes(deviceId: String, path: String): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        var offset = 0L
        for (chunkIdx in 0 until 64) {
            val chunk = tunnelPool.withDeviceClient(deviceId) {
                it.fsRead(filePath = path, maxBytes = 512L * 1024L, offsetBytes = offset)
            }
            val bytes = if (chunk.encoding == "base64") {
                android.util.Base64.decode(chunk.content, android.util.Base64.DEFAULT)
            } else {
                chunk.content.toByteArray(Charsets.UTF_8)
            }
            out.write(bytes)
            offset += chunk.bytesRead
            if (chunk.eof || chunk.bytesRead <= 0L) break
        }
        return out.toByteArray()
    }

    suspend fun createConversation(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        initialPrompt: String?,
        attachments: List<LocalDraftAttachment> = emptyList(),
        selections: Map<String, AapSelectionUpdate> = emptyMap(),
    ) {
        val parts = mutableListOf<AapContentPart>()
        initialPrompt?.trim()?.takeIf { it.isNotEmpty() }?.let { parts.add(AapContentPart.text(it)) }
        if (attachments.isNotEmpty()) {
            isUploadingAttachment = true
            try {
                for (att in attachments) {
                    if (att.workspacePath != null) {
                        parts.add(AapContentPart.attachment(att.workspacePath, att.mimeType, att.filename, att.sizeBytes))
                    } else if (att.bytes != null) {
                        val uploaded = attachmentTransfer.upload(
                            AttachmentUploadInput(att.filename, att.mimeType, att.bytes),
                            deviceId = deviceId,
                            cwd = cwd,
                        )
                        parts.add(uploaded.toAapContentPart())
                    }
                }
            } finally {
                isUploadingAttachment = false
            }
        }
        // Non-idempotent `sessions.create`: strictly `preDispatchOnly = true` (`a46cf8752`)!
        val created = tunnelPool.withAapSessions(deviceId, preDispatchOnly = true) {
            it.create(
                agent = agentId,
                cwd = cwd?.trim()?.takeIf { c -> c.isNotEmpty() },
                selections = selections.takeIf { s -> s.isNotEmpty() },
                initialParts = parts.takeIf { p -> p.isNotEmpty() },
            )
        }
        val summary = SessionMerge.fromAapSession(deviceId, created.session)
        mergeState = SessionMerge.prependSession(mergeState, summary)
        scheduleSlicePersist(deviceId)
        newConversationOpen = false
        openConversation(deviceId, created.session.id)
    }

    // ── Live Updates Sync ──

    private fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
        val session = activeSession ?: return
        val dev = devices.firstOrNull { it.id == deviceId }
        val phase = when {
            activeInteractions.any { it.blocking } -> LiveUpdatePhase.WAITING_APPROVAL
            session.status == "running" -> LiveUpdatePhase.RUNNING
            session.status == "error" -> LiveUpdatePhase.ERROR
            else -> LiveUpdatePhase.COMPLETED
        }
        if (phase == LiveUpdatePhase.COMPLETED && !activeInteractions.any { it.blocking }) {
            liveUpdates.dismiss()
            return
        }
        val progress = checklistProgress
        liveUpdates.update(
            deviceId = deviceId,
            deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: resolveDeviceName(deviceId),
            deviceColor = dev?.color,
            sessionId = sessionId,
            agentId = session.agent.id,
            agentName = session.agent.title,
            encrypted = tunnelPool.requiresE2ee(deviceId),
            phase = phase,
            rawTitle = session.title,
            rawDetail = progress?.activeText,
            todoDone = progress?.done ?: 0,
            todoTotal = progress?.total ?: 0,
        )
    }

    private fun syncLiveUpdateFromMerged() {
        val activeConv = destination as? PrimaryDestination.Conversation
        val candidates = visibleMergedSessions.mapNotNull { s ->
            val phase = when (s.state) {
                "waiting", "waiting_interaction" -> LiveUpdatePhase.WAITING_APPROVAL
                "running" -> LiveUpdatePhase.RUNNING
                else -> return@mapNotNull null
            }
            LiveUpdateCandidate(
                deviceId = s.deviceId,
                sessionId = s.id,
                phase = phase,
                updatedAtEpoch = runCatching { java.time.Instant.parse(s.updatedAt).epochSecond.toDouble() }.getOrDefault(0.0),
                isForegroundObserved = activeConv?.deviceId == s.deviceId && activeConv.sessionId == s.id,
            )
        }
        val winner = LiveUpdateArbitrator.selectPrimary(candidates) ?: run {
            liveUpdates.dismiss()
            return
        }
        val summary = visibleMergedSessions.firstOrNull { it.deviceId == winner.deviceId && it.id == winner.sessionId } ?: return
        val dev = devices.firstOrNull { it.id == winner.deviceId }
        liveUpdates.update(
            deviceId = winner.deviceId,
            deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: resolveDeviceName(winner.deviceId),
            deviceColor = dev?.color,
            sessionId = winner.sessionId,
            agentId = summary.agent,
            agentName = null,
            encrypted = tunnelPool.requiresE2ee(winner.deviceId),
            phase = winner.phase,
            rawTitle = summary.title,
            rawDetail = null,
            todoDone = 0,
            todoTotal = 0,
            updatedAtEpoch = winner.updatedAtEpoch,
        )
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
                    deviceNameHint = resolveDeviceName(current.deviceId),
                ) {
                    tunnelPool.verifyPairedConnection(current.deviceId)
                }
                activatedEncryptedDevices.add(current.deviceId)
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - current.deviceId
                trustStoreRevision += 1
                sasPairingSheet = SasPairingUiState.Paired(current.deviceId, resolveDeviceName(current.deviceId))
                syncDeviceWatchers(forceRebuild = true)
                refreshDeviceProjects(current.deviceId)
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
        trustStoreRevision += 1
        activatedEncryptedDevices.remove(deviceId)
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceWatchers.remove(deviceId)?.cancel()
        slicePersistJobs.remove(deviceId)?.cancel()
        scope.launch { tunnelPool.invalidate(deviceId) }
        val dev = devices.firstOrNull { it.id == deviceId }
        if (dev?.modeHint == "encrypted") {
            deviceInfoById = deviceInfoById - deviceId
            projectsByDevice = projectsByDevice - deviceId
            mergeState = SessionMerge.removeDevice(mergeState, deviceId)
            cache.removeSessionSlice(deviceId)
        }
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
            is WebToNativeMessage.AapLoadOlder -> {
                scope.launch {
                    try {
                        val slice = tunnelPool.withAapSessions(msg.deviceId) {
                            it.getTimelineRaw(
                                sessionId = msg.sessionId,
                                beforeTurnSeq = msg.beforeTurnSeq,
                                epoch = msg.epoch,
                            )
                        }
                        bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, slice))
                    } catch (err: Throwable) {
                        showToast(err.message ?: "加载历史消息失败", "danger")
                    }
                }
            }
            is WebToNativeMessage.AapInteract -> respondInteraction(msg.interactionId, msg.actionId, msg.input)
            is WebToNativeMessage.AapOpenSlot -> openPanelSheet(tab = "subagent", slotId = msg.slotId)
            is WebToNativeMessage.NavOpenPanel -> {
                if (msg.tab == "close") {
                    closePanelSheet()
                } else {
                    openPanelSheet(msg.tab, msg.path, msg.slotId, msg.terminalId)
                }
            }
            is WebToNativeMessage.NavOpenFile -> {
                val lower = msg.path.lowercase()
                if (lower.endsWith(".pdf") || lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
                    openBinaryFileExternally(msg.deviceId, msg.path)
                } else {
                    openPanelSheet(tab = "file", path = msg.path)
                }
            }
            is WebToNativeMessage.NavOpenSession -> openConversation(msg.deviceId, msg.sessionId)
            is WebToNativeMessage.NavOpenNewSession -> openNewConversation(msg.deviceId, msg.agentId, msg.cwd)
            is WebToNativeMessage.NavOpenDeviceSettings -> openDeviceSettings(msg.deviceId, DeviceSettingsSection.fromWire(msg.section))
            is WebToNativeMessage.NavPairDevice -> {
                sasPairingSheet = SasPairingUiState.Ready(msg.deviceId, resolveDeviceName(msg.deviceId))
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
                acquireSheetBridge().navigate(route)
            }
            is WebToNativeMessage.NavOpenPreview -> CustomTabsLauncher.open(app, msg.url)
            is WebToNativeMessage.NavOpenLink -> CustomTabsLauncher.open(app, msg.url)
            is WebToNativeMessage.NavOpenDrive -> openDrive(msg.refOrPath)
            else -> Unit
        }
    }

    fun copyToClipboard(text: String) {
        val cm = app.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText("Agents Anywhere", text))
    }

    private fun openBinaryFileExternally(deviceId: String, path: String) {
        scope.launch {
            try {
                val res = tunnelPool.withDeviceClient(deviceId) { it.fsRead(filePath = path) }
                val bytes = if (res.encoding == "base64") {
                    Base64.decode(res.content, Base64.DEFAULT)
                } else {
                    res.content.toByteArray(Charsets.UTF_8)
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

    val chatFontScaleMultiplier: Float
        get() = when (chatFontSize) {
            "small" -> 0.88f
            "large" -> 1.12f
            "xl" -> 1.25f
            else -> 1.0f
        }

    fun updateAppearance(mode: String) {
        appearance = mode
        prefs.edit().putString("appearance", mode).apply()
    }

    fun updateChatFontSize(value: String) {
        chatFontSize = value
        prefs.edit().putString("chat_font_size", value).apply()
    }

    fun updateChatDetail(value: String) {
        chatDetail = value
        prefs.edit().putString("chat_detail", value).apply()
        val payload = mapOf("chat_detail" to JsonPrimitive(value))
        webPool.main.send(NativeToWebMessage.ChromePrefs(payload))
        webPool.sheetIfCreated?.send(NativeToWebMessage.ChromePrefs(payload))
    }

    suspend fun fetchDriveQuota(): dev.agentsanywhere.v3.core.auth.DriveQuotaResponse {
        val client = auth.httpClient()
        return try {
            client.driveQuota(auth.validAccessToken(false))
        } catch (err: dev.agentsanywhere.v3.core.auth.ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.driveQuota(auth.validAccessToken(true))
        }
    }

    suspend fun listMcpGrants(): List<dev.agentsanywhere.v3.core.auth.McpGrantItem> {
        val client = auth.httpClient()
        return try {
            client.listMcpGrants(auth.validAccessToken(false))
        } catch (err: dev.agentsanywhere.v3.core.auth.ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.listMcpGrants(auth.validAccessToken(true))
        }
    }

    suspend fun revokeMcpGrant(grantId: String) {
        val client = auth.httpClient()
        try {
            client.revokeMcpGrant(auth.validAccessToken(false), grantId)
        } catch (err: dev.agentsanywhere.v3.core.auth.ControlHttpException) {
            if (!err.isUnauthorized) throw err
            client.revokeMcpGrant(auth.validAccessToken(true), grantId)
        }
    }

    fun updateComposerPlacement(mode: String) {
        composerPlacement = mode
        prefs.edit().putString("composer_placement", mode).apply()
    }

    fun updateSendWhileRunning(mode: String) {
        sendWhileRunning = mode
        prefs.edit().putString("send_while_running", mode).apply()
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

    // ── Debug-only Visual Demo Seeder (for real emulator inspection, NEVER active in Release) ──

    fun applyDebugDemoScreen(screen: String?) {
        if (!BuildConfig.DEBUG || screen.isNullOrBlank()) return
        if (screen in setOf("signin", "qr", "qr_confirm", "manual", "privacy")) {
            debugDemoActive = true
            authState = AuthState.SignedOut
            return
        }
        debugDemoActive = true
        debugForceScrollToBottom = false
        debugTodoExpanded = false
        activeMenu = null
        drawerOpen = false
        settingsOpen = false
        deviceSettingsRequest = null
        sasPairingSheet = null
        newConversationOpen = false

        val demoUser = UserView(id = "usr_demo", email = "t4wefan@gmail.com", displayName = "t4wefan")
        authState = AuthState.SignedIn("https://v3.agents-anywhere.com/api/control", "cid_demo", demoUser)
        devicesLoaded = true
        devices = listOf(
            ListDevicesResponseDeviceRecord(
                id = "dev-mac",
                name = "MacBook Pro 16",
                color = "emerald",
                platform = "macos",
                connectorVersion = "3.0.0",
                modeHint = "normal",
                presence = "online",
                createdAt = "2026-12-01T00:00:00Z",
                lastSeenAt = "2026-12-12T15:00:00Z",
            ),
            ListDevicesResponseDeviceRecord(
                id = "dev-studio",
                name = "Mac Studio · 加密",
                color = "violet",
                platform = "macos",
                connectorVersion = "3.0.0",
                modeHint = "encrypted",
                presence = "online",
                createdAt = "2026-12-01T00:00:00Z",
                lastSeenAt = "2026-12-12T15:00:00Z",
            ),
        )
        projectsByDevice = mapOf(
            "dev-mac" to listOf(
                SidebarProjectInput("p-aa", "/Users/t4wefan/code/Agents-Anywhere", "Agents-Anywhere", pinned = true, manual = true, updatedAt = "2026-12-12T14:00:00Z"),
                SidebarProjectInput("p-hidden", "/Users/t4wefan/code/legacy-poc", "legacy-poc", pinned = false, manual = true, archived = true, updatedAt = "2026-12-10T09:00:00Z"),
            ),
        )
        val demoSessions = listOf(
            MergedSessionSummary(
                id = "antigravity:s0",
                title = "Android v3 全量图标与液态玻璃对齐",
                agent = "antigravity",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/Agents-Anywhere",
                state = "running",
                pinned = true,
                updatedAt = "2026-12-12T15:12:00Z",
            ),
            MergedSessionSummary(
                id = "claude:s1",
                title = "对齐 iOS 液态玻璃输入框与排队条",
                agent = "claude",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/Agents-Anywhere",
                state = "running",
                pinned = true,
                updatedAt = "2026-12-12T15:10:00Z",
            ),
            MergedSessionSummary(
                id = "codex:s2",
                title = "排查 Gradle 与 WebViewAssetLoader CSP",
                agent = "codex",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/Agents-Anywhere",
                state = "waiting",
                unread = true,
                updatedAt = "2026-12-12T14:20:00Z",
            ),
            MergedSessionSummary(
                id = "dsh:s3",
                title = "临时分析 HarmonyOS Sans CJK 字体回退",
                agent = "dsh",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/Documents/Claude",
                state = "idle",
                updatedAt = "2026-12-12T12:00:00Z",
            ),
            MergedSessionSummary(
                id = "pi:s4",
                title = "核对端到端加密 SAS 向量与隧道重试",
                agent = "pi",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/Documents/Claude",
                state = "idle",
                updatedAt = "2026-12-11T09:30:00Z",
            ),
            MergedSessionSummary(
                id = "codex:s-hidden",
                title = "旧版原型日志分析（已隐藏）",
                agent = "codex",
                deviceId = "dev-mac",
                cwd = "/Users/t4wefan/code/legacy-poc",
                state = "idle",
                archived = true,
                updatedAt = "2026-12-10T08:00:00Z",
            ),
        )
        mergeState = SessionMerge.applyEvent(
            SessionMerge.createState(),
            MergeEventSource.CLIENT_TUNNEL,
            MergeDeviceResult("dev-mac", "ok", DeviceSessionSlicePayload(listOf("/Users/t4wefan/code/Agents-Anywhere"), demoSessions)),
            emptySet(),
        )

        destination = PrimaryDestination.Conversation("dev-mac", "claude:s1")
        activeSession = AapSession(
            id = "claude:s1",
            agent = AapAgentRef("claude", "Claude Code"),
            title = "对齐 iOS 液态玻璃输入框与排队条",
            cwd = "/Users/t4wefan/code/Agents-Anywhere",
            status = "running",
            createdAt = "2026-12-12T14:00:00Z",
            updatedAt = "2026-12-12T15:10:00Z",
            capabilities = mapOf(
                "send" to AapCapabilityState(true, true),
                "queue" to AapCapabilityState(true, true),
                "steer" to AapCapabilityState(true, true),
                "interrupt" to AapCapabilityState(true, true),
                "interact" to AapCapabilityState(true, true),
            ),
            selections = listOf(
                AapSelection(
                    id = "model",
                    kind = "single",
                    role = "model",
                    label = "模型",
                    value = JsonPrimitive("claude-opus-4-6"),
                    options = listOf(
                        AapSelectionOption("claude-opus-4-6", "Claude Opus 4.6"),
                        AapSelectionOption("claude-sonnet-4-6", "Claude Sonnet 4.6"),
                    ),
                ),
                AapSelection(
                    id = "effort",
                    kind = "single",
                    role = "effort",
                    label = "推理强度",
                    value = JsonPrimitive("high"),
                    options = listOf(
                        AapSelectionOption("medium", "中"),
                        AapSelectionOption("high", "高"),
                    ),
                ),
                AapSelection(
                    id = "permission",
                    kind = "single",
                    role = "permission",
                    label = "权限模式",
                    value = JsonPrimitive("auto_edit"),
                    options = listOf(
                        AapSelectionOption("ask", "每次询问"),
                        AapSelectionOption("auto_edit", "自动编辑"),
                        AapSelectionOption("full", "完全自动"),
                    ),
                ),
            ),
            usage = AapUsageSummary(contextUsedTokens = 64_000, contextLimitTokens = 200_000),
        )
        activeInteractions = emptyList()
        activeQueued = emptyList()
        activeSlots = emptyList()
        activeTodoEntries = null
        pendingRecalledDraft = null

        // Realistic AAP v0.1 snapshot so the REAL embedded Next.js Thread renders live turns in HarmonyOS Sans SC
        // right behind the Liquid Glass TopBar, ApprovalDock, QueuedMessageBar, and Composer!
        activeSnapshotRaw = buildJsonObject {
            put(
                "session",
                buildJsonObject {
                    put("id", "claude:s1")
                    put("agent", buildJsonObject { put("id", "claude"); put("title", "Claude Code") })
                    put("title", "对齐 iOS 液态玻璃输入框与排队条")
                    put("cwd", "/Users/t4wefan/code/Agents-Anywhere")
                    put("branch", "feat/apk/android-v3-foundation")
                    put("status", "running")
                    put("created_at", "2026-12-12T14:00:00Z")
                    put("updated_at", "2026-12-12T15:10:00Z")
                    put("turn_count", 2)
                },
            )
            put("load", buildJsonObject { put("state", "ready") })
            put("epoch", "ep_demo_1")
            put("has_more", false)
            put("queued", kotlinx.serialization.json.JsonArray(emptyList()))
            put("interactions", kotlinx.serialization.json.JsonArray(emptyList()))
            put("slots", kotlinx.serialization.json.JsonArray(emptyList()))
            put(
                "turns",
                kotlinx.serialization.json.JsonArray(
                    listOf(
                        buildJsonObject {
                            put("id", "turn_1")
                            put("seq", 1)
                            put("status", "completed")
                            put("started_at", "2026-12-12T14:58:00Z")
                            put("ended_at", "2026-12-12T14:59:10Z")
                            put(
                                "items",
                                kotlinx.serialization.json.JsonArray(
                                    listOf(
                                        buildJsonObject {
                                            put("id", "item_u1")
                                            put("seq", 1)
                                            put("type", "user")
                                            put(
                                                "parts",
                                                kotlinx.serialization.json.JsonArray(
                                                    listOf(
                                                        buildJsonObject {
                                                            put("type", "text")
                                                            put("text", "请帮我把 Android v3 的液态玻璃交互、HarmonyOS Sans SC 字体和隧道防竞态机制全部对齐到最新 iOS v3。")
                                                        },
                                                    ),
                                                ),
                                            )
                                        },
                                        buildJsonObject {
                                            put("id", "item_th1")
                                            put("seq", 2)
                                            put("type", "thinking")
                                            put("text", "正在核对 iOS v3 架构蓝图、WebViewAssetLoader 零 Base64 旁路与 Plan B 120Hz 输入框弹簧参数…")
                                        },
                                        buildJsonObject {
                                            put("id", "item_t1")
                                            put("seq", 3)
                                            put("type", "tool")
                                            put("kind", "edit")
                                            put("title", "编辑 android-v3/app/build.gradle.kts")
                                            put("status", "completed")
                                            put("input", buildJsonObject { put("path", "android-v3/app/build.gradle.kts") })
                                            put("output", "已配置 aapt2 ignoreAssetsPattern 保留 Next.js _next/ 静态块，并启用 HarmonyOS Sans SC 单份共享。")
                                        },
                                        buildJsonObject {
                                            put("id", "item_m1")
                                            put("seq", 4)
                                            put("type", "message")
                                            put(
                                                "parts",
                                                kotlinx.serialization.json.JsonArray(
                                                    listOf(
                                                        buildJsonObject {
                                                            put("type", "text")
                                                            put(
                                                                "text",
                                                                "已完成 **Android v3** 核心链路与界面精修，与 `ios-v3` 保持高度一致：\n\n" +
                                                                    "- **单份鸿蒙黑体**：`HarmonyOS Sans SC` 通过本地 TTF 同时驱动 Compose 与 `WebViewAssetLoader /fonts/*`，正文与导航栏字形完全统一。\n" +
                                                                    "- **液态玻璃壳层**：顶栏、排队消息条与 Plan B 输入框保持一致的 `14dp` 边距、`24dp` 连续曲率圆角与临界阻尼形变动画。\n" +
                                                                    "- **隧道并发防竞态**：已按连接实例 ID 精确 `invalidate(ifMatching)` 并启用单飞建连，切后台再唤醒不再出现 `Client is closed`。\n\n" +
                                                                    "```kotlin\n" +
                                                                    "tunnelPool.withTunnel(deviceId) { tunnel ->\n" +
                                                                    "    tunnel.sessions.watchSessions(summaryOnly = true)\n" +
                                                                    "}\n" +
                                                                    "```",
                                                            )
                                                        },
                                                    ),
                                                ),
                                            )
                                        },
                                    ),
                                ),
                            )
                        },
                    ),
                ),
            )
        }

        when (screen) {
            "drawer", "sidebar" -> drawerOpen = true
            "new_session" -> destination = PrimaryDestination.NewSession("dev-mac")
            "settings" -> settingsOpen = true
            "device_settings" -> deviceSettingsRequest = DeviceSettingsRequest("dev-mac", null)
            "device_settings_hidden" -> deviceSettingsRequest = DeviceSettingsRequest("dev-mac", DeviceSettingsSection.HIDDEN)
            "sas" -> sasPairingSheet = SasPairingUiState.ConfirmCode(
                deviceId = "dev-studio",
                deviceName = "Mac Studio · 加密",
                challenge = SasPairingChallenge(
                    pairingId = "pair-demo",
                    deviceId = "dev-studio",
                    devicePub = "demoPub",
                    sasCode = "7K4M-9P2Q",
                    fingerprint = "A3F9:1C0E:88B2:44D1",
                    expiresAt = "2026-12-13T03:00:00Z",
                ),
                remoteStatus = "pending",
            )
            "composer_expanded" -> {
                pendingRecalledDraft = RecalledQueuedDraft(
                    text = "请对比 iOS 与 Android 的展开态输入框、模型与权限胶囊以及上下文占用环",
                    attachmentParts = listOf(
                        AapContentPart.attachment("/tmp/ios_compare.png", "image/png", "ios_compare.png", 184_000),
                    ),
                )
            }
            "queue" -> {
                debugForceScrollToBottom = true
                activeQueued = listOf(
                    AapQueuedMessage(
                        id = "q-1",
                        parts = listOf(
                            AapContentPart.text("顺便验证一下明暗模式下的鸿蒙黑体渲染与液态玻璃对比度"),
                            AapContentPart.attachment("/tmp/shot.png", "image/png", "shot.png", 120_000),
                        ),
                        createdAt = "2026-12-12T15:11:00Z",
                    ),
                    AapQueuedMessage(
                        id = "q-2",
                        parts = listOf(AapContentPart.text("跑完 :core:test 后再构建 Debug APK")),
                        createdAt = "2026-12-12T15:11:10Z",
                    ),
                )
            }
            "todo" -> {
                debugForceScrollToBottom = true
                debugTodoExpanded = true
                activeSlots = listOf(
                    AapSlotSummary(
                        id = "todos",
                        kind = "checklist",
                        role = "checklist",
                        title = "任务清单",
                        status = "running",
                        updatedAt = "2026-12-12T15:11:00Z",
                        ext = mapOf(
                            "aap/checklist_done" to JsonPrimitive(2),
                            "aap/checklist_total" to JsonPrimitive(4),
                            "aap/checklist_active" to JsonPrimitive("构建并校验 Android Debug APK"),
                        ),
                    ),
                )
                activeTodoEntries = listOf(
                    AapChecklistEntry("t1", "同步最新 v3 契约并跑通 25 项核心单测", "completed"),
                    AapChecklistEntry("t2", "统一 Compose 与 WebView 鸿蒙黑体", "completed"),
                    AapChecklistEntry("t3", "构建并校验 Android Debug APK", "in_progress"),
                    AapChecklistEntry("t4", "在模拟器实测明暗主题与交互手感", "pending"),
                )
            }
            "approval" -> {
                activeToolItems = mapOf(
                    "tool-1" to buildJsonObject {
                        put("id", "tool-1")
                        put("type", "tool")
                        put("kind", "execute")
                        put(
                            "input",
                            buildJsonObject {
                                put("command", "./gradlew :core:test :app:assembleDebug")
                                put("cwd", "/Users/t4wefan/code/Agents-Anywhere/android-v3")
                            },
                        )
                    },
                )
                activeInteractions = listOf(
                    AapInteraction(
                        id = "int-demo-1",
                        role = "approval",
                        blocking = true,
                        title = "执行终端命令",
                        summary = "运行核心单元测试与 Debug 安装包编译验证",
                        itemId = "tool-1",
                        actions = listOf(
                            AapInteractionAction(id = "allow_once", label = "允许一次", kind = "button", tone = "accent"),
                            AapInteractionAction(id = "allow_always", label = "本会话始终允许", kind = "button"),
                            AapInteractionAction(id = "deny_once", label = "拒绝", kind = "button", tone = "danger"),
                        ),
                        createdAt = "2026-12-12T15:11:30Z",
                    ),
                )
            }
        }
        replayCurrentRouteToMain()
    }

    companion object {
        private const val TAG = "AAv3State"
        private const val SLICE_PERSIST_DEBOUNCE_MS = 600L
        private const val HEALTHY_WATCH_RESET_MS = 10_000L
    }
}
