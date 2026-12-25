package dev.agentsanywhere.v3

import android.app.Application
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Build
import android.util.Base64
import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonExplicitNulls
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.core.aap.AapAgentRef
import dev.agentsanywhere.v3.core.aap.AapCapabilityState
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapContentPart
import dev.agentsanywhere.v3.core.aap.AapDomainError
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
import dev.agentsanywhere.v3.core.generated.FsMkdirResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.CreateShareInviteRequest
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.HelpCenterUrls
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.auth.UserView
import dev.agentsanywhere.v3.core.auth.resolveUserAvatarUrl
import dev.agentsanywhere.v3.core.bridge.BridgeAnchorRect
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.bridge.BridgeTransportDispatcher
import dev.agentsanywhere.v3.core.bridge.NativeMenuOption
import dev.agentsanywhere.v3.core.bridge.NativeToWebMessage
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.composer.AapChecklistLogic
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.composer.ComposerSelectionDiff
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.bool
import dev.agentsanywhere.v3.core.composer.QueuedMessageRecall
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.composer.exportSessionContext
import dev.agentsanywhere.v3.core.composer.SessionExportBuilder
import dev.anywherelabs.uikit.MenuRequest
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.HiddenDeviceItems
import dev.agentsanywhere.v3.core.merge.MergeDeviceError
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarSections
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.lan.LanAntiDetour
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointKind
import dev.agentsanywhere.v3.core.lan.LanEndpointProber
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanHttpClient
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.lan.LanPairingCoordinator
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.AttachmentUploadInput
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.mesh.LanDeviceRouteResolver
import dev.agentsanywhere.v3.core.push.AuthSessionPushRegistrar
import dev.agentsanywhere.v3.core.push.LiveActivityTracker
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.LiveUpdateProgressSnapshot
import dev.agentsanywhere.v3.core.push.LiveUpdatePrompt
import dev.agentsanywhere.v3.core.push.LiveUpdateSessionEntry
import dev.agentsanywhere.v3.core.push.LocalSessionNotificationKind
import dev.agentsanywhere.v3.core.push.ManualInterruptTracker
import dev.agentsanywhere.v3.core.push.NotificationEventId
import dev.agentsanywhere.v3.core.push.NotificationEventType
import dev.agentsanywhere.v3.core.push.NotificationPolicy
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushSyncState
import dev.agentsanywhere.v3.core.push.SessionWatchNotificationTracker
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.BackgroundKeepAlivePolicy
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncStateMachine
import dev.agentsanywhere.v3.core.sync.DeviceProjectMutationCoordinator
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.KeepAliveDecision
import dev.agentsanywhere.v3.core.sync.KeepAliveSnapshot
import dev.agentsanywhere.v3.core.sync.ProjectDeviceLifecycleToken
import dev.agentsanywhere.v3.core.sync.ProjectMutationResult
import dev.agentsanywhere.v3.core.sync.SessionMetaField
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationCoordinator
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationResult
import dev.agentsanywhere.v3.core.sync.SessionTargetKey
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageEntry
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.sync.UsageFreshness
import dev.agentsanywhere.v3.core.update.ApkSignatureVerdict
import dev.agentsanywhere.v3.core.update.AppUpdateClient
import dev.agentsanywhere.v3.core.update.AppUpdateController
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.AppUpdateVersion
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.InstallChannel
import dev.agentsanywhere.v3.core.update.InstallSourceClassification
import dev.agentsanywhere.v3.data.FileCacheStore
import dev.agentsanywhere.v3.data.KeystoreSecureStore
import dev.agentsanywhere.v3.design.resolveAgentDisplayName
import dev.agentsanywhere.v3.platform.AndroidTelemetryHost
import dev.agentsanywhere.v3.platform.ApkVerificationResult
import dev.agentsanywhere.v3.platform.AppUpdateManager
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.platform.FileIntentLauncher
import java.io.File
import dev.agentsanywhere.v3.push.AndroidJPushTokenProvider
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import dev.agentsanywhere.v3.push.LiveUpdateManager
import dev.agentsanywhere.v3.push.NotificationPrefsStore
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import dev.agentsanywhere.v3.push.PushRuntimeSnapshot
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DeadlineExceededException
import io.github.t4wefan.meshcall.MeshCallException
import io.github.t4wefan.meshcall.MethodNotFoundException
import io.github.t4wefan.meshcall.PermissionDeniedException
import io.github.t4wefan.meshcall.UnauthenticatedException
import io.github.t4wefan.meshcall.UnavailableException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.random.Random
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
    data object Orches : PrimaryDestination
}

internal fun PrimaryDestination.asSessionTargetKey(): SessionTargetKey? =
    (this as? PrimaryDestination.Conversation)?.let { SessionTargetKey(it.deviceId, it.sessionId) }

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
    LAN_CONNECTION("lan", "本地直连", "Wifi"),
    ENCRYPTION("encryption", "远程与加密", "ShieldCheck"),
    PERMISSIONS("permissions", "外部控制", "Zap"),
    SHARING("sharing", "分享", "Users"),
    TELEMETRY("telemetry", "用户体验改进计划", "ShieldCheck"),
    HIDDEN("hidden", "已隐藏", "EyeOff");

    companion object {
        fun fromWire(raw: String?): DeviceSettingsSection? {
            val clean = raw?.trim()?.lowercase() ?: return null
            return when (clean) {
                "general" -> GENERAL
                "lan", "lan_connection", "local-network", "network" -> LAN_CONNECTION
                "encryption", "remote", "security" -> ENCRYPTION
                "permissions", "mcp", "external" -> PERMISSIONS
                "sharing", "share", "collaborators" -> SHARING
                "telemetry", "improvement", "diagnostics" -> TELEMETRY
                "hidden", "archived" -> HIDDEN
                else -> entries.firstOrNull { it.wire.equals(clean, ignoreCase = true) }
            }
        }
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
    data class Ready(
        val deviceId: String,
        val deviceName: String,
        val notice: String? = null,
    ) : SasPairingUiState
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

data class PendingRestoredDraft(
    val draftKey: String,
    val text: String,
    val mentions: List<dev.agentsanywhere.v3.core.composer.ComposerMention>,
    val attachments: List<LocalDraftAttachment>,
    val nonce: Long = System.nanoTime(),
)

/**
 * Application-wide reactive coordinator uniting `:core` protocols with Jetpack Compose,
 * single persistent WebView, live per-device `watch_sessions`, unified hide/recovery,
 * Plan A ApprovalDock, 120Hz Composer + QueuedMessageBar, and Live Updates.
 */
@Stable
class AppState(
    private val app: Application,
    val webPool: WebViewPool,
) {
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val ioScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val bridgeScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var devicesPersistJob: Job? = null
    private var cacheHydrationJob: Job? = null

    val secureStore = KeystoreSecureStore(app)
    val identityStore = ClientIdentityStore(secureStore)
    val auth = AuthSession(secureStore)
    val liveUpdates = LiveUpdateManager(app)

    private val prefs = app.getSharedPreferences("aa.v3.prefs", Context.MODE_PRIVATE)
    val telemetry = AndroidTelemetryHost(
        app = app,
        serverUrlProvider = { if (debugDemoActive) null else auth.serverUrl },
        prefs = prefs,
    )
    private val jpushProvider = AndroidJPushTokenProvider(app)

    private var accountCacheStore = FileCacheStore(app, auth.accountScopeKey())
    var trustStore: TrustStore = TrustStore(secureStore, auth.accountScopeKey())
        private set
    var cache: LocalCache = LocalCache(accountCacheStore)
        private set
    private val detachedUsageScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    var subscriptionUsageStore: SubscriptionUsageStore = createSubscriptionUsageStore(accountCacheStore)
        private set
    private var subscriptionUsageObserverJob: Job? = null

    val control = ControlPlaneClient(auth)
    val lanPeerStore = LanPeerStore(secureStore)
    val lanHttpClient = LanHttpClient()
    val lanProber = LanEndpointProber(lanHttpClient)
    private val lanMeshHttpClient = LanHttpClient.defaultDirectMeshOkHttpClient()
    val lanPairingCoordinator = LanPairingCoordinator(lanHttpClient, lanProber, identityStore)

    @Volatile
    private var lanRouteSnapshot: Map<String, LanDeviceRoute> = emptyMap()

    private val lanRouteResolver = object : LanDeviceRouteResolver {
        override fun resolve(deviceId: String): LanDeviceRoute? = lanRouteSnapshot[deviceId]

        override fun onDirectLanConnected(
            peerDeviceId: String,
            winningEndpoint: LanEndpoint,
            latencyMs: Long,
            hello: LanHelloPayload,
            opened: LanOpenedTunnel,
        ) {
            scope.launch {
                handleDirectLanConnected(peerDeviceId, winningEndpoint, latencyMs, hello, opened)
            }
        }

        override fun onDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean) {
            scope.launch {
                handleDirectLanFailed(peerDeviceId, err, revoked)
            }
        }
    }

    private fun currentUserDisplayName(): String? =
        auth.currentUser?.displayName?.trim()?.takeIf { it.isNotEmpty() } ?: auth.currentUser?.label

    private fun createDeviceTunnelPool(targetTrustStore: TrustStore): DeviceTunnelPool = DeviceTunnelPool(
        issuer = control,
        trustStore = targetTrustStore,
        identityStore = identityStore,
        userDisplayNameProvider = ::currentUserDisplayName,
        lanRouteResolver = lanRouteResolver,
        lanHttpClient = lanHttpClient,
        lanProber = lanProber,
        lanMeshHttpClient = lanMeshHttpClient,
        onConnectionResult = { conn, outcome, latencyMs, err ->
            if (!debugDemoActive) {
                telemetry.recordConnectionResult(conn, outcome, latencyMs, err)
            }
        },
    )

    var tunnelPool: DeviceTunnelPool = createDeviceTunnelPool(trustStore)
        private set
    var sasCoordinator: SasPairingCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
        private set
    var attachmentTransfer: AttachmentTransferService = AttachmentTransferService(
        auth = auth,
        tunnels = tunnelPool,
        onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
    )
        private set
    val pushCoordinator = PushCoordinator(
        registrar = AuthSessionPushRegistrar(auth),
        tokenProvider = jpushProvider,
        deviceLabel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
    )

    // ── Reactive UI state ──
    var authResolved by mutableStateOf(false); private set
    var authState by mutableStateOf<AuthState>(auth.state.value); private set
    var lanOnlyMode by mutableStateOf(prefs.getBoolean(PREF_LAN_ONLY_MODE, false)); private set
    val isSignedInCloud: Boolean get() = authState is AuthState.SignedIn
    val canEnterWorkspace: Boolean get() = isSignedInCloud || lanOnlyMode
    var cloudDevices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList()); private set
    var lanDirectPeers by mutableStateOf<List<LanPeerRecord>>(lanPeerStore.all()); private set
    var lanRuntimeById by mutableStateOf<Map<String, LanPeerRuntimeState>>(emptyMap()); private set
    var lanRelayedByHost by mutableStateOf<Map<String, List<LanRelayedPeerEntry>>>(emptyMap()); private set
    var cloudRelayedByHost by mutableStateOf<Map<String, List<LanRelayedPeerEntry>>>(emptyMap()); private set
    var lanRelayedPeers by mutableStateOf<List<LanRelayedPeerEntry>>(emptyList()); private set
    var devices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList()); private set
    var devicesLoaded by mutableStateOf(false); private set
    var devicesError by mutableStateOf<String?>(null); private set
    var deviceInfoById by mutableStateOf<Map<String, CachedDeviceInfoState>>(emptyMap()); private set
    var deviceUsageSupportedAgents by mutableStateOf<Map<String, Set<String>>>(emptyMap()); private set
    var deviceAgentMetadataLoaded by mutableStateOf<Set<String>>(emptySet()); private set
    var sharedDeviceColors by mutableStateOf<Map<String, String>>(emptyMap()); private set
    var subscriptionUsageRevision by mutableIntStateOf(0); private set
    var trustStoreRevision by mutableIntStateOf(0); private set
    var encryptedConnectionErrorByDevice by mutableStateOf<Map<String, String>>(emptyMap()); private set
    var dismissedNormalFallbackIds by mutableStateOf<Set<String>>(emptySet()); private set
    var manualNormalFallbackDeviceId by mutableStateOf<String?>(null); private set
    var confirmingNormalFallback by mutableStateOf(false); private set
    var unpairConfirmDeviceId by mutableStateOf<String?>(null); private set
    var unpairingDevice by mutableStateOf(false); private set
    var mergeState by mutableStateOf(SessionMerge.createState()); private set
    private val projectsStore = DeviceProjectsStore(DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE)
    private val projectMutations = DeviceProjectMutationCoordinator(
        store = projectsStore,
        currentAccountScope = { currentProjectAccountScope() },
        isDevicePresent = { devId -> devices.any { it.id == devId } },
        onSnapshotChanged = { snapshot -> projectsByDevice = snapshot },
    )
    private val sessionMetaMutations = SessionMetaMutationCoordinator(
        captureLifecycle = { devId -> projectMutations.captureLifecycle(devId) },
        isLifecycleCurrent = { lifecycle -> projectMutations.isLifecycleCurrent(lifecycle) },
        getMergeState = { mergeState },
        setMergeState = { next -> mergeState = next },
        activeConversationTarget = { destination.asSessionTargetKey() },
        getActiveSession = { activeSession },
        setActiveSession = { next -> activeSession = next },
        onSliceMutated = { devId -> scheduleSlicePersist(devId) },
    )
    var projectsByDevice by mutableStateOf<Map<String, List<SidebarProjectInput>>>(emptyMap()); private set
    var sortModeByDevice by mutableStateOf<Map<String, SessionSortMode>>(emptyMap()); private set
    var destination by mutableStateOf<PrimaryDestination>(PrimaryDestination.NewSession()); private set
    var drawerOpen by mutableStateOf(false)
    var splitSidebarOpen by mutableStateOf(true)
    var sortMode by mutableStateOf(prefs.getString("sort_mode", "recent") ?: "recent")
    var appearance by mutableStateOf(prefs.getString("appearance", "system") ?: "system")
    var chatFontSize by mutableStateOf(prefs.getString("chat_font_size", "standard") ?: "standard")
    var chatDetail by mutableStateOf(prefs.getString("chat_detail", "normal") ?: "normal")
    /** Independent step detail level for Subagent tabs inside the workspace panel (defaults to `verbose`, matching Web/iOS PR #1118). */
    var subagentDetail by mutableStateOf(prefs.getString("subagent_detail", "verbose") ?: "verbose")
    var composerPlacement by mutableStateOf(prefs.getString("composer_placement", "auto") ?: "auto")
    var sendWhileRunning by mutableStateOf(prefs.getString("send_while_running", "queue") ?: "queue")
    var mainHasActiveTerminals by mutableStateOf(false); private set
    var sheetHasActiveTerminals by mutableStateOf(false); private set
    private val initialNotifPrefs: NotificationPreferences = NotificationPrefsStore.load(prefs)
    var backgroundKeepAliveEnabled by mutableStateOf(prefs.getBoolean("background_keep_alive", true)); private set
    var keepAliveServiceActive by mutableStateOf(LiveKeepAliveService.isRunning); private set
    var keepAliveTimedOut by mutableStateOf(false); private set
    var pushEnabled by mutableStateOf(initialNotifPrefs.pushEnabled)
    var liveUpdatesEnabled by mutableStateOf(initialNotifPrefs.liveUpdatesEnabled); private set
    var notifyOnApproval by mutableStateOf(initialNotifPrefs.notifyOnApproval); private set
    var notifyOnQuestion by mutableStateOf(initialNotifPrefs.notifyOnQuestion); private set
    var notifyOnComplete by mutableStateOf(initialNotifPrefs.notifyOnComplete); private set
    var notifyOnError by mutableStateOf(initialNotifPrefs.notifyOnError); private set
    var notifySound by mutableStateOf(initialNotifPrefs.notifySound); private set
    var onlyWhenBackground by mutableStateOf(initialNotifPrefs.onlyWhenBackground); private set
    var notifySharedActivity by mutableStateOf(false); private set
    var notificationPrefsSaving by mutableStateOf(false); private set
    var privacyConsented by mutableStateOf(prefs.getBoolean("privacy_consented", false))
    var onboardingCompleted by mutableStateOf(prefs.getBoolean("onboarding_v3_seen", false)); private set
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

    /** What the open conversation's Agent is doing now, for the Live Update / 流体云 card. */
    private val liveActivity = LiveActivityTracker()
    var activeTodoEntries by mutableStateOf<List<AapChecklistEntry>?>(null); private set
    var activeTodoLoading by mutableStateOf(false); private set
    var activeTodoError by mutableStateOf<String?>(null); private set
    var activeConversationStale by mutableStateOf(false); private set
    var activeConversationSyncPhase by mutableStateOf<ConversationSyncPhase>(ConversationSyncPhase.Live); private set
    var debugSyncPhaseOverride by mutableStateOf<ConversationSyncPhase?>(null); private set
    var activeConversationErrorBanner by mutableStateOf<String?>(null)
    private var activeHasMore: Boolean = false
    private var selectionUpdateSeq: Long = 0L
    var isSendingMessage by mutableStateOf(false); private set
    var isUploadingAttachment by mutableStateOf(false); private set
    var isContinuingWithProvider by mutableStateOf(false); private set
    /** Consumed once by `Composer` when user taps ✏️ Edit on a queued message (`6a2e873cd`). */
    var pendingRecalledDraft by mutableStateOf<RecalledQueuedDraft?>(null)
    /** Consumed once by `Composer` to restore an optimistically cleared draft if uploading/sending fails (iOS PR #1121). */
    var pendingRestoredDraft by mutableStateOf<PendingRestoredDraft?>(null)
    /** Consumed once by `Composer` when user picks photos or files via system picker. */
    var pendingPickedAttachments by mutableStateOf<List<LocalDraftAttachment>>(emptyList())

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
    var updateSheetOpen by mutableStateOf(false)
    var newConversationOpen by mutableStateOf(false)
    var newSessionPrefill by mutableStateOf(NewSessionPrefill())
    var sasPairingSheet by mutableStateOf<SasPairingUiState?>(null)
    var addLanDeviceSheetOpen by mutableStateOf(false)
    var addLanFromSignIn by mutableStateOf(false)
    var pendingLanPairingUri by mutableStateOf<String?>(null)
    var debugLanConnectInitialMode by mutableStateOf<String?>(null); private set
    var shareAcceptToken by mutableStateOf<String?>(null)
    var pendingShareInviteToken by mutableStateOf<String?>(null)
    var pendingShareServerOrigin by mutableStateOf<String?>(null)
    var sessionDetailsOpen by mutableStateOf(false)
    var panelSheetPrefersLarge by mutableStateOf(prefs.getBoolean("panel_sheet_prefers_large", false))
    var exportContextOpen by mutableStateOf(false)
    var renameSessionPrompt by mutableStateOf<Triple<String, String, String>?>(null) // (deviceId, sessionId, currentTitle)
    var pinnedLiveUpdateKey by mutableStateOf<String?>(null)
    var activeMenu by mutableStateOf<MenuRequest?>(null)
    var activeOverlay by mutableStateOf<ActiveNativeOverlay?>(null)
    var toast by mutableStateOf<ToastBanner?>(null)
    var debugDemoActive by mutableStateOf(false); private set
    var debugForceScrollToBottom by mutableStateOf(false); private set
    var debugTodoExpanded by mutableStateOf(false); private set
    var debugSettingsInitialAbout by mutableStateOf(false); private set
    var debugSettingsInitialPage by mutableStateOf<String?>(null); private set

    // In-app version check & direct-APK auto-updater state
    private val appStartedAtMs: Long = System.currentTimeMillis()
    private val installChannelClassification: InstallSourceClassification = AppUpdateManager.detectInstallChannel(app)
    private val appUpdateClient: AppUpdateClient = AppUpdateClient(alphaOnly = AppChannelConfig.current.isAlpha)
    private val initialAppUpdateState: AppUpdateState = AppUpdateState(
        currentVersion = BuildConfig.VERSION_NAME,
        channel = installChannelClassification.channel,
        installerPackage = installChannelClassification.installerPackage,
        storeDisplayName = installChannelClassification.storeDisplayName,
        storeWebUrlTemplate = installChannelClassification.storeWebUrlTemplate,
        allowPrerelease = if (AppChannelConfig.current.isAlpha) {
            true
        } else {
            prefs.getBoolean(
                PREF_UPDATE_ALLOW_PRERELEASE,
                AppUpdateVersion.defaultAllowPrerelease(BuildConfig.VERSION_NAME),
            )
        },
        autoDownload = prefs.getBoolean(PREF_UPDATE_AUTO_DOWNLOAD, true),
        ignoredVersion = prefs.getString(PREF_UPDATE_IGNORED_VERSION, null)?.trim()?.takeIf { it.isNotEmpty() },
        lastCheckedAtMs = prefs.getLong(PREF_UPDATE_LAST_CHECKED_MS, 0L).takeIf { it > 0L },
    )
    var appUpdateState by mutableStateOf(initialAppUpdateState); private set
    private val appUpdateController: AppUpdateController = AppUpdateController(
        scope = scope,
        initialState = initialAppUpdateState,
        checkForUpdate = { currentVersion, allowPrerelease, requireDirectApkAsset ->
            appUpdateClient.checkForUpdate(
                currentVersion = currentVersion,
                allowPrerelease = allowPrerelease,
                requireDirectApkAsset = requireDirectApkAsset,
            )
        },
        downloadAndVerifyApk = { downloadUrl, expectedSha256, targetFile, onProgress ->
            appUpdateClient.downloadAndVerifyApk(
                downloadUrl = downloadUrl,
                expectedSha256 = expectedSha256,
                targetFile = targetFile,
                onProgress = onProgress,
            )
        },
        apkFileForVersion = { version -> AppUpdateManager.apkFileForVersion(app, version) },
        verifyExistingCachedApk = ::verifyExistingCachedApk,
        verifyDownloadedApkSignature = { apkFile ->
            when (
                val verdict = withContext(Dispatchers.IO) {
                    AppUpdateManager.verifyApkPackageAndSignature(app, apkFile)
                }
            ) {
                ApkVerificationResult.Valid -> ApkSignatureVerdict.Valid
                is ApkVerificationResult.Invalid -> ApkSignatureVerdict.Invalid(verdict.message)
            }
        },
        onCleanupAfterReady = { currentVersion, downloadedFile ->
            withContext(Dispatchers.IO) {
                runCatching {
                    AppUpdateManager.cleanupStaleApks(
                        context = app,
                        currentVersion = currentVersion,
                        keepFile = downloadedFile,
                        deletePartFiles = false,
                    )
                }
            }
        },
        onStateChanged = { next -> appUpdateState = next },
        onPersistLastCheckedAtMs = { now -> prefs.edit().putLong(PREF_UPDATE_LAST_CHECKED_MS, now).apply() },
        onPersistAllowPrerelease = { allow -> prefs.edit().putBoolean(PREF_UPDATE_ALLOW_PRERELEASE, allow).apply() },
        onPersistAutoDownload = { enabled -> prefs.edit().putBoolean(PREF_UPDATE_AUTO_DOWNLOAD, enabled).apply() },
        onPersistIgnoredVersion = { version ->
            prefs.edit().apply {
                if (version.isNullOrBlank()) remove(PREF_UPDATE_IGNORED_VERSION)
                else putString(PREF_UPDATE_IGNORED_VERSION, version)
            }.apply()
        },
        onShowToast = { msg, tone, actionLabel, onAction ->
            showToast(message = msg, tone = tone, actionLabel = actionLabel, onAction = onAction)
        },
        onOpenUpdateSheet = { updateSheetOpen = true },
        onCloseUpdateSheet = { updateSheetOpen = false },
        isUpdateSheetOpen = { updateSheetOpen },
    )

    // Pending OIDC state while Chrome Custom Tabs is active
    private var pendingOidcServerUrl: String? = null
    private var pendingOidcState: String? = null

    private var controlWatchJob: Job? = null
    private var sessionWatchJob: Job? = null
    private var todoWatchJob: Job? = null
    private var syncClearJob: Job? = null
    private var debugSyncPreviewJob: Job? = null
    private var backgroundIdleCloseJob: Job? = null
    private var keepAliveGraceStopJob: Job? = null
    private var sasPollJob: Job? = null
    private var mainDispatcher: BridgeTransportDispatcher? = null
    private var sheetDispatcher: BridgeTransportDispatcher? = null
    private val deviceSessionWatchers = ConcurrentHashMap<String, Job>()
    private val deviceWatchers = ConcurrentHashMap<String, Job>()
    private val lanConnectJobs = ConcurrentHashMap<String, Job>()
    private val deviceWatchUnsupported = ConcurrentHashMap.newKeySet<String>()
    private val cloudLanListUnsupported = ConcurrentHashMap.newKeySet<String>()
    private val slicePersistJobs = ConcurrentHashMap<String, Job>()
    private val activatedEncryptedDevices = ConcurrentHashMap.newKeySet<String>()
    private val revokingDeviceIds = ConcurrentHashMap.newKeySet<String>()
    private val manualInterrupts = ManualInterruptTracker()
    private val watchNotificationTracker = SessionWatchNotificationTracker()
    private val liveSessionProgressByKey = ConcurrentHashMap<String, LiveUpdateProgressSnapshot>()
    private val sessionLastOpenedAtByKey = ConcurrentHashMap<String, Double>()
    private var pushPrefSyncedScopeKey: String? = null
    private var tunnelRevokedUnsub: (() -> Unit)? = null
    private val syncStateMachine = ConversationSyncStateMachine()
    private var conversationWatchGeneration: Long = 0L
    private var watchedConversationKey: String? = null
    @Volatile private var isConversationStreamLive = false
    @Volatile private var isConversationWatchRunning = false
    @Volatile private var isConversationInRetryBackoff = false
    private var lastSnapshotReceivedAtMs: Long? = null
    private var lastForegroundResumeAtMs: Long? = null
    private var backgroundedAtMs: Long? = null
    private var activeAccountScopeKey: String? = null
    private var lastProfileSyncAccountKey: String? = null
    private var lastProfileSyncAtMs: Long = 0L
    private var probedWebOriginServerUrl: String? = null
    var serverWebOrigin by mutableStateOf<String?>(null); private set
    @Volatile private var isAppForegrounded = true
    @Volatile private var hasEnteredBackground = false

    /** Resolved current-account avatar URL (absolute http(s) or server-relative, 1:1 iOS `currentUserAvatarURL`). */
    val currentUserAvatarUrl: String?
        get() = (authState as? AuthState.SignedIn)?.let { it.user.resolvedAvatarUrl(it.serverUrl) }

    fun resolveAvatarUrl(raw: String?): String? =
        resolveUserAvatarUrl(raw, (authState as? AuthState.SignedIn)?.serverUrl)

    fun recordServerWebOrigin(serverUrl: String, webOrigin: String?) {
        probedWebOriginServerUrl = serverUrl
        serverWebOrigin = webOrigin?.trim()?.takeIf { it.isNotEmpty() }
    }

    suspend fun ensureServerWebOriginLoaded(serverUrl: String) {
        if (debugDemoActive || probedWebOriginServerUrl == serverUrl) return
        val probed = runCatching { auth.probeConfig(serverUrl) }.getOrNull() ?: return
        probedWebOriginServerUrl = serverUrl
        if ((authState as? AuthState.SignedIn)?.serverUrl == serverUrl) {
            serverWebOrigin = probed.webOrigin?.trim()?.takeIf { it.isNotEmpty() }
        }
    }

    fun completeOnboarding() {
        if (onboardingCompleted) return
        onboardingCompleted = true
        prefs.edit().putBoolean("onboarding_v3_seen", true).apply()
    }

    fun resolveHelpCenterUrl(slug: String? = null): String {
        val signedIn = authState as? AuthState.SignedIn
        val activeWebOrigin = if (signedIn != null && probedWebOriginServerUrl == signedIn.serverUrl) {
            serverWebOrigin
        } else {
            null
        }
        return HelpCenterUrls.resolveHelpUrl(
            serverUrl = signedIn?.serverUrl,
            webOrigin = activeWebOrigin,
            slug = slug,
        )
    }

    /**
     * Syncs the active account's profile (avatar, display name, plan, entitlements) from `GET /auth/me`.
     * Throttled to once per 15s when `force == false` (matching Web `workbench-provider.tsx` & iOS `AppModel`).
     */
    fun syncAccountProfile(force: Boolean = false) {
        if (debugDemoActive || authState !is AuthState.SignedIn) return
        val accountKey = auth.accountScopeKey()
        val now = System.currentTimeMillis()
        if (!force && lastProfileSyncAccountKey == accountKey && now - lastProfileSyncAtMs < 15_000L) {
            return
        }
        lastProfileSyncAccountKey = accountKey
        lastProfileSyncAtMs = now
        if (force) {
            dev.agentsanywhere.v3.design.AvatarImageCache.clearFailureCooldown(currentUserAvatarUrl)
        }
        scope.launch {
            runCatching { auth.refreshProfile(force = force) }
                .onFailure { err ->
                    if (err is CancellationException) throw err
                    Log.d(TAG, "Background /auth/me sync skipped: ${err.message}")
                }
        }
    }

    val mergedSessions: List<MergedSessionSummary> by derivedStateOf {
        SessionMerge.mergedSessions(mergeState)
    }

    val visibleMergedSessions: List<MergedSessionSummary> by derivedStateOf {
        SidebarTree.filterVisibleSessions(mergedSessions, projectsByDevice)
    }

    /** Remote devices currently reporting `"normal"` mode while a local E2EE pin is still stored. */
    val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord> by derivedStateOf {
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        DeviceSync.normalModeDowngradeDevices(devices, trustStore.localE2eeDeviceIds())
    }

    /** Active device awaiting user confirmation for `encrypted -> normal` downgrade protection. */
    val activeNormalFallbackDevice: ListDevicesResponseDeviceRecord? by derivedStateOf {
        val list = normalModeDowngradeDevices
        val manual = manualNormalFallbackDeviceId
        if (manual != null) {
            list.firstOrNull { it.id == manual }
        } else {
            list.firstOrNull { it.id !in dismissedNormalFallbackIds }
        }
    }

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
        observeSubscriptionUsageStore()
        wireTunnelPoolRevocation()
        wireDeviceFileReader()
        wireMainBridge()
        wireKeepAliveServiceCallbacks()
        wirePushRuntimeBridge()
        webPool.setOnRenderProcessCrash {
            if (!debugDemoActive) telemetry.recordClientError("webview", "webview_crash")
        }
        telemetry.start()
        initAppUpdater()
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

    private fun activeSessionCwdFor(deviceId: String): String? {
        val conv = destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            activeSession?.cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
            mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == conv.sessionId }
                ?.cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
        }
        return null
    }

    private fun resolveActiveSessionFilePath(deviceId: String, rawPath: String): String {
        val resolved = dev.agentsanywhere.v3.core.sync.DevicePathResolver.resolveDevicePath(
            rawPath = rawPath,
            cwd = activeSessionCwdFor(deviceId),
        )
        return resolved.ifBlank { rawPath }
    }

    private fun wireDeviceFileReader() {
        webPool.setDeviceFileReader { deviceId, path ->
            runCatching {
                val resolvedPath = resolveActiveSessionFilePath(deviceId, path)
                val res = tunnelPool.withDeviceClient(deviceId) { it.fsRead(filePath = resolvedPath) }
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
                probedWebOriginServerUrl = null
                serverWebOrigin = null
                backgroundIdleCloseJob?.cancel()
                backgroundIdleCloseJob = null
                cacheHydrationJob?.cancel()
                cacheHydrationJob = null
                devicesPersistJob?.cancel()
                devicesPersistJob = null
                keepAliveGraceStopJob?.cancel()
                keepAliveGraceStopJob = null
                keepAliveTimedOut = false
                mainHasActiveTerminals = false
                sheetHasActiveTerminals = false
                LiveKeepAliveService.stop(app)
                controlWatchJob?.cancel()
                stopConversationWatch(clearState = true)
                sasPollJob?.cancel()
                cancelAllDeviceWatchers()
                cancelAllLanConnectJobs()
                mainDispatcher?.cancelAllStreams()
                sheetDispatcher?.cancelAllStreams()
                cloudDevices = emptyList()
                lanDirectPeers = lanPeerStore.all()
                lanRelayedByHost = emptyMap()
                cloudRelayedByHost = emptyMap()
                lanRuntimeById = emptyMap()
                devicesLoaded = false
                devicesError = null
                deviceInfoById = emptyMap()
                deviceUsageSupportedAgents = emptyMap()
                deviceAgentMetadataLoaded = emptySet()
                sharedDeviceColors = emptyMap()
                projectsStore.switchAccount(DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE)
                projectsByDevice = projectsStore.snapshotMap()
                sessionMetaMutations.resetAll()
                sortModeByDevice = emptyMap()
                encryptedConnectionErrorByDevice = emptyMap()
                dismissedNormalFallbackIds = emptySet()
                manualNormalFallbackDeviceId = null
                unpairConfirmDeviceId = null
                activatedEncryptedDevices.clear()
                revokingDeviceIds.clear()
                manualInterrupts.clearAll()
                watchNotificationTracker.clearAll()
                liveSessionProgressByKey.clear()
                pushPrefSyncedScopeKey = null
                notifySharedActivity = false
                notificationPrefsSaving = false
                deviceWatchUnsupported.clear()
                cloudLanListUnsupported.clear()
                trustStoreRevision += 1
                mergeState = SessionMerge.createState()
                destination = PrimaryDestination.NewSession()
                liveUpdates.dismiss()
                publishPushRuntimeSnapshot()
                scope.launch {
                    control.close()
                    tunnelPool.closeAll()
                }
                if (lanOnlyMode) {
                    activateLanOnlyWorkspaceScope()
                } else {
                    recomputeUnifiedDevices(notifyWebViews = false)
                }
            }
            is AuthState.SignedIn -> {
                val accountScope = auth.accountScopeKey()
                // Token refreshes & profile updates re-emit `AuthState.SignedIn` for the SAME account:
                // NEVER tear down active `controlWatchJob` / `tunnelPool` / watchers mid-flight!
                if (activeAccountScopeKey == accountScope) {
                    return
                }
                if (lanOnlyMode) {
                    lanOnlyMode = false
                    prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, false).apply()
                }
                activeAccountScopeKey = accountScope
                backgroundIdleCloseJob?.cancel()
                backgroundIdleCloseJob = null
                cacheHydrationJob?.cancel()
                cacheHydrationJob = null
                devicesPersistJob?.cancel()
                devicesPersistJob = null
                controlWatchJob?.cancel()
                stopConversationWatch(clearState = true)
                sasPollJob?.cancel()
                cancelAllDeviceWatchers()
                cancelAllLanConnectJobs()
                mainDispatcher?.cancelAllStreams()
                sheetDispatcher?.cancelAllStreams()
                accountCacheStore = FileCacheStore(app, accountScope)
                trustStore = TrustStore(secureStore, accountScope)
                cache = LocalCache(accountCacheStore)
                tunnelPool = createDeviceTunnelPool(trustStore)
                wireTunnelPoolRevocation()
                sasCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
                attachmentTransfer = AttachmentTransferService(
                    auth = auth,
                    tunnels = tunnelPool,
                    onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
                )
                subscriptionUsageStore = createSubscriptionUsageStore(accountCacheStore)
                observeSubscriptionUsageStore()
                deviceInfoById = emptyMap()
                deviceUsageSupportedAgents = emptyMap()
                deviceAgentMetadataLoaded = emptySet()
                sharedDeviceColors = loadSharedDeviceColors(accountScope)
                projectsStore.switchAccount(accountScope)
                projectsByDevice = projectsStore.snapshotMap()
                sessionMetaMutations.resetAll()
                sortModeByDevice = emptyMap()
                encryptedConnectionErrorByDevice = emptyMap()
                dismissedNormalFallbackIds = emptySet()
                manualNormalFallbackDeviceId = null
                unpairConfirmDeviceId = null
                activatedEncryptedDevices.clear()
                revokingDeviceIds.clear()
                manualInterrupts.clearAll()
                watchNotificationTracker.clearAll()
                liveSessionProgressByKey.clear()
                pushPrefSyncedScopeKey = null
                applyLocalNotificationPreferences(NotificationPrefsStore.load(prefs, accountScope))
                notificationPrefsSaving = false
                deviceWatchUnsupported.clear()
                cloudLanListUnsupported.clear()
                trustStoreRevision += 1
                wireMainBridge()

                lanDirectPeers = emptyList()
                lanRelayedByHost = emptyMap()
                cloudRelayedByHost = emptyMap()
                lanRuntimeById = emptyMap()
                val targetScopeKey = accountScope
                val targetCache = cache
                val targetTrustStore = trustStore
                cacheHydrationJob = scope.launch {
                    val (localE2eeIds, cachedDevices, slices) = withContext(Dispatchers.IO) {
                        targetCache.purgeLegacySnapshots()
                        targetTrustStore.warmCache()
                        runCatching { identityStore.getOrCreateKeyPair() }
                        val e2eeIds = targetTrustStore.localE2eeDeviceIds()
                        val cached = targetCache.devices()
                        val cachedSlices = if (cached.isNotEmpty()) {
                            targetCache.allSessionSlices(cached.map { it.id })
                        } else {
                            emptyMap()
                        }
                        Triple(e2eeIds, cached, cachedSlices)
                    }
                    if (activeAccountScopeKey != targetScopeKey) return@launch
                    activatedEncryptedDevices.addAll(localE2eeIds)
                    trustStoreRevision += 1
                    if (cachedDevices.isNotEmpty() && !devicesLoaded && cloudDevices.isEmpty()) {
                        cloudDevices = cachedDevices
                        recomputeUnifiedDevices(notifyWebViews = false)
                        mergeState = SessionMerge.createState(slices)
                    }
                }

                startControlPlaneSync()
                syncAccountProfile(force = false)
                syncPush()
                syncPushPreferencesFromServer(force = true)
                publishPushRuntimeSnapshot()
                pendingShareInviteToken?.let { token ->
                    pendingShareInviteToken = null
                    shareAcceptToken = token
                }
                flushPendingPushDestinations()
            }
        }
    }

    private fun activateLanOnlyWorkspaceScope() {
        activeAccountScopeKey = LAN_ONLY_CACHE_SCOPE
        projectsStore.switchAccount(LAN_ONLY_CACHE_SCOPE)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.resetAll()
        accountCacheStore = FileCacheStore(app, LAN_ONLY_CACHE_SCOPE)
        trustStore = TrustStore(secureStore, LAN_ONLY_CACHE_SCOPE)
        cache = LocalCache(accountCacheStore).also { it.purgeLegacySnapshots() }
        tunnelPool = createDeviceTunnelPool(trustStore)
        wireTunnelPoolRevocation()
        sasCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
        attachmentTransfer = AttachmentTransferService(
            auth = auth,
            tunnels = tunnelPool,
            onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
        )
        subscriptionUsageStore = createSubscriptionUsageStore(accountCacheStore)
        observeSubscriptionUsageStore()
        wireMainBridge()

        lanDirectPeers = lanPeerStore.all().take(1)
        devicesLoaded = true
        devicesError = null
        recomputeUnifiedDevices(notifyWebViews = false)
        if (devices.isNotEmpty()) {
            val slices = cache.allSessionSlices(devices.map { it.id })
            mergeState = SessionMerge.createState(slices)
        }
        connectAllLanDirectPeers(forceRefresh = false)
        publishPushRuntimeSnapshot()
        flushPendingPushDestinations()
    }

    private fun wireMainBridge() {
        mainDispatcher?.cancelAllStreams()
        val dispatcher = BridgeTransportDispatcher(
            scope = bridgeScope,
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
            onActiveTerminalsChanged = { active ->
                scope.launch {
                    mainHasActiveTerminals = active
                    evaluateBackgroundKeepAlive()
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
            tunnelPool = tunnelPool,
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
                    evaluateBackgroundKeepAlive()
                }
            },
        )
        sheetDispatcher = dispatcher
        bridge.onMessage = { msg -> handleBridgeMessage(bridge, dispatcher, msg) }
        return bridge
    }

    fun closePanelSheet() {
        panelSheet = null
        if (complexWebSheet == null && deviceSettingsRequest == null && !settingsOpen) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            sheetHasActiveTerminals = false
            webPool.releaseSheet(hasActiveTerminal = false)
            evaluateBackgroundKeepAlive()
        }
    }

    fun closeComplexWebSheet() {
        complexWebSheet = null
        if (panelSheet == null && deviceSettingsRequest == null && !settingsOpen) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            sheetHasActiveTerminals = false
            webPool.releaseSheet(hasActiveTerminal = false)
            evaluateBackgroundKeepAlive()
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
            evaluateBackgroundKeepAlive()
        }
        if (targetDeviceId != null && devices.any { it.id == targetDeviceId }) {
            scope.launch { refreshDeviceProjects(targetDeviceId) }
        }
    }

    fun releaseSettingsSheetBridgeIfIdle() {
        if (panelSheet == null && complexWebSheet == null && deviceSettingsRequest == null && !settingsOpen) {
            sheetDispatcher?.cancelAllStreams()
            sheetDispatcher = null
            sheetHasActiveTerminals = false
            webPool.releaseSheet(hasActiveTerminal = false)
            evaluateBackgroundKeepAlive()
        }
    }

    // ── Play-Safe On-Demand Foreground Service Keep-Alive (`dataSync` + `onTimeout`) ──

    private fun wireKeepAliveServiceCallbacks() {
        LiveKeepAliveService.notificationProvider = {
            liveUpdates.currentForegroundNotification(hasActiveTerminal = mainHasActiveTerminals || sheetHasActiveTerminals)
        }
        LiveKeepAliveService.onRunningChanged = { running ->
            scope.launch { keepAliveServiceActive = running }
        }
        LiveKeepAliveService.onSystemTimeout = {
            scope.launch { handleKeepAliveSystemTimeout() }
        }
    }

    private fun currentKeepAliveSnapshot(): KeepAliveSnapshot {
        val activeRunning = activeSession?.status == "running"
        val activeWaiting = activeInteractions.any { it.blocking || it.role.equals("question", ignoreCase = true) } ||
            activeSession?.status == "waiting_interaction"
        val mergedRunning = visibleMergedSessions.any {
            it.state == "running" && !isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        val mergedWaiting = visibleMergedSessions.any {
            (it.state == "waiting" || it.state == "waiting_interaction" ||
                it.pendingInteractions.any { p -> p.blocking || p.role.equals("question", ignoreCase = true) }) &&
                !isSessionSilencedBySharedPref(it.deviceId, it.lastActorRole, it.lastActorUserId)
        }
        return KeepAliveSnapshot(
            userEnabled = backgroundKeepAliveEnabled,
            signedIn = !debugDemoActive && canEnterWorkspace,
            hasRunningSession = activeRunning || mergedRunning,
            hasWaitingInteraction = activeWaiting || mergedWaiting,
            hasActiveTerminal = mainHasActiveTerminals || sheetHasActiveTerminals,
            isForegrounded = isAppForegrounded,
            serviceCurrentlyRunning = LiveKeepAliveService.isActive,
            timedOutBySystem = keepAliveTimedOut,
        )
    }

    fun updatePanelSheetPrefersLarge(large: Boolean) {
        if (panelSheetPrefersLarge == large) return
        panelSheetPrefersLarge = large
        prefs.edit().putBoolean("panel_sheet_prefers_large", large).apply()
    }

    fun updateBackgroundKeepAliveEnabled(enabled: Boolean) {
        backgroundKeepAliveEnabled = enabled
        prefs.edit().putBoolean("background_keep_alive", enabled).apply()
        if (enabled && isAppForegrounded) {
            keepAliveTimedOut = false
        }
        evaluateBackgroundKeepAlive()
    }

    private fun evaluateBackgroundKeepAlive() {
        val snapshot = currentKeepAliveSnapshot()
        when (BackgroundKeepAlivePolicy.evaluate(snapshot)) {
            KeepAliveDecision.START_OR_KEEP_FOREGROUND -> {
                keepAliveGraceStopJob?.cancel()
                keepAliveGraceStopJob = null
                backgroundIdleCloseJob?.cancel()
                backgroundIdleCloseJob = null
                if (!LiveKeepAliveService.isActive) {
                    LiveKeepAliveService.start(app)
                }
            }
            KeepAliveDecision.HOLD_GRACE_THEN_STOP -> {
                if (keepAliveGraceStopJob?.isActive != true) {
                    keepAliveGraceStopJob = scope.launch {
                        delay(BackgroundKeepAlivePolicy.IDLE_STOP_GRACE_MS)
                        val recheck = currentKeepAliveSnapshot()
                        if (BackgroundKeepAlivePolicy.evaluate(recheck) != KeepAliveDecision.START_OR_KEEP_FOREGROUND) {
                            LiveKeepAliveService.stop(app)
                            if (liveUpdatesEnabled) {
                                syncLiveUpdateFromMerged()
                            } else {
                                liveUpdates.dismiss()
                            }
                            if (!isAppForegrounded && !debugDemoActive) {
                                closeBackgroundSocketsNow()
                            }
                        }
                    }
                }
            }
            KeepAliveDecision.STOP_IMMEDIATELY -> {
                keepAliveGraceStopJob?.cancel()
                keepAliveGraceStopJob = null
                if (LiveKeepAliveService.isActive) {
                    LiveKeepAliveService.stop(app)
                    if (liveUpdatesEnabled && isAppForegrounded) {
                        syncLiveUpdateFromMerged()
                    } else {
                        liveUpdates.dismiss()
                    }
                }
                if (!isAppForegrounded && !debugDemoActive && backgroundIdleCloseJob?.isActive != true) {
                    scheduleBackgroundIdleClose()
                }
            }
        }
    }

    private fun handleKeepAliveSystemTimeout() {
        keepAliveTimedOut = true
        keepAliveGraceStopJob?.cancel()
        keepAliveGraceStopJob = null
        keepAliveServiceActive = false
        liveUpdates.dismiss()
        if (!isAppForegrounded && !debugDemoActive) {
            scope.launch { closeBackgroundSocketsNow() }
        }
    }

    private fun scheduleBackgroundIdleClose() {
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = scope.launch {
            delay(BACKGROUND_IDLE_CLOSE_DELAY_MS)
            if (isAppForegrounded || debugDemoActive) return@launch
            if (BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(currentKeepAliveSnapshot())) return@launch
            closeBackgroundSocketsNow()
        }
    }

    private suspend fun closeBackgroundSocketsNow() {
        cancelAllDeviceWatchers()
        conversationWatchGeneration += 1L
        sessionWatchJob?.cancel()
        sessionWatchJob = null
        todoWatchJob?.cancel()
        todoWatchJob = null
        controlWatchJob?.cancel()
        controlWatchJob = null
        isConversationStreamLive = false
        isConversationWatchRunning = false
        isConversationInRetryBackoff = false
        mainDispatcher?.cancelAllStreams()
        sheetDispatcher?.cancelAllStreams()
        control.close()
        tunnelPool.closeAll()
    }

    // ── Lifecycle (`8c18f8eca` + `e868433ff` + `a46cf8752`: seamless foreground resume & on-demand FGS keep-alive) ──

    fun onForeground() {
        isAppForegrounded = true
        publishPushRuntimeSnapshot()
        keepAliveTimedOut = false
        backgroundIdleCloseJob?.cancel()
        backgroundIdleCloseJob = null
        if (debugDemoActive) return
        telemetry.onForeground()
        resumePendingApkInstallIfPermitted(webPool.currentActivityOrApp)
        if (hasEnteredBackground) {
            maybeRunPeriodicUpdateCheckOnForeground()
        }
        if (!canEnterWorkspace) return
        // Match iOS `handleForegroundWake`: only recover connections when returning from background,
        // never cancel the initial cold-start handshake that `onAuthStateChanged` just launched.
        if (!hasEnteredBackground) {
            evaluateBackgroundKeepAlive()
            return
        }
        hasEnteredBackground = false
        val awayDurationMs = backgroundedAtMs?.let { (System.currentTimeMillis() - it).coerceAtLeast(0L) } ?: 0L
        backgroundedAtMs = null
        // Surface Reconnecting / Syncing feedback IMMEDIATELY before the 4s tunnel health check starts.
        prepareConversationForForegroundResume(awayDurationMs)
        evaluateBackgroundKeepAlive()
        if (isSignedInCloud) {
            syncAccountProfile(force = false)
            syncPushPreferencesFromServer(force = false)
        }
        scope.launch {
            recoverConnections(forceWatcherRestart = true, awayDurationMs = awayDurationMs)
        }
    }

    fun onActivityResumed(activityContext: Context) {
        if (debugDemoActive) return
        resumePendingApkInstallIfPermitted(activityContext)
    }

    /** Immediately wakes watch streams & refreshes projects on Android network recovery. */
    fun onNetworkAvailable() {
        if (!isAppForegrounded || debugDemoActive || !canEnterWorkspace) return
        scope.launch {
            recoverConnections(forceWatcherRestart = true, awayDurationMs = 0L)
        }
    }

    private suspend fun recoverConnections(forceWatcherRestart: Boolean, awayDurationMs: Long) {
        val (alive, pruned) = coroutineScope {
            val controlTask = async { if (isSignedInCloud) control.checkConnection(4_000L) else true }
            val tunnelsTask = async { tunnelPool.checkAllConnections(4_000L) }
            controlTask.await() to tunnelsTask.await()
        }
        if (isSignedInCloud && (!alive || controlWatchJob?.isActive != true || devicesError != null)) {
            startControlPlaneSync()
        } else {
            if (isSignedInCloud && pruned.isNotEmpty()) {
                scope.launch { refreshAllSessions() }
            }
            syncDeviceWatchers(forceRebuild = forceWatcherRestart || pruned.isNotEmpty())
            refreshAllDeviceProjects()
        }
        // Re-probe any offline/pruned direct LAN peers and refresh jump host peer lists.
        for (peer in lanDirectPeers) {
            val runtime = lanRuntimeById[peer.peerDeviceId]
            if (peer.peerDeviceId in pruned || runtime == null || runtime.status != LanPeerConnectionStatus.ONLINE) {
                connectLanDirectPeer(peer.peerDeviceId, forceRefresh = peer.peerDeviceId in pruned)
            } else {
                scope.launch { refreshLanJumpPeers(peer.peerDeviceId) }
            }
        }
        val current = destination
        if (current is PrimaryDestination.Conversation) {
            handleConversationConnectivityRecovery(
                deviceId = current.deviceId,
                sessionId = current.sessionId,
                deviceTunnelPruned = current.deviceId in pruned,
                awayDurationMs = awayDurationMs,
            )
        }
        connectivityEpoch += 1
        evaluateBackgroundKeepAlive()
    }

    fun onBackground() {
        isAppForegrounded = false
        publishPushRuntimeSnapshot()
        hasEnteredBackground = true
        backgroundedAtMs = System.currentTimeMillis()
        if (debugDemoActive) return
        telemetry.onBackground()
        // Always stop low-priority device settings/projects watchers in background.
        val devJobs = deviceWatchers.values.toList()
        deviceWatchers.clear()
        devJobs.forEach { it.cancel() }

        // If on-demand Foreground Service is active (running Agent, pending approval, or open remote terminal),
        // keep active conversation watch, terminal duplex stream, and session status streams alive so the
        // Live Update stays real-time and automatically steps down 60s after work finishes.
        if (BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(currentKeepAliveSnapshot())) {
            backgroundIdleCloseJob?.cancel()
            backgroundIdleCloseJob = null
            return
        }

        // Otherwise stop sidebar session watchers immediately and release idle sockets after the 30s grace window
        // (keeps brief photo-picker / Custom Tabs / notification shade hops instantaneous).
        val sessionJobs = deviceSessionWatchers.values.toList()
        deviceSessionWatchers.clear()
        sessionJobs.forEach { it.cancel() }
        scheduleBackgroundIdleClose()
    }

    // ── Authentication ──

    suspend fun signInLocal(serverUrl: String, email: String, password: String) {
        auth.signInLocal(serverUrl, email, password)
    }

    suspend fun enterSignedInWorkspace() {
        completeOnboarding()
        auth.activateStoredSession()
    }

    suspend fun prepareOidcAuthorizeUrl(serverUrl: String): String {
        val started = auth.startOidc(serverUrl, AppChannelConfig.current.oidcRedirectUri)
        pendingOidcServerUrl = serverUrl
        pendingOidcState = started.state
        return started.authorizeUrl
    }

    suspend fun launchOidc(context: Context, serverUrl: String, darkTheme: Boolean) {
        val url = prepareOidcAuthorizeUrl(serverUrl)
        CustomTabsLauncher.open(context, url, darkTheme = darkTheme)
    }

    fun handleDeepLink(uri: Uri) {
        val raw = uri.toString()
        if (LanCrypto.parseLanPairingUri(raw) != null) {
            openAddLanDeviceSheet(initialUri = raw)
            return
        }
        ShareInviteLinkParser.parse(raw)?.let { parsed ->
            openShareInvite(parsed.token, parsed.serverOrigin)
            return
        }
        if (AppChannelConfig.current.acceptsUrlScheme(uri.scheme) && uri.host == "auth" && uri.path?.startsWith("/callback") == true) {
            val code = uri.getQueryParameter("code") ?: return
            val state = uri.getQueryParameter("state") ?: return
            val serverUrl = pendingOidcServerUrl ?: return
            if (pendingOidcState != null && pendingOidcState != state) {
                showToast("登录状态校验失败，请重试", "danger")
                return
            }
            scope.launch {
                try {
                    auth.completeOidc(serverUrl, code, state, AppChannelConfig.current.oidcRedirectUri)
                    pendingOidcServerUrl = null
                    pendingOidcState = null
                } catch (err: Throwable) {
                    showToast(err.message ?: "登录未完成，请重试", "danger")
                }
            }
        }
    }

    fun handlePushDestination(dest: PushNotificationDestination) {
        if (!canEnterWorkspace) {
            PushRuntimeBridge.pendingDestinations.enqueue(dest)
            return
        }
        navigateToPushDestination(dest)
    }

    private fun flushPendingPushDestinations() {
        val pending = PushRuntimeBridge.pendingDestinations.drainIfReady(canEnterWorkspace)
        val latest = pending.lastOrNull() ?: return
        navigateToPushDestination(latest)
    }

    private fun navigateToPushDestination(dest: PushNotificationDestination) {
        val sid = dest.sessionId
        if (!dest.encryptedDevice && !sid.isNullOrBlank()) {
            openConversation(dest.deviceId, sid)
        } else {
            openDevice(dest.deviceId)
        }
    }

    fun openShareInvite(token: String, serverOrigin: String? = null) {
        val clean = token.trim()
        if (clean.isEmpty()) return
        pendingShareServerOrigin = serverOrigin?.trim()?.takeIf { it.isNotEmpty() }
        if (authState is AuthState.SignedIn) {
            pendingShareInviteToken = null
            shareAcceptToken = clean
        } else {
            pendingShareInviteToken = clean
            shareAcceptToken = null
            showToast("请先登录账号以接受设备共享邀请")
        }
    }

    fun dismissShareAcceptSheet() {
        shareAcceptToken = null
    }

    fun switchAccountForShareInvite(token: String) {
        pendingShareInviteToken = token.trim().takeIf { it.isNotEmpty() }
        shareAcceptToken = null
        signOut()
    }

    fun signOut() {
        debugDemoActive = false
        drawerOpen = false
        PushRuntimeBridge.pendingDestinations.clear()
        completeOnboarding()
        scope.launch {
            auth.clientId?.let { runCatching { pushCoordinator.unregister(it) } }
            auth.signOut()
        }
    }

    // ── Control Plane + LAN/VPN Direct & 1-Hop Relay + Per-Device Live `watch_sessions` ──

    fun isLanDirectDevice(deviceId: String): Boolean =
        lanDirectPeers.any { it.peerDeviceId == deviceId }

    fun isLanRelayedDevice(deviceId: String): Boolean =
        lanRelayedPeers.any { it.peerDeviceId == deviceId }

    fun isCloudRelayedLanDevice(deviceId: String): Boolean =
        lanRelayedPeers.any { it.peerDeviceId == deviceId && it.viaCloud }

    fun isLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || isLanRelayedDevice(deviceId)

    /** True for direct LAN or local 1-hop LAN relayed devices (never routed through cloud servers). */
    fun isLocalLanDevice(deviceId: String): Boolean =
        isLanDirectDevice(deviceId) || (isLanRelayedDevice(deviceId) && !isCloudRelayedLanDevice(deviceId))

    /**
     * True only for Cloud E2EE devices requiring zero-plaintext redaction.
     * LAN-direct local notifications & local live updates show real titles/details and session deep links.
     */
    fun requiresCloudE2eeRedaction(deviceId: String): Boolean =
        NotificationPolicy.requiresCloudE2eeRedaction(
            isLanDirect = isLanDirectDevice(deviceId),
            isLocalLanRelay = isLanRelayedDevice(deviceId) && !isCloudRelayedLanDevice(deviceId),
            requiresTunnelE2ee = tunnelPool.requiresE2ee(deviceId),
        )

    fun lanDeviceMeta(deviceId: String): LanDeviceMeta? {
        lanDirectPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { rec ->
            return LanDeviceMeta.Direct(
                record = rec,
                runtime = lanRuntimeById[deviceId] ?: LanPeerRuntimeState(),
            )
        }
        lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }?.let { entry ->
            return LanDeviceMeta.Relayed(entry)
        }
        return null
    }

    /** Single primary direct LAN computer in signed-out LAN-only mode (`docs/v3/lan-mode-spec.md`). */
    val primaryLanHost: LanPeerRecord?
        get() = if (isSignedInCloud) null else lanDirectPeers.firstOrNull()

    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) {
        // Mobile LAN mode is strictly signed-out single-host mode; cloud sign-in uses cloud devices exclusively.
        if (isSignedInCloud) return
        activeMenu = null
        drawerOpen = false
        pendingLanPairingUri = initialUri?.trim()?.takeIf { it.isNotEmpty() }
        addLanFromSignIn = fromSignIn
        addLanDeviceSheetOpen = true
    }

    fun closeAddLanDeviceSheet() {
        addLanDeviceSheetOpen = false
        addLanFromSignIn = false
        pendingLanPairingUri = null
        debugLanConnectInitialMode = null
    }

    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) {
        if (isSignedInCloud) return
        val alreadyEmpty = lanPeerStore.all().isEmpty()
        if (!lanOnlyMode) {
            lanOnlyMode = true
            prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, true).apply()
            activateLanOnlyWorkspaceScope()
        }
        if (openAddIfEmpty && alreadyEmpty) {
            openAddLanDeviceSheet(fromSignIn = true)
        }
    }

    /** Disconnects the active single primary LAN host, clears its local connection/tunnel state, and returns to SignInScreen. */
    fun disconnectLanAndReturnToSignIn() {
        if (isSignedInCloud) return
        val previousHostIds = lanDirectPeers.map { it.peerDeviceId }
        val previousRelayedIds = lanRelayedPeers.map { it.peerDeviceId }
        lanOnlyMode = false
        completeOnboarding()
        prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, false).apply()
        settingsOpen = false
        deviceSettingsRequest = null
        panelSheet = null
        complexWebSheet = null
        drawerOpen = false
        addLanDeviceSheetOpen = false
        addLanFromSignIn = false
        pendingLanPairingUri = null
        cancelAllDeviceWatchers()
        cancelAllLanConnectJobs()
        stopConversationWatch(clearState = true)
        lanPeerStore.clear()
        lanDirectPeers = emptyList()
        lanRelayedByHost = emptyMap()
        lanRelayedPeers = emptyList()
        lanRuntimeById = emptyMap()
        lanRouteSnapshot = emptyMap()
        for (id in previousHostIds + previousRelayedIds) {
            cleanupRemovedDevice(id)
        }
        mergeState = SessionMerge.createState()
        scope.launch { tunnelPool.closeAll() }
        recomputeUnifiedDevices(notifyWebViews = false)
        destination = PrimaryDestination.NewSession()
    }

    fun exitLanOnlyModeToSignIn() = disconnectLanAndReturnToSignIn()

    /**
     * Persists a newly paired direct LAN computer (single primary host invariant) and verifies its
     * encrypted tunnel. When [activateImmediately] is `false` (default), keeps SignInScreen +
     * `AddLanDeviceSheet` mounted so the user sees the「已连接」result page and explicitly taps
     *「进入工作台」(1:1 iOS `AppModel+LAN.swift`).
     *
     * @return `null` on success, or an error message if opening the encrypted tunnel failed.
     */
    suspend fun completeLanPeerPaired(
        record: LanPeerRecord,
        endpoint: LanEndpoint,
        hello: LanHelloPayload,
        activateImmediately: Boolean = false,
    ): String? {
        if (isSignedInCloud) return "当前已登录云端账号"
        // Single primary host invariant: clear any previous direct LAN peer before storing the new host.
        val previousHosts = lanPeerStore.all().filter { it.peerDeviceId != record.peerDeviceId }
        if (previousHosts.isNotEmpty()) {
            cancelAllDeviceWatchers()
            cancelAllLanConnectJobs()
            stopConversationWatch(clearState = true)
            for (old in previousHosts) {
                lanRelayedByHost[old.peerDeviceId].orEmpty().forEach { cleanupRemovedDevice(it.peerDeviceId) }
                cleanupRemovedDevice(old.peerDeviceId)
            }
            lanPeerStore.clear()
            lanRelayedByHost = emptyMap()
            lanRuntimeById = emptyMap()
        }
        val saved = lanPeerStore.upsert(record)
        lanDirectPeers = listOf(saved)
        lanRuntimeById = mapOf(
            saved.peerDeviceId to LanPeerRuntimeState(
                status = LanPeerConnectionStatus.ONLINE,
                activeEndpoint = endpoint,
                latencyMs = null,
                lastError = null,
            ),
        )
        // Populate `lanRouteSnapshot` immediately so `tunnelPool.tunnel(saved.peerDeviceId)` can resolve the route.
        recomputeUnifiedDevices(notifyWebViews = activateImmediately)

        if (activateImmediately) {
            if (!lanOnlyMode) {
                lanOnlyMode = true
                prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, true).apply()
                activateLanOnlyWorkspaceScope()
            }
            closeAddLanDeviceSheet()
            showToast("已连接「${saved.name}」", "success")
            connectLanDirectPeer(saved.peerDeviceId, forceRefresh = true)
            openDevice(saved.peerDeviceId)
            return null
        }

        // Verify the encrypted Noise_IK tunnel while keeping the sheet mounted on the result page.
        return try {
            tunnelPool.tunnel(saved.peerDeviceId, forceRefresh = true)
            lanRuntimeById = mapOf(
                saved.peerDeviceId to (lanRuntimeById[saved.peerDeviceId] ?: LanPeerRuntimeState()).copy(
                    status = LanPeerConnectionStatus.ONLINE,
                    activeEndpoint = endpoint,
                    lastError = null,
                ),
            )
            recomputeUnifiedDevices(notifyWebViews = false)
            null
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            val msg = err.message?.takeIf { it.isNotBlank() } ?: "无法建立端到端加密连接"
            lanRuntimeById = mapOf(
                saved.peerDeviceId to (lanRuntimeById[saved.peerDeviceId] ?: LanPeerRuntimeState()).copy(
                    status = LanPeerConnectionStatus.OFFLINE,
                    lastError = msg,
                ),
            )
            recomputeUnifiedDevices(notifyWebViews = false)
            msg
        }
    }

    /**
     * Enters the LAN-only workspace after the user explicitly taps「进入工作台」on the pairing success page
     * (1:1 iOS `enterLanWorkbench()`).
     */
    fun enterPairedLanWorkspace(deviceId: String? = null) {
        if (isSignedInCloud) return
        val targetId = deviceId ?: primaryLanHost?.peerDeviceId
        val alreadyLanOnly = lanOnlyMode && activeAccountScopeKey == LAN_ONLY_CACHE_SCOPE
        if (!lanOnlyMode) {
            lanOnlyMode = true
            prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, true).apply()
        }
        closeAddLanDeviceSheet()
        if (!alreadyLanOnly) {
            activateLanOnlyWorkspaceScope()
        } else {
            recomputeUnifiedDevices(notifyWebViews = true)
            if (targetId != null) {
                connectLanDirectPeer(targetId, forceRefresh = false)
            }
        }
        destination = PrimaryDestination.NewSession(targetId)
    }

    fun reconnectLanPeer(deviceId: String) {
        val relayed = lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId }
        if (relayed != null) {
            if (relayed.viaCloud) {
                cloudLanListUnsupported.remove(relayed.relayHostDeviceId)
                scope.launch { refreshCloudRelayedPeers(relayed.relayHostDeviceId) }
            } else {
                connectLanDirectPeer(relayed.relayHostDeviceId, forceRefresh = true)
            }
            return
        }
        if (isLanDirectDevice(deviceId)) {
            connectLanDirectPeer(deviceId, forceRefresh = true)
        }
    }

    fun removeLanPeer(deviceId: String) {
        val removed = lanPeerStore.get(deviceId) ?: return
        if (!isSignedInCloud && lanOnlyMode) {
            disconnectLanAndReturnToSignIn()
            showToast("已断开「${removed.name}」的连接")
            return
        }
        lanPeerStore.remove(deviceId)
        lanConnectJobs.remove(deviceId)?.cancel()
        val relayedIds = lanRelayedByHost[deviceId].orEmpty().map { it.peerDeviceId }
        lanRelayedByHost = lanRelayedByHost - deviceId
        lanRuntimeById = lanRuntimeById - deviceId
        lanDirectPeers = lanPeerStore.all().take(1)
        cleanupRemovedDevice(deviceId)
        for (rid in relayedIds) {
            if (!isLanDevice(rid) && cloudDevices.none { it.id == rid }) {
                cleanupRemovedDevice(rid)
            }
        }
        recomputeUnifiedDevices(notifyWebViews = true)
        showToast("已移除内网设备「${removed.name}」")
    }

    private fun cancelAllLanConnectJobs() {
        val jobs = lanConnectJobs.values.toList()
        lanConnectJobs.clear()
        jobs.forEach { it.cancel() }
    }

    fun connectAllLanDirectPeers(forceRefresh: Boolean = false) {
        if (debugDemoActive || !canEnterWorkspace || isSignedInCloud) return
        val host = primaryLanHost ?: return
        connectLanDirectPeer(host.peerDeviceId, forceRefresh = forceRefresh)
    }

    fun connectLanDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) {
        if (debugDemoActive || !canEnterWorkspace || isSignedInCloud) return
        if (!isLanDirectDevice(peerDeviceId)) return
        val peer = lanDirectPeers.firstOrNull { it.peerDeviceId == peerDeviceId } ?: return
        if (isShadowedByCloudDevice(peer)) return

        lanConnectJobs.remove(peerDeviceId)?.cancel()
        val prevRuntime = lanRuntimeById[peerDeviceId]
        lanRuntimeById = lanRuntimeById + (
            peerDeviceId to (prevRuntime ?: LanPeerRuntimeState()).copy(
                status = LanPeerConnectionStatus.CONNECTING,
                lastError = null,
            )
        )
        recomputeUnifiedDevices(notifyWebViews = false)

        lanConnectJobs[peerDeviceId] = scope.launch {
            try {
                tunnelPool.tunnel(peerDeviceId, forceRefresh = forceRefresh)
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                // `onDirectLanFailed` already updated runtime; ensure we still settle if failure occurred before hook.
                val cur = lanRuntimeById[peerDeviceId]
                if (cur == null || cur.status == LanPeerConnectionStatus.CONNECTING) {
                    val revoked = err is PairingException && err.code == PairingErrorCode.TUNNEL_REVOKED
                    handleDirectLanFailed(peerDeviceId, err, revoked)
                }
            }
        }
    }

    private fun handleDirectLanConnected(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        latencyMs: Long,
        hello: LanHelloPayload,
        opened: LanOpenedTunnel,
    ) {
        if (!isLanDirectDevice(peerDeviceId)) return
        lanPeerStore.updateConnectionSuccess(
            peerDeviceId = peerDeviceId,
            winningEndpoint = winningEndpoint,
            remoteEndpoints = opened.response.endpoints.orEmpty().ifEmpty { hello.endpoints },
            hello = hello,
        )
        lanDirectPeers = lanPeerStore.all()
        val prev = lanRuntimeById[peerDeviceId]
        lanRuntimeById = lanRuntimeById + (
            peerDeviceId to LanPeerRuntimeState(
                status = LanPeerConnectionStatus.ONLINE,
                activeEndpoint = winningEndpoint,
                latencyMs = latencyMs,
                lastError = null,
                relayEnabled = prev?.relayEnabled ?: false,
            )
        )
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - peerDeviceId
        recomputeUnifiedDevices(notifyWebViews = true)
        syncDeviceWatchers(forceRebuild = false)
        scope.launch { refreshDeviceProjects(peerDeviceId) }
        scope.launch { refreshLanJumpPeers(peerDeviceId) }
        val conv = destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == peerDeviceId) {
            reconnectActiveConversation(force = false)
        }
    }

    private fun handleDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean) {
        if (debugDemoActive) return
        if (!isLanDirectDevice(peerDeviceId)) return
        val prev = lanRuntimeById[peerDeviceId]
        val nextStatus = if (revoked) LanPeerConnectionStatus.REVOKED else LanPeerConnectionStatus.OFFLINE
        val msg = err.message?.takeIf { it.isNotBlank() } ?: if (revoked) "这台电脑已移除本机的内网配对权限" else "无法连接到内网设备"
        lanRuntimeById = lanRuntimeById + (
            peerDeviceId to (prev ?: LanPeerRuntimeState()).copy(
                status = nextStatus,
                lastError = msg,
            )
        )
        // Mark all 1-hop relayed peers served by this jump host as offline immediately.
        lanRelayedByHost[peerDeviceId]?.let { existingRelayed ->
            if (existingRelayed.isNotEmpty()) {
                lanRelayedByHost = lanRelayedByHost + (
                    peerDeviceId to existingRelayed.map { it.copy(relayHostOnline = false) }
                )
            }
        }
        recomputeUnifiedDevices(notifyWebViews = true)
        syncDeviceWatchers(forceRebuild = false)
        if (revoked) {
            val name = resolveDeviceName(peerDeviceId)
            showToast("「$name」已移除本机内网配对权限，请重新配对。", "warning")
        }
    }

    /**
     * Strictly 1-hop jump peer discovery (Spec §1.3 & §6.2):
     * ONLY called on directly paired LAN hosts (`isLanDirectDevice(hostDeviceId)`), NEVER on relayed peers.
     */
    suspend fun refreshLanJumpPeers(hostDeviceId: String) {
        if (debugDemoActive || !canEnterWorkspace) return
        if (!isLanDirectDevice(hostDeviceId)) return
        val hostRuntime = lanRuntimeById[hostDeviceId]
        if (hostRuntime?.status != LanPeerConnectionStatus.ONLINE) return
        try {
            val resp = tunnelPool.withDeviceClient(hostDeviceId) { it.lanListPeers() }
            val hostName = resolveDeviceName(hostDeviceId)
            val entries = resp.peers
                .filter { it.peerDeviceId.isNotBlank() && it.peerDeviceId != hostDeviceId }
                .map { raw ->
                    LanRelayedPeerEntry.fromGenerated(
                        raw = raw,
                        relayHostDeviceId = hostDeviceId,
                        relayHostName = hostName,
                        relayHostOnline = true,
                    )
                }
            lanRelayedByHost = if (entries.isEmpty()) {
                lanRelayedByHost - hostDeviceId
            } else {
                lanRelayedByHost + (hostDeviceId to entries)
            }
            recomputeUnifiedDevices(notifyWebViews = true)
            syncDeviceWatchers(forceRebuild = false)
            for (relayed in lanRelayedPeers) {
                if (relayed.relayHostDeviceId == hostDeviceId && relayed.effectiveOnline) {
                    scope.launch { refreshDeviceProjects(relayed.peerDeviceId) }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                // Host Connector does not support or has disabled jump relay; cleanly clear stale entries.
                if (hostDeviceId in lanRelayedByHost) {
                    lanRelayedByHost = lanRelayedByHost - hostDeviceId
                    recomputeUnifiedDevices(notifyWebViews = true)
                }
                return
            }
            Log.d(TAG, "lan_list_peers($hostDeviceId) skipped: ${err.message}")
        }
    }

    /**
     * Strictly 1-hop cloud-account relayed peer discovery (`docs/v3/lan-mode-spec.md` §6.2 & §7.4):
     * - ONLY called when signed into a cloud account on owned, non-shared, online, accessible cloud hosts.
     * - Collaborator (shared) devices are NEVER queried.
     * - Older Connectors (`<= beta.8`) returning `unimplemented` / `method_not_found` / `PermissionDeniedException`
     *   silently degrade to `[]` without error banners.
     */
    suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null) {
        if (debugDemoActive || !isSignedInCloud || !canEnterWorkspace) return
        val candidates = if (hostDeviceId != null) {
            listOfNotNull(cloudDevices.firstOrNull { it.id == hostDeviceId })
        } else {
            cloudDevices
        }
        for (host in candidates) {
            if (DeviceSync.isSharedDevice(host)) continue
            if (host.id in cloudLanListUnsupported) continue
            if (host.presence != "online" || !isDeviceAccessible(host)) continue
            refreshCloudRelayedPeersForHost(host.id)
        }
    }

    private suspend fun refreshCloudRelayedPeersForHost(hostDeviceId: String) {
        if (debugDemoActive || !isSignedInCloud || !canEnterWorkspace) return
        val host = cloudDevices.firstOrNull { it.id == hostDeviceId } ?: return
        if (DeviceSync.isSharedDevice(host) || host.presence != "online" || !isDeviceAccessible(host)) return
        try {
            val resp = tunnelPool.withDeviceClient(hostDeviceId) { it.lanListPeers() }
            if (!isSignedInCloud || cloudDevices.none { it.id == hostDeviceId }) return
            val hostName = resolveDeviceName(hostDeviceId)
            val entries = resp.peers
                .filter { it.peerDeviceId.isNotBlank() && it.peerDeviceId != hostDeviceId }
                .map { raw ->
                    LanRelayedPeerEntry.fromGenerated(
                        raw = raw,
                        relayHostDeviceId = hostDeviceId,
                        relayHostName = hostName,
                        relayHostOnline = true,
                        viaCloud = true,
                    )
                }
            val prevPeerIds = cloudRelayedByHost[hostDeviceId].orEmpty().map { it.peerDeviceId }.toSet()
            cloudRelayedByHost = if (entries.isEmpty()) {
                cloudRelayedByHost - hostDeviceId
            } else {
                cloudRelayedByHost + (hostDeviceId to entries)
            }
            recomputeUnifiedDevices(notifyWebViews = true)
            val currentIds = devices.map { it.id }.toSet()
            for (oldPeerId in prevPeerIds) {
                if (oldPeerId !in currentIds) {
                    cleanupRemovedDevice(oldPeerId)
                }
            }
            syncDeviceWatchers(forceRebuild = false)
            for (relayed in lanRelayedPeers) {
                if (relayed.viaCloud && relayed.relayHostDeviceId == hostDeviceId && relayed.effectiveOnline) {
                    scope.launch { refreshDeviceProjects(relayed.peerDeviceId) }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (err: Throwable) {
            if (DeviceSync.isMethodNotFoundError(err) || err is PermissionDeniedException) {
                cloudLanListUnsupported.add(hostDeviceId)
                if (hostDeviceId in cloudRelayedByHost) {
                    val prevPeerIds = cloudRelayedByHost[hostDeviceId].orEmpty().map { it.peerDeviceId }
                    cloudRelayedByHost = cloudRelayedByHost - hostDeviceId
                    recomputeUnifiedDevices(notifyWebViews = true)
                    val currentIds = devices.map { it.id }.toSet()
                    for (oldPeerId in prevPeerIds) {
                        if (oldPeerId !in currentIds) cleanupRemovedDevice(oldPeerId)
                    }
                }
                return
            }
            Log.d(TAG, "cloud lan_list_peers($hostDeviceId) skipped: ${err.message}")
        }
    }

    private fun isShadowedByCloudDevice(peer: LanPeerRecord): Boolean {
        val cloudIds = cloudDevices.map { it.id }.toSet()
        if (peer.peerDeviceId in cloudIds) return true
        val cid = peer.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() }
        return cid != null && cid in cloudIds
    }

    private fun recomputeUnifiedDevices(notifyWebViews: Boolean) {
        // Signed-in cloud mode: owned cloud devices + 1-hop cloud-account relayed peers (`viaCloud = true`).
        // Signed-out LAN-only mode: single primary direct LAN host + its 1-hop relayed peers (`viaCloud = false`).
        val visibleDirect = if (isSignedInCloud) emptyList() else lanDirectPeers.take(1).filterNot(::isShadowedByCloudDevice)
        val filteredRelayed = if (isSignedInCloud) {
            val cloudById = cloudDevices.associateBy { it.id }
            val rawCloudRelayed = cloudRelayedByHost.flatMap { (hostId, list) ->
                val host = cloudById[hostId] ?: return@flatMap emptyList()
                if (DeviceSync.isSharedDevice(host)) return@flatMap emptyList()
                val info = deviceInfoById[hostId]
                val hostName = DeviceSync.resolveDeviceDisplayName(
                    settingsName = info?.settings?.deviceName,
                    deviceName = host.name,
                    statusName = info?.status?.deviceName,
                    hostname = info?.status?.hostname,
                    deviceId = hostId,
                )
                val hostOnline = host.presence == "online" && isDeviceAccessible(host)
                list.map { item ->
                    item.copy(
                        relayHostName = hostName,
                        relayHostOnline = hostOnline,
                        viaCloud = true,
                    )
                }
            }
            LanAntiDetour.filterRelayedPeers(
                relayedPeers = rawCloudRelayed,
                cloudDevices = cloudDevices,
                directLanPeers = emptyList(),
            )
        } else {
            val activeHostId = visibleDirect.firstOrNull()?.peerDeviceId
            val rawRelayed = if (activeHostId != null) lanRelayedByHost[activeHostId].orEmpty() else emptyList()
            LanAntiDetour.filterRelayedPeers(
                relayedPeers = rawRelayed,
                cloudDevices = cloudDevices,
                directLanPeers = visibleDirect,
            )
        }
        lanRelayedPeers = filteredRelayed

        val nextRoutes = LinkedHashMap<String, LanDeviceRoute>(visibleDirect.size + filteredRelayed.size)
        for (peer in visibleDirect) {
            nextRoutes[peer.peerDeviceId] = LanDeviceRoute.Direct(peer)
        }
        for (relayed in filteredRelayed) {
            if (relayed.peerDeviceId !in nextRoutes) {
                nextRoutes[relayed.peerDeviceId] = LanDeviceRoute.Relayed(relayed)
            }
        }
        lanRouteSnapshot = nextRoutes

        val directRecords = visibleDirect.map { peer ->
            val runtime = lanRuntimeById[peer.peerDeviceId]
            val presence = if (runtime?.status == LanPeerConnectionStatus.ONLINE) "online" else "offline"
            ListDevicesResponseDeviceRecord(
                id = peer.peerDeviceId,
                name = peer.name,
                color = peer.deviceColor,
                platform = peer.platform.orEmpty(),
                connectorVersion = "",
                modeHint = "encrypted",
                e2ePublicKeyHint = peer.e2ePublicKey,
                presence = presence,
                createdAt = peer.addedAt.ifBlank { "1970-01-01T00:00:00Z" },
                lastSeenAt = peer.lastConnectedAt ?: peer.addedAt.ifBlank { "1970-01-01T00:00:00Z" },
            )
        }
        val relayedRecords = filteredRelayed.map { entry ->
            ListDevicesResponseDeviceRecord(
                id = entry.peerDeviceId,
                name = entry.name,
                color = entry.deviceColor,
                platform = entry.platform.orEmpty(),
                connectorVersion = "",
                modeHint = "encrypted",
                e2ePublicKeyHint = entry.e2ePublicKey,
                presence = if (entry.effectiveOnline) "online" else "offline",
                createdAt = "1970-01-01T00:00:00Z",
                lastSeenAt = "1970-01-01T00:00:00Z",
            )
        }

        val nextUnified = cloudDevices + directRecords + relayedRecords
        val changed = nextUnified != devices
        devices = nextUnified
        tunnelPool.updateDeviceHints(nextUnified)
        if (lanOnlyMode && !isSignedInCloud) {
            devicesLoaded = true
        }
        if (notifyWebViews && changed) {
            pushDevicesToActiveWebViews()
            publishPushRuntimeSnapshot()
            refreshLiveUpdatesForDeviceChange()
        } else if (changed) {
            publishPushRuntimeSnapshot()
        }
    }

    fun isDevicePaired(deviceId: String): Boolean {
        if (isLanDirectDevice(deviceId)) {
            return lanRuntimeById[deviceId]?.status != LanPeerConnectionStatus.REVOKED
        }
        if (isLanRelayedDevice(deviceId)) {
            return true
        }
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        return trustStore.record(deviceId) != null
    }

    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean =
        DeviceSync.isSharedDevice(device)

    fun isSharedDevice(deviceId: String): Boolean =
        DeviceSync.isSharedDevice(devices.firstOrNull { it.id == deviceId })

    /** True when the remote device is treated as cloud E2EE-protected in UI (LAN devices have their own Wi-Fi identity). */
    fun isRemoteEncryptedDevice(device: ListDevicesResponseDeviceRecord): Boolean =
        !isLanDevice(device.id) && DeviceSync.isRemoteEncryptedDevice(device, hasTrust = isDevicePaired(device.id))

    /** True when the device stays isolated under "Work Devices" (shared OR cloud remote E2EE) and drills into Pane 2. */
    fun isIsolatedSidebarDevice(device: ListDevicesResponseDeviceRecord): Boolean =
        !isLanDevice(device.id) && DeviceSync.isIsolatedSidebarDevice(device, hasTrust = isDevicePaired(device.id))

    /**
     * Resolves the effective device color token for rendering:
     * collaborator local preference overrides server color on shared devices.
     */
    fun resolveDeviceColor(deviceId: String): String? {
        val dev = devices.firstOrNull { it.id == deviceId }
        return DeviceSync.resolveEffectiveDeviceColor(
            deviceId = deviceId,
            serverColor = dev?.color,
            isShared = DeviceSync.isSharedDevice(dev),
            localOverrides = sharedDeviceColors,
        )
    }

    fun setLocalSharedDeviceColor(deviceId: String, color: String?) {
        val normalized = DeviceSync.normalizeDeviceColor(color)
        val next = if (normalized == null) {
            sharedDeviceColors - deviceId
        } else {
            sharedDeviceColors + (deviceId to normalized)
        }
        sharedDeviceColors = next
        persistSharedDeviceColors(activeAccountScopeKey ?: auth.accountScopeKey(), next)
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
    }

    private fun sharedColorsPrefsKey(scopeKey: String): String = "shared_device_colors_${scopeKey.hashCode()}"

    private fun loadSharedDeviceColors(scopeKey: String): Map<String, String> {
        val raw = prefs.getString(sharedColorsPrefsKey(scopeKey), null) ?: return emptyMap()
        return runCatching {
            val obj = AAJson.parseToJsonElement(raw) as? JsonObject ?: return emptyMap()
            buildMap<String, String> {
                for ((k, v) in obj) {
                    val col = DeviceSync.normalizeDeviceColor((v as? JsonPrimitive)?.content)
                    if (col != null) put(k, col)
                }
            }
        }.getOrDefault(emptyMap())
    }

    private fun persistSharedDeviceColors(scopeKey: String, map: Map<String, String>) {
        val encoded = buildJsonObject {
            for ((k, v) in map) put(k, v)
        }.toString()
        prefs.edit().putString(sharedColorsPrefsKey(scopeKey), encoded).apply()
    }

    /** True when a locally pinned E2EE device now reports `mode_hint == "normal"` (Scenario 2 anti-downgrade block). */
    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        if (isLanDevice(device.id)) return false
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        val rec = trustStore.record(device.id) ?: return false
        return rec.requireE2ee && device.modeHint == "normal"
    }

    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean {
        if (device.presence != "online") return false
        if (isDeviceDowngraded(device)) return false
        return if (device.modeHint == "encrypted") isDevicePaired(device.id) else true
    }

    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        if (isLanDevice(device.id)) return false
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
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

    /**
     * Returns `true` when [agentId] on [deviceId] explicitly supports `subscription_usage`,
     * `false` when known unsupported, or `null` if agent metadata hasn't been fetched yet (`829baced9`).
     */
    fun subscriptionUsageSupported(deviceId: String, agentId: String): Boolean? {
        if (deviceId !in deviceAgentMetadataLoaded) return null
        return deviceUsageSupportedAgents[deviceId]?.contains(agentId) == true
    }

    fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) {
        val supported = agents.filter { it.usageSupported }.mapTo(LinkedHashSet()) { it.agentId }
        if (deviceUsageSupportedAgents[deviceId] != supported) {
            deviceUsageSupportedAgents = deviceUsageSupportedAgents + (deviceId to supported)
        }
        if (deviceId !in deviceAgentMetadataLoaded) {
            deviceAgentMetadataLoaded = deviceAgentMetadataLoaded + deviceId
        }
    }

    fun recordAgentUsageSupport(deviceId: String, agentId: String, supported: Boolean) {
        val current = deviceUsageSupportedAgents[deviceId].orEmpty()
        val updated = if (supported) current + agentId else current - agentId
        if (updated != current || deviceId !in deviceUsageSupportedAgents) {
            deviceUsageSupportedAgents = deviceUsageSupportedAgents + (deviceId to updated)
        }
        if (deviceId !in deviceAgentMetadataLoaded) {
            deviceAgentMetadataLoaded = deviceAgentMetadataLoaded + deviceId
        }
    }

    suspend fun ensureAgentUsageCapabilities(deviceId: String) {
        if (debugDemoActive || deviceId in deviceAgentMetadataLoaded) return
        val dev = devices.firstOrNull { it.id == deviceId } ?: return
        if (!isDeviceAccessible(dev)) return
        try {
            val resp = tunnelPool.withAgentsClient(deviceId) { it.list() }
            updateAgentUsageCapabilities(deviceId, resp.agents)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Throwable) {
            // Leave unknown on transient errors; sheet stays clean without spurious usage section.
        }
    }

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
                    val msg = dev.agentsanywhere.v3.core.ui.UiErrorFormatter.formatUserMessage(err, "无法连接到服务器")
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
        val prevById = cloudDevices.associateBy { it.id }
        val nextCloudIds = nextList.map { it.id }.toSet()

        // Clean up any cloud device that disappeared from the authoritative snapshot (never touch LAN peers).
        for (oldId in prevById.keys) {
            if (oldId !in nextCloudIds && !isLanDevice(oldId)) {
                cleanupRemovedDevice(oldId)
            }
        }
        val staleRelayedHosts = cloudRelayedByHost.keys.filter { it !in nextCloudIds }
        if (staleRelayedHosts.isNotEmpty()) {
            val stalePeerIds = staleRelayedHosts.flatMap { cloudRelayedByHost[it].orEmpty().map { p -> p.peerDeviceId } }
            cloudRelayedByHost = cloudRelayedByHost.filterKeys { it in nextCloudIds }
            staleRelayedHosts.forEach { cloudLanListUnsupported.remove(it) }
            stalePeerIds.forEach { pid ->
                if (pid !in nextCloudIds && !isLanDirectDevice(pid)) {
                    cleanupRemovedDevice(pid)
                }
            }
        }

        cloudDevices = nextList
        recomputeUnifiedDevices(notifyWebViews = false)
        scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(nextList)

        if (prevById.isNotEmpty()) {
            for (dev in nextList) {
                applyDeviceTransition(prevById[dev.id], dev, skipNormalRefresh = true)
            }
        }
        val retainedIds = devices.map { it.id }.toSet()
        // Record blocked downgrade state on cold snapshot so inline error banners stay aligned with modal dialog.
        var nextErrMap = encryptedConnectionErrorByDevice.filterKeys { it in retainedIds }
        for (dev in nextList) {
            if (isDeviceNormalDowngraded(dev)) {
                nextErrMap = nextErrMap + (dev.id to NORMAL_DOWNGRADE_BLOCKED_MSG)
            }
        }

        mergeState = SessionMerge.retainDevices(mergeState, retainedIds)
        projectsStore.retainDevices(currentProjectAccountScope(), retainedIds)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.retainDevices(retainedIds)
        deviceInfoById = deviceInfoById.filterKeys { it in retainedIds }
        sortModeByDevice = sortModeByDevice.filterKeys { it in retainedIds }
        encryptedConnectionErrorByDevice = nextErrMap

        syncDeviceWatchers(forceRebuild = false)
        refreshAllDeviceProjects()
        scope.launch { refreshCloudRelayedPeers() }
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
    }

    private fun applyDeviceUpsert(nextDev: ListDevicesResponseDeviceRecord) {
        val prevDev = cloudDevices.firstOrNull { it.id == nextDev.id }
        val nextList = if (prevDev != null) {
            cloudDevices.map { if (it.id == nextDev.id) nextDev else it }
        } else {
            cloudDevices + nextDev
        }
        cloudDevices = nextList
        recomputeUnifiedDevices(notifyWebViews = false)
        scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(listOf(nextDev))

        val transition = applyDeviceTransition(prevDev, nextDev, skipNormalRefresh = false)
        if (!DeviceSync.isSharedDevice(nextDev) && nextDev.presence == "online" && isDeviceAccessible(nextDev)) {
            if (prevDev == null || prevDev.presence != "online" || transition.shouldAutoReconnectEncrypted || transition.shouldRefreshNormalOnline) {
                cloudLanListUnsupported.remove(nextDev.id)
                scope.launch { refreshCloudRelayedPeers(nextDev.id) }
            }
        }
        syncDeviceWatchers(forceRebuild = false)
        if (transition.appearanceChanged ||
            prevDev == null ||
            prevDev.presence != nextDev.presence ||
            prevDev.modeHint != nextDev.modeHint ||
            prevDev.ownership != nextDev.ownership ||
            prevDev.ownerDisplayName != nextDev.ownerDisplayName
        ) {
            pushDevicesToActiveWebViews()
            refreshLiveUpdatesForDeviceChange()
        }
    }

    private fun applyDeviceRemoved(deviceId: String) {
        val orphanedRelayedIds = cloudRelayedByHost[deviceId].orEmpty().map { it.peerDeviceId }
        cloudRelayedByHost = cloudRelayedByHost - deviceId
        cloudLanListUnsupported.remove(deviceId)
        cleanupRemovedDevice(deviceId)
        cloudDevices = cloudDevices.filterNot { it.id == deviceId }
        recomputeUnifiedDevices(notifyWebViews = false)
        scheduleDevicesPersist(cloudDevices)
        val remainingIds = devices.map { it.id }.toSet()
        for (pid in orphanedRelayedIds) {
            if (pid !in remainingIds) {
                cleanupRemovedDevice(pid)
            }
        }
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
    }

    private fun cleanupRemovedDevice(deviceId: String) {
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceWatchers.remove(deviceId)?.cancel()
        deviceWatchUnsupported.remove(deviceId)
        slicePersistJobs.remove(deviceId)?.cancel()
        tunnelPool.removeDeviceHints(deviceId)
        scope.launch { tunnelPool.invalidate(deviceId) }
        if (trustStore.record(deviceId) != null) {
            val targetTrust = trustStore
            scope.launch {
                withContext(Dispatchers.IO) { targetTrust.remove(deviceId) }
                if (trustStore === targetTrust) trustStoreRevision += 1
            }
        }
        if (deviceId in sharedDeviceColors) {
            val nextColors = sharedDeviceColors - deviceId
            sharedDeviceColors = nextColors
            persistSharedDeviceColors(activeAccountScopeKey ?: auth.accountScopeKey(), nextColors)
        }
        deviceInfoById = deviceInfoById - deviceId
        deviceUsageSupportedAgents = deviceUsageSupportedAgents - deviceId
        deviceAgentMetadataLoaded = deviceAgentMetadataLoaded - deviceId
        projectsStore.removeDevice(currentProjectAccountScope(), deviceId)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.onDeviceRemoved(deviceId)
        sortModeByDevice = sortModeByDevice - deviceId
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
        activatedEncryptedDevices.remove(deviceId)
        subscriptionUsageStore.invalidateDevice(deviceId)
        mergeState = SessionMerge.removeDevice(mergeState, deviceId)
        removeSessionSliceAsync(deviceId)
        if (deviceSettingsRequest?.deviceId == deviceId) {
            closeDeviceSettingsSheet()
        }
        val conv = destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            stopConversationWatch(clearState = true)
            destination = PrimaryDestination.NewSession()
        } else if ((destination as? PrimaryDestination.Device)?.deviceId == deviceId ||
            (destination as? PrimaryDestination.NewSession)?.deviceId == deviceId
        ) {
            destination = PrimaryDestination.NewSession()
        }
    }

    private fun syncTrustHintsAndAppearance(list: List<ListDevicesResponseDeviceRecord>) {
        var nextInfoMap = deviceInfoById
        for (dev in list) {
            updateTrustNameHintAsync(dev.id, dev.name)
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
            sessionMetaMutations.onDeviceDisconnected(id)
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            deviceInfoById[id]?.let { existing ->
                deviceInfoById = deviceInfoById + (id to existing.clearError())
            }
            // Preserve cached sessions read-only while marking slice offline & stale.
            mergeState = SessionMerge.markDeviceOffline(mergeState, id)
            val conv = destination as? PrimaryDestination.Conversation
            if (conv?.deviceId == id) {
                syncClearJob?.cancel()
                syncClearJob = null
                syncStateMachine.resetToLive()
                activeConversationSyncPhase = ConversationSyncPhase.Live
                activeConversationStale = true
            }
        }

        if (transition.switchedToEncryptedUnpaired) {
            // E2EE zero-plaintext-residue redline: close tunnel and purge all cached plaintext data.
            deviceSessionWatchers.remove(id)?.cancel()
            deviceWatchers.remove(id)?.cancel()
            slicePersistJobs.remove(id)?.cancel()
            scope.launch { tunnelPool.invalidate(id) }
            deviceInfoById = deviceInfoById - id
            deviceUsageSupportedAgents = deviceUsageSupportedAgents - id
            deviceAgentMetadataLoaded = deviceAgentMetadataLoaded - id
            projectsStore.removeDevice(currentProjectAccountScope(), id)
            projectsByDevice = projectsStore.snapshotMap()
            sessionMetaMutations.onDeviceRemoved(id)
            sortModeByDevice = sortModeByDevice - id
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            mergeState = SessionMerge.removeDevice(mergeState, id)
            removeSessionSliceAsync(id)
            val conv = destination as? PrimaryDestination.Conversation
            if (conv?.deviceId == id) {
                stopConversationWatch(clearState = true)
                sasPairingSheet = SasPairingUiState.Ready(id, resolveDeviceName(id))
            }
            val openDev = destination as? PrimaryDestination.Device
            if (openDev?.deviceId == id) {
                replayCurrentRouteToMain()
            }
        }

        if (transition.switchedToNormal) {
            deviceSessionWatchers.remove(id)?.cancel()
            deviceWatchers.remove(id)?.cancel()
            scope.launch { tunnelPool.invalidate(id) }
            sessionMetaMutations.onDeviceDisconnected(id)
            if (hasTrust) {
                // Anti-downgrade invariant: NEVER silently downgrade a pinned E2EE device to plaintext!
                dismissedNormalFallbackIds = dismissedNormalFallbackIds - id
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (id to NORMAL_DOWNGRADE_BLOCKED_MSG)
                val existingInfo = deviceInfoById[id] ?: CachedDeviceInfoState()
                deviceInfoById = deviceInfoById + (id to existingInfo.withError(PairingErrorCode.E2E_REQUIRED_LOCALLY.wire, NORMAL_DOWNGRADE_BLOCKED_MSG))
                val conv = destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    stopConversationWatch(clearState = false)
                    activeConversationErrorBanner = NORMAL_DOWNGRADE_BLOCKED_MSG
                }
                val openDev = destination as? PrimaryDestination.Device
                if (openDev?.deviceId == id) {
                    replayCurrentRouteToMain()
                }
            } else {
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
                deviceInfoById[id]?.let { existing ->
                    deviceInfoById = deviceInfoById + (id to existing.clearError())
                }
            }
        }

        if (transition.shouldAutoReconnectEncrypted) {
            deviceWatchUnsupported.remove(id)
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            deviceInfoById[id]?.let { existing ->
                deviceInfoById = deviceInfoById + (id to existing.clearError())
            }
            scope.launch {
                val ok = try {
                    tunnelPool.tunnel(id, forceRefresh = true)
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (id to err.message)
                    }
                    false
                } catch (err: Throwable) {
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (id to (err.message ?: "重连加密设备失败"))
                    false
                }
                if (ok) {
                    refreshDeviceProjects(id)
                    restartWatchersForDevice(id)
                    val conv = destination as? PrimaryDestination.Conversation
                    if (conv?.deviceId == id) {
                        reconnectActiveConversation(force = false)
                    }
                }
            }
        }

        if (transition.shouldRefreshNormalOnline && !skipNormalRefresh) {
            deviceWatchUnsupported.remove(id)
            deviceInfoById[id]?.let { existing ->
                deviceInfoById = deviceInfoById + (id to existing.clearError())
            }
            scope.launch {
                refreshDeviceProjects(id)
                restartWatchersForDevice(id)
                val conv = destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    reconnectActiveConversation(force = false)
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
        if (debugDemoActive || !shouldKeepSessionWatchersAlive) return
        val dev = devices.firstOrNull { it.id == deviceId } ?: return
        if (!isDeviceAccessible(dev)) return
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceSessionWatchers[deviceId] = scope.launch { runDeviceSessionsWatchLoop(deviceId) }
        if (isAppForegrounded) {
            deviceWatchers.remove(deviceId)?.cancel()
            if (deviceId !in deviceWatchUnsupported) {
                deviceWatchers[deviceId] = scope.launch { runDeviceWatchLoop(deviceId) }
            }
        }
    }

    private fun syncDeviceWatchers(forceRebuild: Boolean) {
        if (debugDemoActive || !shouldKeepSessionWatchersAlive) return
        val desired = devices.filter(::isDeviceAccessible).map { it.id }.toSet()
        for (existingId in deviceSessionWatchers.keys.toList()) {
            if (forceRebuild || existingId !in desired) {
                deviceSessionWatchers.remove(existingId)?.cancel()
            }
        }
        for (existingId in deviceWatchers.keys.toList()) {
            if (!isAppForegrounded || forceRebuild || existingId !in desired) {
                deviceWatchers.remove(existingId)?.cancel()
            }
        }
        for (deviceId in desired) {
            if (deviceSessionWatchers[deviceId]?.isActive != true) {
                deviceSessionWatchers[deviceId] = scope.launch {
                    runDeviceSessionsWatchLoop(deviceId)
                }
            }
            if (isAppForegrounded && deviceId !in deviceWatchUnsupported && deviceWatchers[deviceId]?.isActive != true) {
                deviceWatchers[deviceId] = scope.launch {
                    runDeviceWatchLoop(deviceId)
                }
            }
        }
    }

    private val shouldKeepSessionWatchersAlive: Boolean
        get() = isAppForegrounded || LiveKeepAliveService.isActive

    private suspend fun runDeviceSessionsWatchLoop(deviceId: String) {
        var attempt = 0
        while (scope.isActive && canEnterWorkspace && shouldKeepSessionWatchersAlive) {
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
                    observeWatchSessionNotification(deviceId, ev)
                    val res = sessionMetaMutations.applySessionsWatchEvent(deviceId, ev)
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
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (deviceId to err.message)
                    }
                    return
                }
                if (err is PermissionDeniedException) {
                    return
                }
                Log.w(TAG, "watch_sessions($deviceId) dropped: ${err.message}")
                tunnelId?.let { tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !canEnterWorkspace || !shouldKeepSessionWatchersAlive) return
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
        while (scope.isActive && canEnterWorkspace && isAppForegrounded) {
            val dev = devices.firstOrNull { it.id == deviceId }
            if (dev == null || !isDeviceAccessible(dev)) return
            val streamStartedAt = System.currentTimeMillis()
            var tunnelId: String? = null
            val watchToken = projectsStore.beginWatchStream(currentProjectAccountScope(), deviceId)
            try {
                val (openedTunnelId, flow) = tunnelPool.openDeviceWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (dev.modeHint == "encrypted") {
                    activatedEncryptedDevices.add(deviceId)
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
                }
                flow.collect { ev ->
                    if (!projectsStore.isCurrentDeviceLifecycle(watchToken)) return@collect
                    if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                        attempt = 0
                    }
                    when (ev.type) {
                        "snapshot", "projects_updated" -> {
                            ev.projects?.let { list ->
                                val mapped = list.map(SidebarProjectInput::fromRecord)
                                val applied = if (ev.type == "snapshot") {
                                    projectsStore.applyWatchSnapshot(watchToken, mapped)
                                } else {
                                    projectsStore.applyWatchProjectsUpdated(watchToken, mapped)
                                }
                                if (applied) {
                                    projectsByDevice = projectsStore.snapshotMap()
                                }
                            }
                            if (ev.type == "snapshot") {
                                ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                                if (isSignedInCloud && !isLanDevice(deviceId) && !isSharedDevice(deviceId)) {
                                    scope.launch { refreshCloudRelayedPeers(deviceId) }
                                }
                            }
                        }
                        "settings_updated" -> {
                            ev.info?.let { applyLiveDeviceInfo(deviceId, it) }
                            if (isLanDirectDevice(deviceId)) {
                                scope.launch { refreshLanJumpPeers(deviceId) }
                            } else if (isSignedInCloud && !isLanDevice(deviceId) && !isSharedDevice(deviceId)) {
                                scope.launch { refreshCloudRelayedPeers(deviceId) }
                            }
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
                    deviceWatchUnsupported.add(deviceId)
                    Log.i(TAG, "Device/watch($deviceId) not supported by older Connector; using fallback polling")
                    return
                }
                if (err is PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        val current = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
                        deviceInfoById = deviceInfoById + (deviceId to current.withError(err.code.wire, err.message))
                        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (deviceId to err.message)
                    }
                    return
                }
                if (err is PermissionDeniedException) {
                    return
                }
                Log.w(TAG, "Device/watch($deviceId) dropped: ${err.message}")
                tunnelId?.let { tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !canEnterWorkspace || !isAppForegrounded) return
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

        if (isLanDirectDevice(deviceId)) {
            val remoteEndpoints = info.lanEndpoints?.map(LanEndpoint::fromGenerated)
            val prevRecord = lanDirectPeers.firstOrNull { it.peerDeviceId == deviceId }
            val updated = lanPeerStore.updateAppearance(
                peerDeviceId = deviceId,
                name = nextName,
                hasColorPatch = true,
                color = nextColor,
                endpoints = remoteEndpoints,
            )
            if (updated != null && updated != prevRecord) {
                lanDirectPeers = lanPeerStore.all()
            }
            val prevRuntime = lanRuntimeById[deviceId]
            val relayFlag = info.lanRelayEnabled
            if (relayFlag != null && prevRuntime != null && prevRuntime.relayEnabled != relayFlag) {
                lanRuntimeById = lanRuntimeById + (deviceId to prevRuntime.copy(relayEnabled = relayFlag))
                scope.launch { refreshLanJumpPeers(deviceId) }
            }
            recomputeUnifiedDevices(notifyWebViews = true)
            return
        }

        if (isLanRelayedDevice(deviceId)) {
            val patchedLanMap = lanRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = nextName ?: item.name,
                        deviceColor = nextColor,
                    )
                }
            }
            val patchedCloudMap = cloudRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = nextName ?: item.name,
                        deviceColor = nextColor,
                    )
                }
            }
            if (patchedLanMap != lanRelayedByHost || patchedCloudMap != cloudRelayedByHost) {
                lanRelayedByHost = patchedLanMap
                cloudRelayedByHost = patchedCloudMap
                recomputeUnifiedDevices(notifyWebViews = true)
            }
            return
        }

        var appearanceChanged = false
        if (currentDev != null) {
            val resolvedName = nextName ?: currentDev.name
            val colorChanged = DeviceSync.normalizeDeviceColor(currentDev.color) != nextColor
            val nameChanged = currentDev.name != resolvedName
            if (nameChanged || colorChanged) {
                appearanceChanged = true
                cloudDevices = cloudDevices.map { d ->
                    if (d.id == deviceId) d.copy(name = resolvedName, color = nextColor) else d
                }
                recomputeUnifiedDevices(notifyWebViews = false)
                scheduleDevicesPersist(cloudDevices)
            }
        }
        if (nextName != null) {
            updateTrustNameHintAsync(deviceId, nextName)
        }
        if (appearanceChanged) {
            pushDevicesToActiveWebViews()
            refreshLiveUpdatesForDeviceChange()
        }
        // If `Device/watch` reports a protection mode flip before `Control/watch_devices` upsert arrives,
        // apply the exact same lifecycle transition immediately so E2EE downgrade/upgrade never lags.
        val reportedMode = info.mode?.trim()?.takeIf { it == "normal" || it == "encrypted" }
        val latestDev = cloudDevices.firstOrNull { it.id == deviceId }
        if (reportedMode != null && latestDev != null && latestDev.modeHint != reportedMode) {
            applyDeviceUpsert(latestDev.copy(modeHint = reportedMode))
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
        while (scope.isActive && canEnterWorkspace && isAppForegrounded) {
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
                    updateAgentUsageCapabilities(deviceId, list)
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
            if (!scope.isActive || !canEnterWorkspace || !isAppForegrounded) return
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
        val isLan = isLanDevice(deviceId)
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
        } else if (!isLan) {
            if (trimmedName != null) control.renameDevice(deviceId, trimmedName)
            if (hasColor) control.setDeviceColor(deviceId, normalizedColor)
        } else {
            throw IllegalStateException("设备当前离线，连接后再修改外观设置。")
        }
        if (isLanDirectDevice(deviceId)) {
            lanPeerStore.updateAppearance(
                peerDeviceId = deviceId,
                name = trimmedName,
                hasColorPatch = hasColor,
                color = normalizedColor,
            )
            lanDirectPeers = lanPeerStore.all()
            recomputeUnifiedDevices(notifyWebViews = false)
        } else if (isLanRelayedDevice(deviceId)) {
            lanRelayedByHost = lanRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = trimmedName ?: item.name,
                        deviceColor = if (hasColor) normalizedColor else item.deviceColor,
                    )
                }
            }
            cloudRelayedByHost = cloudRelayedByHost.mapValues { (_, list) ->
                list.map { item ->
                    if (item.peerDeviceId != deviceId) item
                    else item.copy(
                        name = trimmedName ?: item.name,
                        deviceColor = if (hasColor) normalizedColor else item.deviceColor,
                    )
                }
            }
            recomputeUnifiedDevices(notifyWebViews = false)
        } else {
            cloudDevices = cloudDevices.map { d ->
                if (d.id != deviceId) d
                else d.copy(
                    name = trimmedName ?: d.name,
                    color = if (hasColor) normalizedColor else d.color,
                )
            }
            recomputeUnifiedDevices(notifyWebViews = false)
            scheduleDevicesPersist(cloudDevices)
        }
        deviceInfoById[deviceId]?.let { existing ->
            deviceInfoById = deviceInfoById + (
                deviceId to existing.patchAppearance(
                    name = trimmedName,
                    hasColorPatch = hasColor,
                    color = normalizedColor,
                )
            )
        }
        if (trimmedName != null) {
            updateTrustNameHintAsync(deviceId, trimmedName)
        }
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
    }

    suspend fun refreshDeviceTelemetryInfo(deviceId: String) {
        if (debugDemoActive) return
        val info = tunnelPool.withDeviceClient(deviceId) { it.info() }
        val dev = devices.firstOrNull { it.id == deviceId }
        val prev = deviceInfoById[deviceId] ?: CachedDeviceInfoState()
        deviceInfoById = deviceInfoById + (deviceId to prev.patchFromDeviceInfo(info, fallbackMode = dev?.modeHint))
    }

    suspend fun updateDeviceTelemetry(deviceId: String, enabled: Boolean) {
        val prev = deviceInfoById[deviceId]
        val optimistic = (prev ?: CachedDeviceInfoState()).patchTelemetry(telemetryEnabled = enabled)
        deviceInfoById = deviceInfoById + (deviceId to optimistic)
        if (debugDemoActive) return
        try {
            val updated = tunnelPool.withDeviceClient(deviceId) {
                it.updateSettings(telemetryEnabled = enabled)
            }
            val current = deviceInfoById[deviceId] ?: optimistic
            deviceInfoById = deviceInfoById + (
                deviceId to current.patchTelemetry(
                    telemetryEnabled = updated.telemetryEnabled ?: enabled,
                    telemetryEnvDisabled = updated.telemetryEnvDisabled,
                )
            )
        } catch (err: Throwable) {
            deviceInfoById = if (prev != null) deviceInfoById + (deviceId to prev) else deviceInfoById - deviceId
            throw err
        }
    }

    private fun scheduleDevicesPersist(snapshot: List<ListDevicesResponseDeviceRecord>) {
        val targetCache = cache
        devicesPersistJob?.cancel()
        devicesPersistJob = scope.launch {
            delay(250L)
            withContext(Dispatchers.IO) { targetCache.saveDevices(snapshot) }
        }
    }

    private fun removeSessionSliceAsync(deviceId: String) {
        val targetCache = cache
        ioScope.launch { targetCache.removeSessionSlice(deviceId) }
    }

    private fun updateTrustNameHintAsync(deviceId: String, name: String?) {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val targetTrust = trustStore
        val existing = targetTrust.record(deviceId) ?: return
        if (existing.deviceNameHint == trimmed) return
        scope.launch {
            val updated = withContext(Dispatchers.IO) { targetTrust.updateNameHint(deviceId, trimmed) }
            if (updated && trustStore === targetTrust) {
                trustStoreRevision += 1
            }
        }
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
            if (isSignedInCloud) {
                cloudLanListUnsupported.clear()
                runCatching {
                    val list = control.listDevices()
                    devicesLoaded = true
                    devicesError = null
                    applyDevicesSnapshot(list)
                    refreshAllSessions()
                }.onFailure { err ->
                    if (err is CancellationException) throw err
                    devicesError = dev.agentsanywhere.v3.core.ui.UiErrorFormatter.formatUserMessage(err, "刷新设备失败")
                }
            } else {
                devicesLoaded = true
                devicesError = null
                recomputeUnifiedDevices(notifyWebViews = true)
            }
            connectAllLanDirectPeers(forceRefresh = true)
        }
    }

    suspend fun refreshAllSessions() {
        if (isSignedInCloud) {
            val localE2ee = trustStore.localE2eeDeviceIds()
            try {
                val results = control.listSessionsOnce()
                for (r in results) {
                    // Never overwrite a device already fed by a live direct `watch_sessions` stream (`e868433ff`),
                    // EXCEPT when a locally pinned E2EE device reports plaintext `ok` (Rule 4 anti-downgrade).
                    if (mergeState.hasLiveTunnelSlice(r.deviceId) && !(r.deviceId in localE2ee && r.status == "ok")) continue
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

    private fun currentProjectAccountScope(): String =
        activeAccountScopeKey
            ?: if (lanOnlyMode) LAN_ONLY_CACHE_SCOPE else DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE

    suspend fun refreshDeviceProjects(deviceId: String) {
        if (debugDemoActive) return
        val refreshToken = projectsStore.beginRefresh(currentProjectAccountScope(), deviceId)
        runCatching {
            val resp = tunnelPool.withDeviceClient(deviceId) { it.listProjects(includeArchived = true) }
            if (projectsStore.commitRefresh(refreshToken, resp.projects.map(SidebarProjectInput::fromRecord))) {
                projectsByDevice = projectsStore.snapshotMap()
            }
            val info = runCatching { tunnelPool.withDeviceClient(deviceId) { it.info() } }.getOrNull()
            if (info != null && projectsStore.isCurrentDeviceLifecycle(refreshToken)) {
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
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val prevRec = projectsByDevice[deviceId].orEmpty().firstOrNull {
            (projectId != null && it.id == projectId) || SidebarTree.projectCwdOf(it.cwd) == SidebarTree.projectCwdOf(cwd)
        }
        val wasPinned = prevRec?.pinned == true
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = name,
                    pinned = false,
                    archived = true,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (debugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (debugDemoActive) {
                            null
                        } else {
                            tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(id = resolvedId, pinned = false, archived = true)
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = { resolvedId ->
                        SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = false, archived = true)
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> {
                    val resolvedId = outcome.value?.id ?: projectId ?: return@launch
                    showToast(
                        message = "已隐藏项目「$name」",
                        actionLabel = "撤销",
                        onAction = {
                            if (projectMutations.isLifecycleCurrent(lifecycle)) {
                                restoreProject(deviceId, resolvedId, restorePinned = wasPinned, lifecycle = lifecycle)
                            }
                        },
                    )
                }
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        showToast(outcome.error.message ?: "隐藏项目失败", "danger")
                    }
                }
            }
        }
    }

    fun restoreProject(
        deviceId: String,
        projectId: String,
        restorePinned: Boolean = false,
        lifecycle: ProjectDeviceLifecycleToken? = null,
    ) {
        val frozen = lifecycle ?: projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(frozen)) return
        val existing = projectsByDevice[deviceId].orEmpty().firstOrNull { it.id == projectId }
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = existing?.cwd,
                    fallbackName = existing?.name,
                    pinned = if (restorePinned) true else null,
                    archived = false,
                    lifecycle = frozen,
                    performUpdate = { resolvedId ->
                        if (debugDemoActive) {
                            null
                        } else {
                            tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(
                                    id = resolvedId,
                                    pinned = if (restorePinned) true else null,
                                    archived = false,
                                )
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = {
                        val fallbackNow = java.time.Instant.now().toString()
                        existing?.copy(
                            archived = false,
                            pinned = if (restorePinned) true else existing.pinned,
                            updatedAt = fallbackNow,
                        )
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> showToast("已恢复项目显示", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        showToast(outcome.error.message ?: "恢复项目失败", "danger")
                    }
                }
            }
        }
    }

    fun hideSession(deviceId: String, sessionId: String) {
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val current = mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId } ?: return
        val wasPinned = current.pinned
        scope.launch {
            try {
                if (!debugDemoActive) {
                    if (wasPinned) {
                        tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, false) }
                        if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                    }
                    tunnelPool.withDeviceClient(deviceId) { it.setSessionArchived(sessionId, archived = true) }
                }
                if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, pinned = false, archived = true)
                sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
                scheduleSlicePersist(deviceId)
                if (destination == PrimaryDestination.Conversation(deviceId, sessionId)) {
                    destination = PrimaryDestination.NewSession()
                    clearActiveConversation()
                }
                showToast(
                    message = "已隐藏对话「${current.title.ifBlank { "未命名对话" }}」",
                    actionLabel = "撤销",
                    onAction = {
                        if (projectMutations.isLifecycleCurrent(lifecycle)) {
                            restoreSession(deviceId, sessionId, restorePinned = wasPinned)
                        }
                    },
                )
            } catch (err: Throwable) {
                if (projectMutations.isLifecycleCurrent(lifecycle)) {
                    showToast(err.message ?: "隐藏对话失败", "danger")
                }
            }
        }
    }

    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) {
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val session = mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
        val hiddenParent = session?.let {
            SidebarTree.findHiddenParentProject(it, projectsByDevice[deviceId].orEmpty())
        }
        scope.launch {
            try {
                if (hiddenParent != null) {
                    when (
                        val parentOutcome = projectMutations.ensureAndUpdateProject(
                            deviceId = deviceId,
                            projectId = hiddenParent.id,
                            cwd = hiddenParent.cwd,
                            fallbackName = hiddenParent.name,
                            archived = false,
                            lifecycle = lifecycle,
                            performUpdate = { resolvedId ->
                                if (debugDemoActive) {
                                    null
                                } else {
                                    tunnelPool.withDeviceClient(deviceId) {
                                        it.updateProject(id = resolvedId, archived = false)
                                    }.let(SidebarProjectInput::fromProjectRecord)
                                }
                            },
                            fallbackCommitted = {
                                hiddenParent.copy(archived = false, updatedAt = java.time.Instant.now().toString())
                            },
                        )
                    ) {
                        is ProjectMutationResult.Committed -> Unit
                        is ProjectMutationResult.AbortedStale -> return@launch
                        is ProjectMutationResult.Failed -> throw parentOutcome.error
                    }
                    if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                }
                val restoredMeta = if (!debugDemoActive) {
                    val unarchived = tunnelPool.withDeviceClient(deviceId) {
                        it.setSessionArchived(sessionId, archived = false)
                    }
                    if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                    if (restorePinned) {
                        tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, true) }
                    } else {
                        unarchived
                    }
                } else {
                    null
                }
                if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                mergeState = SessionMerge.patchSessionMeta(
                    mergeState,
                    deviceId,
                    sessionId,
                    pinned = restoredMeta?.pinned ?: if (restorePinned) true else null,
                    archived = false,
                    sortKey = restoredMeta?.sortKey?.takeIf { it.isNotBlank() },
                    updatedAt = restoredMeta?.updatedAt?.takeIf { it.isNotBlank() } ?: java.time.Instant.now().toString(),
                )
                if (restoredMeta != null || restorePinned) {
                    sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
                }
                scheduleSlicePersist(deviceId)
                val msg = if (hiddenParent != null) {
                    "已恢复对话，并同时恢复所属项目「${hiddenParent.name}」"
                } else {
                    "已恢复对话显示"
                }
                showToast(msg, "success")
            } catch (err: Throwable) {
                if (projectMutations.isLifecycleCurrent(lifecycle)) {
                    showToast(err.message ?: "恢复对话失败", "danger")
                }
            }
        }
    }

    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) {
        val token = sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.PINNED) ?: return
        scope.launch {
            when (
                val outcome = sessionMetaMutations.completePinMutation(
                    token = token,
                    requestedPinned = pinned,
                    performRpc = {
                        if (debugDemoActive) {
                            pinned
                        } else {
                            tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, pinned) }.pinned
                        }
                    },
                )
            ) {
                is SessionMetaMutationResult.Committed, is SessionMetaMutationResult.IgnoredStale -> Unit
                is SessionMetaMutationResult.Failed -> {
                    if (outcome.isCurrent) {
                        showToast(outcome.error.message ?: "更新置顶状态失败", "danger")
                    }
                }
            }
        }
    }

    fun renameSession(deviceId: String, sessionId: String, newTitle: String) {
        val trimmed = newTitle.trim()
        if (trimmed.isEmpty()) return
        val token = sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.TITLE) ?: return
        scope.launch {
            when (
                val outcome = sessionMetaMutations.completeRenameMutation(
                    token = token,
                    requestedTitle = trimmed,
                    performRpc = {
                        if (debugDemoActive) {
                            trimmed
                        } else {
                            tunnelPool.withDeviceClient(deviceId) { it.renameSession(sessionId, trimmed) }.title
                        }
                    },
                )
            ) {
                is SessionMetaMutationResult.Committed, is SessionMetaMutationResult.IgnoredStale -> Unit
                is SessionMetaMutationResult.Failed -> {
                    if (outcome.isCurrent) {
                        showToast(outcome.error.message ?: "重命名失败", "danger")
                    }
                }
            }
        }
    }

    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) {
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = name,
                    pinned = pinned,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (debugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (debugDemoActive) {
                            null
                        } else {
                            tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(id = resolvedId, pinned = pinned)
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = { resolvedId ->
                        SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = pinned)
                    },
                )
            ) {
                is ProjectMutationResult.Committed, is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        showToast(outcome.error.message ?: "更新项目置顶失败", "danger")
                    }
                }
            }
        }
    }

    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) {
        val trimmed = newName.trim()
        if (trimmed.isEmpty() || trimmed == currentName) return
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = currentName,
                    name = trimmed,
                    manual = true,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (debugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = currentName).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (debugDemoActive) {
                            null
                        } else {
                            tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(id = resolvedId, name = trimmed)
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = { resolvedId ->
                        SidebarProjectInput(id = resolvedId, cwd = cwd, name = trimmed, pinned = false, manual = true)
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> showToast("已重命名项目", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        showToast(outcome.error.message ?: "重命名项目失败", "danger")
                    }
                }
            }
        }
    }

    fun createProject(deviceId: String, cwd: String, name: String? = null) {
        val trimmedCwd = cwd.trim()
        if (trimmedCwd.isEmpty()) return
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val optimisticName = name?.trim()?.ifEmpty { null }
            ?: trimmedCwd.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifBlank { trimmedCwd }
        scope.launch {
            when (
                val outcome = projectMutations.createProject(
                    deviceId = deviceId,
                    cwd = trimmedCwd,
                    optimisticName = optimisticName,
                    updatedAt = java.time.Instant.now().toString(),
                    lifecycle = lifecycle,
                    performEnsure = {
                        val record = if (debugDemoActive) {
                            null
                        } else {
                            tunnelPool.withDeviceClient(deviceId) {
                                it.ensureProject(cwd = trimmedCwd, name = name?.trim()?.ifEmpty { null })
                            }
                        }
                        val resolvedId = record?.id ?: "demo-proj-${trimmedCwd.hashCode()}"
                        val resolvedName = record?.name ?: optimisticName
                        SidebarProjectInput(
                            id = resolvedId,
                            cwd = record?.cwd ?: trimmedCwd,
                            name = resolvedName,
                            pinned = record?.pinned ?: false,
                            sortKey = record?.sortKey ?: "",
                            archived = false,
                            manual = true,
                            updatedAt = record?.updatedAt?.takeIf { it.isNotBlank() } ?: java.time.Instant.now().toString(),
                        )
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> showToast("已添加项目「${outcome.value.name}」", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        showToast(outcome.error.message ?: "添加项目失败", "danger")
                    }
                }
            }
        }
    }

    fun markAllSessionsRead() {
        val unreadList = visibleMergedSessions.filter { isSessionUnreadVisible(it) }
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

    /**
     * Serializes devices with explicit `"color": null` so WebView `MobileEmbedProviders` clears stale cached colors,
     * plus optional `is_lan` / `lan_*` fields so embedded `web-v3` Device pages hide `Previews` and show jump-host info.
     */
    fun devicesJsonForBridge(): JsonElement {
        val elements = devices.map { rawDev ->
            val dev = if (DeviceSync.isSharedDevice(rawDev)) {
                rawDev.copy(color = resolveDeviceColor(rawDev.id))
            } else {
                rawDev
            }
            val baseObj = AAJsonExplicitNulls.encodeToJsonElement(
                ListDevicesResponseDeviceRecord.serializer(),
                dev,
            ) as? JsonObject
            val meta = lanDeviceMeta(dev.id)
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
        return kotlinx.serialization.json.JsonArray(elements)
    }

    private fun pairedDeviceIdsForBridge(): List<String> =
        devices.filter { isDevicePaired(it.id) }.map { it.id }

    private fun pushDevicesToActiveWebViews() {
        val dest = destination
        if (!webPool.main.isReady) return
        when (dest) {
            is PrimaryDestination.Device -> {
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
                val dev = devices.firstOrNull { it.id == dest.deviceId } ?: return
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
                    val isEnc = tunnelPool.requiresE2ee(dest.deviceId)
                    webPool.main.syncRouteMetadata(
                        BridgeRoute(
                            kind = "chat",
                            deviceId = dest.deviceId,
                            sessionId = dest.sessionId,
                            encrypted = isEnc,
                            paired = if (isEnc) isDevicePaired(dest.deviceId) else null,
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
        liveUpdates.cancelSessionEvent(deviceId, sessionId)
        sessionLastOpenedAtByKey["$deviceId:$sessionId"] = System.currentTimeMillis() / 1000.0
        activateEncryptedDevice(deviceId)
        destination = PrimaryDestination.Conversation(deviceId, sessionId)
        publishPushRuntimeSnapshot()
        syncLiveUpdateFromMerged()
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
        val dev = devices.firstOrNull { it.id == deviceId }
        val shared: Boolean? = dev?.let(DeviceSync::isSharedDevice)
        webPool.main.navigate(
            BridgeRoute(
                kind = "chat",
                deviceId = deviceId,
                sessionId = sessionId,
                encrypted = isEncrypted,
                paired = if (isEncrypted) isDevicePaired(deviceId) else null,
                me = auth.currentUser?.label,
                userId = auth.currentUser?.id,
                isShared = shared,
                sharedOwnerName = if (shared == true) dev.ownerDisplayName else null,
            ),
        )
        if (!debugDemoActive) {
            val targetKey = "$deviceId:$sessionId"
            if (watchedConversationKey == targetKey) {
                reconnectActiveConversation(force = false)
            } else {
                startConversationWatch(deviceId, sessionId, resetState = true)
            }
        }
    }

    fun openDevice(deviceId: String, tab: String? = null, closeDrawer: Boolean = true) {
        activeMenu = null
        if (closeDrawer) drawerOpen = false
        stopConversationWatch(clearState = true)
        val device = devices.firstOrNull { it.id == deviceId }
        val isEncrypted = (device?.modeHint == "encrypted") || tunnelPool.requiresE2ee(deviceId)
        val paired = if (isEncrypted) isDevicePaired(deviceId) else null
        if (paired != false) {
            activateEncryptedDevice(deviceId)
        }
        destination = PrimaryDestination.Device(deviceId, tab)
        if (!debugDemoActive) {
            when (tab?.trim()?.lowercase()) {
                "terminals" -> telemetry.recordFeatureUsed("terminal")
                "files" -> telemetry.recordFeatureUsed("files")
                "previews" -> telemetry.recordFeatureUsed("port_preview")
            }
        }
        publishPushRuntimeSnapshot()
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
        if (!isSignedInCloud) return
        activeMenu = null
        drawerOpen = false
        stopConversationWatch(clearState = true)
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
        stopConversationWatch(clearState = true)
        destination = PrimaryDestination.Orches
        if (!debugDemoActive) telemetry.recordFeatureUsed("orches_cloud")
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
        stopConversationWatch(clearState = true)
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
        if (!debugDemoActive) {
            when (tab.trim().lowercase()) {
                "terminal" -> telemetry.recordFeatureUsed("terminal")
                "files", "file" -> telemetry.recordFeatureUsed("files")
                "diff" -> telemetry.recordFeatureUsed("git_diff")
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
        val encrypted = tunnelPool.requiresE2ee(panel.deviceId)
        return BridgeRoute(
            kind = "panel",
            deviceId = panel.deviceId,
            sessionId = panel.sessionId,
            tab = panel.tab,
            path = panel.path,
            slotId = panel.slotId,
            terminalId = panel.terminalId,
            encrypted = encrypted,
            paired = if (encrypted) isDevicePaired(panel.deviceId) else null,
            userId = auth.currentUser?.id,
        )
    }

    private fun replayCurrentRouteToMain() {
        when (val d = destination) {
            is PrimaryDestination.NewSession -> Unit
            is PrimaryDestination.Conversation -> {
                val isEnc = tunnelPool.requiresE2ee(d.deviceId)
                val dev = devices.firstOrNull { it.id == d.deviceId }
                val shared: Boolean? = dev?.let(DeviceSync::isSharedDevice)
                webPool.main.navigate(
                    BridgeRoute(
                        kind = "chat",
                        deviceId = d.deviceId,
                        sessionId = d.sessionId,
                        encrypted = isEnc,
                        paired = if (isEnc) isDevicePaired(d.deviceId) else null,
                        me = auth.currentUser?.label,
                        userId = auth.currentUser?.id,
                        isShared = shared,
                        sharedOwnerName = if (shared == true) dev.ownerDisplayName else null,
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

    // ── Active Conversation AAP Streaming, 3-Stage Sync Lifecycle (`8c18f8eca`), Todo Slot Watch & Actions ──

    private fun stopConversationWatch(clearState: Boolean) {
        conversationWatchGeneration += 1L
        sessionWatchJob?.cancel()
        sessionWatchJob = null
        todoWatchJob?.cancel()
        todoWatchJob = null
        syncClearJob?.cancel()
        syncClearJob = null
        isConversationStreamLive = false
        isConversationWatchRunning = false
        isConversationInRetryBackoff = false
        if (clearState) {
            watchedConversationKey = null
            lastSnapshotReceivedAtMs = null
            lastForegroundResumeAtMs = null
            clearActiveConversation()
        }
    }

    private fun clearActiveConversation() {
        syncClearJob?.cancel()
        syncClearJob = null
        syncStateMachine.resetToLive()
        activeSession = null
        activeLoadState = null
        activeInteractions = emptyList()
        activeQueued = emptyList()
        activeSlots = emptyList()
        activeSnapshotRaw = null
        activeToolItems = emptyMap()
        liveActivity.reset()
        activeTodoEntries = null
        activeTodoLoading = false
        activeTodoError = null
        activeConversationStale = false
        activeConversationSyncPhase = ConversationSyncPhase.Live
        activeConversationErrorBanner = null
        activeHasMore = false
        selectionUpdateSeq += 1L
    }

    /** Surfaces Reconnecting / Syncing feedback immediately on foreground wake BEFORE the 4s tunnel probe finishes. */
    private fun prepareConversationForForegroundResume(awayDurationMs: Long) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        lastForegroundResumeAtMs = System.currentTimeMillis()
        if (activeSnapshotRaw == null) return
        val deviceOnline = devices.firstOrNull { it.id == conv.deviceId }?.let { it.presence == "online" } ?: true
        if (!deviceOnline) return
        if (!isConversationStreamLive || awayDurationMs >= FOREGROUND_RESYNC_THRESHOLD_MS) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.beginForegroundResume(
                hasExistingSnapshot = true,
                streamAlive = isConversationStreamLive,
            )
            activeConversationSyncPhase = syncStateMachine.phase
        }
    }

    /** Coordinates active conversation recovery once `recoverConnections` finishes probing live tunnels. */
    private fun handleConversationConnectivityRecovery(
        deviceId: String,
        sessionId: String,
        deviceTunnelPruned: Boolean,
        awayDurationMs: Long,
    ) {
        val syncedSinceResume = isConversationStreamLive &&
            lastSnapshotReceivedAtMs != null &&
            lastForegroundResumeAtMs != null &&
            lastSnapshotReceivedAtMs!! >= lastForegroundResumeAtMs!!

        if (deviceTunnelPruned) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.beginForegroundResume(
                hasExistingSnapshot = activeSnapshotRaw != null,
                streamAlive = false,
            )
            activeConversationSyncPhase = syncStateMachine.phase
            startConversationWatch(deviceId, sessionId, resetState = false)
        } else if (
            !isConversationStreamLive ||
            (activeSnapshotRaw != null && awayDurationMs >= FOREGROUND_RESYNC_THRESHOLD_MS && !syncedSinceResume)
        ) {
            if (activeSnapshotRaw != null) {
                syncClearJob?.cancel()
                syncClearJob = null
                syncStateMachine.beginForegroundResume(
                    hasExistingSnapshot = true,
                    streamAlive = isConversationStreamLive,
                )
                activeConversationSyncPhase = syncStateMachine.phase
            }
            startConversationWatch(deviceId, sessionId, resetState = false)
        }
    }

    /**
     * Immediately wakes and restarts the active conversation watch stream when user taps Retry,
     * connectivity recovers, or the target device transitions back online.
     */
    fun reconnectActiveConversation(force: Boolean = true) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        if (force) {
            syncClearJob?.cancel()
            syncClearJob = null
            syncStateMachine.beginManualReconnect(hasExistingSnapshot = activeSnapshotRaw != null)
            activeConversationSyncPhase = syncStateMachine.phase
            startConversationWatch(conv.deviceId, conv.sessionId, resetState = false)
        } else if (!isConversationWatchRunning || isConversationInRetryBackoff || activeConversationStale) {
            startConversationWatch(conv.deviceId, conv.sessionId, resetState = false)
        }
    }

    /**
     * Waits briefly (~50ms) after sync settles so WebView finishes painting the freshly dispatched
     * `aap.snapshot` right as the syncing pill lifts away (mirrors iOS `scheduleSyncPhaseClear`).
     */
    private fun scheduleSyncPhaseClear() {
        syncClearJob?.cancel()
        syncClearJob = scope.launch {
            delay(SYNC_SETTLE_CLEAR_DELAY_MS)
            if (syncStateMachine.phase == ConversationSyncPhase.Live &&
                activeConversationSyncPhase != ConversationSyncPhase.Live
            ) {
                activeConversationSyncPhase = ConversationSyncPhase.Live
            }
            syncClearJob = null
        }
    }

    private fun isRetryableTransportError(err: Throwable): Boolean = when (err) {
        is UnauthenticatedException, is UnavailableException, is DeadlineExceededException -> true
        is MeshCallException -> false
        else -> true
    }

    private fun startConversationWatch(deviceId: String, sessionId: String, resetState: Boolean) {
        conversationWatchGeneration += 1L
        val generation = conversationWatchGeneration
        sessionWatchJob?.cancel()
        syncClearJob?.cancel()
        syncClearJob = null
        watchedConversationKey = "$deviceId:$sessionId"
        if (resetState) {
            todoWatchJob?.cancel()
            todoWatchJob = null
            lastSnapshotReceivedAtMs = null
            lastForegroundResumeAtMs = null
            clearActiveConversation()
        }
        isConversationStreamLive = false
        isConversationWatchRunning = true
        isConversationInRetryBackoff = false

        sessionWatchJob = scope.launch {
            try {
                val knownOffline = devices.firstOrNull { it.id == deviceId }?.let { it.presence != "online" } ?: false
                if (knownOffline) {
                    if (!activeConversationStale) activeConversationStale = true
                    syncClearJob?.cancel()
                    syncClearJob = null
                    syncStateMachine.resetToLive()
                    if (activeConversationSyncPhase != ConversationSyncPhase.Live) {
                        activeConversationSyncPhase = ConversationSyncPhase.Live
                    }
                    if (activeSession == null) {
                        activeLoadState = AapLoadState(
                            state = "failed",
                            error = AapDomainError(code = "device_offline", message = "设备当前离线", retryable = true),
                        )
                    }
                    return@launch
                }

                var backoffMs = 1_000L
                var consecutiveFailures = 0

                while (isActive && conversationWatchGeneration == generation) {
                    var openedTunnelId: String? = null
                    try {
                        val (tunnelId, flow) = tunnelPool.openAapSessionWatchStream(deviceId, sessionId)
                        openedTunnelId = tunnelId
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = true
                        if (activeConversationErrorBanner != null) activeConversationErrorBanner = null
                        // Transition Reconnecting -> Syncing(true) (or enter Syncing(false) on warm resync)
                        // and keep the capsule visible until the fresh snapshot actually arrives & settles.
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.handleStreamOpened(hasExistingSnapshot = activeSnapshotRaw != null)
                        if (activeConversationSyncPhase != syncStateMachine.phase) {
                            activeConversationSyncPhase = syncStateMachine.phase
                        }

                        flow.collect { env ->
                            if (!isActive || conversationWatchGeneration != generation) return@collect
                            backoffMs = 1_000L
                            consecutiveFailures = 0
                            if (activeConversationStale) activeConversationStale = false

                            env.session?.let { incoming ->
                                val prevActive = activeSession
                                activeSession = incoming
                                sessionMetaMutations.recordActiveSessionWatchUpdate(
                                    deviceId = deviceId,
                                    previous = prevActive,
                                    next = incoming,
                                    isSnapshot = env.type == "snapshot",
                                )
                            }
                            env.load?.let { activeLoadState = it }
                            env.queued?.let { activeQueued = it }
                            env.interactions?.let { activeInteractions = it }

                            if (env.type == "snapshot") {
                                env.snapshotMetadata?.let { meta -> activeSlots = meta.slots }
                                val replayIds = buildList {
                                    env.interactions.orEmpty().forEach { add(it.id) }
                                    env.session?.pendingInteractions.orEmpty().forEach { add(it.id) }
                                }
                                if (replayIds.isNotEmpty()) {
                                    watchNotificationTracker.seedFromHistoryReplay(deviceId, sessionId, replayIds)
                                }
                                val rawSnapshot = (env.raw as? JsonObject)?.get("snapshot")
                                if (rawSnapshot != null) {
                                    activeSnapshotRaw = rawSnapshot
                                    activeHasMore = (rawSnapshot as? JsonObject)?.get("has_more")?.bool ?: false
                                    lastSnapshotReceivedAtMs = System.currentTimeMillis()
                                    webPool.main.send(NativeToWebMessage.AapSnapshot(deviceId, sessionId, rawSnapshot))
                                    val (indexed, snapshotActivity) = withContext(Dispatchers.Default) {
                                        InteractionToolContext.indexToolItems(rawSnapshot) to
                                            LiveActivityTracker().also { it.ingestSnapshot(rawSnapshot) }
                                    }
                                    if (isActive && conversationWatchGeneration == generation) {
                                        activeToolItems = indexed
                                        liveActivity.replaceWith(snapshotActivity)
                                    }
                                }
                                val loadState = env.snapshotMetadata?.load?.state ?: env.load?.state
                                if (syncStateMachine.handleSnapshotReceived(loadState = loadState)) {
                                    scheduleSyncPhaseClear()
                                } else if (activeConversationSyncPhase != syncStateMachine.phase) {
                                    activeConversationSyncPhase = syncStateMachine.phase
                                }
                            } else {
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
                                            // The pending request's command lives on its tool item.
                                            if (activeInteractions.any { it.blocking && it.itemId == id }) {
                                                syncLiveUpdateFromActive(deviceId, sessionId)
                                            }
                                        }
                                    }
                                }
                                if (liveActivity.ingestEvent(env.raw)) {
                                    syncLiveUpdateFromActive(deviceId, sessionId)
                                }
                                webPool.main.send(NativeToWebMessage.AapEvent(deviceId, sessionId, env.raw))
                                env.load?.let { load ->
                                    if (syncStateMachine.handleLoadStateEvent(load.state)) {
                                        scheduleSyncPhaseClear()
                                    }
                                }
                            }
                            if (env.type == "snapshot" ||
                                env.session != null ||
                                env.interactions != null ||
                                env.slotSummary != null ||
                                env.deletedSlotId != null
                            ) {
                                syncLiveUpdateFromActive(deviceId, sessionId)
                            }
                        }
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = false
                        // Clean EOF (e.g. tunnel recycled / router restarted): invalidate & immediately reconnect.
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.handleTransportDropped(deviceOnline = true)
                        activeConversationSyncPhase = syncStateMachine.phase
                        tunnelPool.invalidate(deviceId, ifMatching = openedTunnelId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: PairingException) {
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = false
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.resetToLive()
                        activeConversationSyncPhase = ConversationSyncPhase.Live
                        when (err.code) {
                            PairingErrorCode.E2E_NOT_PAIRED -> {
                                sasPairingSheet = SasPairingUiState.Ready(deviceId, resolveDeviceName(deviceId))
                            }
                            PairingErrorCode.TUNNEL_REVOKED -> {
                                // `onClientRevokedFromTunnel` already purged local pin/cache, toasted, and opened re-pairing.
                            }
                            PairingErrorCode.E2E_REQUIRED_LOCALLY -> {
                                activeConversationErrorBanner = NORMAL_DOWNGRADE_BLOCKED_MSG
                            }
                            else -> {
                                activeConversationErrorBanner = err.message
                            }
                        }
                        return@launch
                    } catch (err: Throwable) {
                        if (!isActive || conversationWatchGeneration != generation) break
                        isConversationStreamLive = false
                        consecutiveFailures += 1
                        if (isRetryableTransportError(err)) {
                            openedTunnelId?.let { tunnelPool.invalidate(deviceId, ifMatching = it) }
                            if (!isActive || conversationWatchGeneration != generation) break
                        }
                        val deviceOnline = devices.firstOrNull { it.id == deviceId }?.let { it.presence == "online" } ?: true
                        syncClearJob?.cancel()
                        syncClearJob = null
                        syncStateMachine.handleTransportDropped(deviceOnline = deviceOnline)
                        if (activeSnapshotRaw != null) {
                            if (activeConversationStale != !deviceOnline) activeConversationStale = !deviceOnline
                            if (activeConversationSyncPhase != syncStateMachine.phase) {
                                activeConversationSyncPhase = syncStateMachine.phase
                            }
                            if (activeConversationErrorBanner != null) activeConversationErrorBanner = null
                        } else {
                            if (activeConversationSyncPhase != syncStateMachine.phase) {
                                activeConversationSyncPhase = syncStateMachine.phase
                            }
                            if (!deviceOnline || consecutiveFailures >= 2) {
                                activeConversationErrorBanner = err.message ?: "连接对话失败"
                                if (activeSession == null) {
                                    activeLoadState = AapLoadState(
                                        state = "failed",
                                        error = AapDomainError(
                                            code = "watch_failed",
                                            message = err.message ?: "连接对话失败",
                                            retryable = true,
                                        ),
                                    )
                                }
                            }
                        }
                    }

                    if (!isActive || conversationWatchGeneration != generation) break
                    isConversationInRetryBackoff = true
                    delay(backoffMs + Random.nextLong(0L, 350L))
                    if (conversationWatchGeneration == generation) {
                        isConversationInRetryBackoff = false
                    }
                    backoffMs = (backoffMs * 2L).coerceAtMost(15_000L)
                }
            } finally {
                if (conversationWatchGeneration == generation) {
                    isConversationStreamLive = false
                    isConversationWatchRunning = false
                    isConversationInRetryBackoff = false
                }
            }
        }
    }

    /** Debug-only helper mirroring iOS `AA_DEBUG_PREVIEW_SYNC_PHASE` (`reconnecting | syncing_reconnect | syncing_refresh | cycle`). */
    fun applyDebugSyncPhasePreview(mode: String?) {
        debugSyncPreviewJob?.cancel()
        debugSyncPreviewJob = null
        if (!BuildConfig.DEBUG || mode.isNullOrBlank()) {
            debugSyncPhaseOverride = null
            return
        }
        debugSyncPreviewJob = scope.launch {
            when (mode) {
                "reconnecting" -> {
                    delay(600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                }
                "syncing_reconnect" -> {
                    delay(600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                }
                "syncing_refresh" -> {
                    delay(600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = false)
                }
                "cycle" -> {
                    delay(800L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Reconnecting
                    delay(1_600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Syncing(afterReconnect = true)
                    delay(1_600L)
                    debugSyncPhaseOverride = ConversationSyncPhase.Live
                    delay(200L)
                    debugSyncPhaseOverride = null
                }
                else -> debugSyncPhaseOverride = null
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
        restoreOnFailure: PendingRestoredDraft? = null,
    ) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        val trimmed = text.trim()
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        if (debugDemoActive) {
            webPool.main.extendSendFollowToBottomIfActive()
            showToast("演示模式下已模拟发送", "success")
            return
        }
        manualInterrupts.clear(conv.deviceId, conv.sessionId)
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
                            if (isLanDevice(conv.deviceId) && att.bytes.size > AttachmentTransferService.DEFAULT_INLINE_MAX_BYTES) {
                                throw IllegalStateException("局域网连接暂支持不超过 10 MB 的单个附件，较大的文件请直接放到电脑工作目录中。")
                            }
                            val saved = attachmentTransfer.upload(
                                input = AttachmentUploadInput(
                                    filename = att.filename,
                                    mimeType = att.mimeType ?: "application/octet-stream",
                                    data = att.bytes,
                                ),
                                deviceId = conv.deviceId,
                                sessionId = conv.sessionId,
                                cwd = activeSession?.cwd,
                                sourceDeviceName = resolveDeviceName(conv.deviceId),
                            )
                            parts += saved.toAapContentPart()
                        }
                    }
                    isUploadingAttachment = false
                }
                tunnelPool.sendAapMessage(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    parts = parts,
                    delivery = delivery,
                )
                webPool.main.extendSendFollowToBottomIfActive()
            } catch (err: Throwable) {
                webPool.main.cancelSendFollowToBottom()
                if (restoreOnFailure != null) {
                    pendingRestoredDraft = restoreOnFailure
                }
                showToast(err.message ?: "发送失败", "danger")
            } finally {
                isUploadingAttachment = false
                isSendingMessage = false
            }
        }
    }

    fun executeSlashCommand(command: AapCommand, args: String? = null) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        manualInterrupts.clear(conv.deviceId, conv.sessionId)
        scope.launch {
            try {
                tunnelPool.runAapSessionCommand(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    commandId = command.id,
                    args = args,
                )
            } catch (err: Throwable) {
                showToast(err.message ?: "执行命令失败", "danger")
            }
        }
    }

    fun compactActiveContext() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        val compactAction = activeSession?.actions?.firstOrNull { it.id == "compact" } ?: return
        manualInterrupts.clear(conv.deviceId, conv.sessionId)
        scope.launch {
            try {
                tunnelPool.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = compactAction.id,
                )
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
                val forked = tunnelPool.forkAapSession(deviceId = conv.deviceId, sessionId = conv.sessionId)
                val summary = SessionMerge.fromAapSession(conv.deviceId, forked)
                mergeState = SessionMerge.prependSession(mergeState, summary)
                scheduleSlicePersist(conv.deviceId)
                showToast("已创建分叉对话", "success")
                openConversation(conv.deviceId, forked.id)
            } catch (err: Throwable) {
                showToast(err.message ?: "分叉对话失败", "danger")
            }
        }
    }

    fun continueActiveSessionWithProvider(providerId: String, providerName: String) {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        if (isContinuingWithProvider) return
        isContinuingWithProvider = true
        scope.launch {
            try {
                val res = tunnelPool.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = "continue_with_provider",
                    input = providerId,
                )
                val createdObj = (res as? kotlinx.serialization.json.JsonObject)?.get("created_session")
                    as? kotlinx.serialization.json.JsonObject
                val createdSession = createdObj?.let {
                    runCatching {
                        dev.agentsanywhere.v3.core.AAJson.decodeFromJsonElement(AapSession.serializer(), it)
                    }.getOrNull()
                }
                val newSessionId = createdSession?.id?.takeIf { it.isNotBlank() }
                    ?: (createdObj?.get("id") as? kotlinx.serialization.json.JsonPrimitive)?.content
                if (!newSessionId.isNullOrBlank()) {
                    if (createdSession != null) {
                        val summary = SessionMerge.fromAapSession(conv.deviceId, createdSession)
                        mergeState = SessionMerge.prependSession(mergeState, summary)
                        scheduleSlicePersist(conv.deviceId)
                    }
                    showToast("已使用 $providerName 创建续聊", "success")
                    openConversation(conv.deviceId, newSessionId)
                }
            } catch (err: Throwable) {
                showToast(err.message ?: "创建续聊失败", "danger")
            } finally {
                isContinuingWithProvider = false
            }
        }
    }

    fun reloadActiveSession() {
        val conv = destination as? PrimaryDestination.Conversation ?: return
        scope.launch {
            try {
                tunnelPool.runAapSessionAction(
                    deviceId = conv.deviceId,
                    sessionId = conv.sessionId,
                    actionId = "reload",
                )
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
        syncLiveUpdateFromMerged()
    }

    fun exportLoadedMessagesJson() {
        val artifact = SessionExportBuilder.buildPrettyJson(activeSnapshotRaw, activeSession)
        if (artifact == null) {
            showToast("当前暂无可导出的消息", "warning")
            return
        }
        shareExportArtifact(artifact, mimeType = "application/json")
    }

    suspend fun exportSessionContext(
        deviceId: String,
        sessionId: String,
        maxTurns: Int?,
        filters: ExportContextFilters,
    ): ExportSessionContextCallResult {
        if (!debugDemoActive) telemetry.recordFeatureUsed("export_context")
        return tunnelPool.exportSessionContext(
            deviceId = deviceId,
            sessionId = sessionId,
            maxTurns = maxTurns,
            filters = filters,
        )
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
        // Record immediately before RPC returns so rapid `running -> idle|error` upserts stay silent.
        manualInterrupts.markInterrupted(conv.deviceId, conv.sessionId)
        scope.launch {
            try {
                tunnelPool.interruptAapSession(conv.deviceId, conv.sessionId)
            } catch (err: Throwable) {
                showToast(err.message ?: "停止失败", "danger")
            }
        }
    }

    /** Returns the delivery job (`null` when nothing is sent) so callers outside the UI can wait for it. */
    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null): Job? {
        if (debugDemoActive) {
            activeInteractions = activeInteractions.filterNot { it.id == interactionId }
            showToast("已响应审批操作", "success")
            return null
        }
        val conv = destination as? PrimaryDestination.Conversation ?: return null
        return scope.launch {
            try {
                tunnelPool.interactAapSession(
                    deviceId = conv.deviceId,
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
        val currentSession = activeSession
        if (currentSession != null && currentSession.id != conv.sessionId) return
        if (debugDemoActive) {
            activeSession = currentSession?.copy(
                selections = ComposerSelectionDiff.withSelectionUpdates(
                    currentSession.selections,
                    mapOf(selectionId to update),
                ),
            )
            return
        }
        val previousSelections = currentSession?.selections
        val targetDeviceId = conv.deviceId
        val targetSessionId = conv.sessionId
        selectionUpdateSeq += 1L
        val seq = selectionUpdateSeq
        if (currentSession != null) {
            activeSession = currentSession.copy(
                selections = ComposerSelectionDiff.withSelectionUpdates(
                    currentSession.selections,
                    mapOf(selectionId to update),
                ),
            )
        }
        scope.launch {
            try {
                val updated = tunnelPool.withAapSessions(targetDeviceId) {
                    it.setSelections(targetSessionId, mapOf(selectionId to update))
                }
                val liveConv = destination as? PrimaryDestination.Conversation
                if (liveConv?.deviceId == targetDeviceId &&
                    liveConv.sessionId == targetSessionId &&
                    activeSession?.id == targetSessionId &&
                    selectionUpdateSeq == seq
                ) {
                    activeSession = activeSession?.copy(selections = updated)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                val liveConv = destination as? PrimaryDestination.Conversation
                if (previousSelections != null &&
                    liveConv?.deviceId == targetDeviceId &&
                    liveConv.sessionId == targetSessionId &&
                    activeSession?.id == targetSessionId &&
                    selectionUpdateSeq == seq
                ) {
                    activeSession = activeSession?.copy(selections = previousSelections)
                }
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
                tunnelPool.promoteQueuedAapMessage(conv.deviceId, conv.sessionId, queueId, mode)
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
            it.subscriptionUsage(
                agentId = agentId,
                refresh = if (refresh) true else null,
                options = CallOptions.DEFAULT.withTimeoutMs(SubscriptionUsageStore.USAGE_RPC_TIMEOUT_MS),
            )
        }

    private fun createSubscriptionUsageStore(store: dev.agentsanywhere.v3.core.cache.CacheStore): SubscriptionUsageStore =
        SubscriptionUsageStore(
            scope = detachedUsageScope,
            cacheStore = store,
            fetcher = { deviceId, agentId, refresh ->
                val res = fetchSubscriptionUsage(deviceId, agentId, refresh)
                scope.launch { recordAgentUsageSupport(deviceId, agentId, res.supported) }
                res
            },
        )

    private fun observeSubscriptionUsageStore() {
        subscriptionUsageObserverJob?.cancel()
        val store = subscriptionUsageStore
        subscriptionUsageObserverJob = scope.launch {
            store.version.collect {
                subscriptionUsageRevision++
            }
        }
    }

    fun subscriptionUsageEntry(deviceId: String?, agentId: String?): SubscriptionUsageEntry {
        @Suppress("UNUSED_VARIABLE")
        val rev = subscriptionUsageRevision
        return subscriptionUsageStore.get(deviceId, agentId)
    }

    fun loadSubscriptionUsage(deviceId: String, agentId: String, force: Boolean = false) {
        if (debugDemoActive) return
        subscriptionUsageStore.load(deviceId, agentId, force = force)
    }

    suspend fun loadAgentsForDevice(deviceId: String): List<AapAgentDescriptor> =
        tunnelPool.withAapAgents(deviceId) { it.getAgents() }

    suspend fun inspectContextForDevice(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        draftSelections: Map<String, AapSelectionUpdate>? = null,
    ): AapInspectContextResponse? = try {
        tunnelPool.withAapAgents(deviceId) {
            it.inspectContext(agent = agentId, cwd = cwd, draftSelections = draftSelections)
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Throwable) {
        null
    }

    suspend fun listDeviceDirectory(deviceId: String, dirPath: String): FsListResponse =
        tunnelPool.withDeviceClient(deviceId) { it.fsList(dirPath = dirPath) }

    suspend fun createDeviceDirectory(
        deviceId: String,
        dirPath: String,
        recursive: Boolean = false,
    ): FsMkdirResponse =
        tunnelPool.withDeviceClient(deviceId, preDispatchOnly = true) { it.fsMkdir(dirPath = dirPath, recursive = recursive) }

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
                        if (isLanDevice(deviceId) && att.bytes.size > AttachmentTransferService.DEFAULT_INLINE_MAX_BYTES) {
                            throw IllegalStateException("内网连接暂支持不超过 10 MB 的单个附件，较大的文件请直接放到电脑工作目录中。")
                        }
                        val uploaded = attachmentTransfer.upload(
                            AttachmentUploadInput(att.filename, att.mimeType, att.bytes),
                            deviceId = deviceId,
                            cwd = cwd,
                            sourceDeviceName = resolveDeviceName(deviceId),
                        )
                        parts.add(uploaded.toAapContentPart())
                    }
                }
            } finally {
                isUploadingAttachment = false
            }
        }
        // Non-idempotent `sessions.create`: strictly `preDispatchOnly = true` with pinned IDs (`a46cf8752`)!
        val created = tunnelPool.createAapSession(
            deviceId = deviceId,
            agent = agentId,
            cwd = cwd?.trim()?.takeIf { c -> c.isNotEmpty() },
            selections = selections.takeIf { s -> s.isNotEmpty() },
            initialParts = parts.takeIf { p -> p.isNotEmpty() },
        )
        val summary = SessionMerge.fromAapSession(deviceId, created.session)
        val previewTitle = SessionTitles.titleFromMessage(initialPrompt)
        mergeState = SessionMerge.prependSession(mergeState, summary, previewTitle = previewTitle)
        scheduleSlicePersist(deviceId)
        newConversationOpen = false
        openConversation(deviceId, created.session.id)
    }

    // ── Multi-Task Live Updates Sync ──

    private fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
        val session = activeSession
        val key = "$deviceId:$sessionId"
        if (session == null || isSessionSilencedBySharedPref(deviceId, session.lastActorRole, session.lastActorUserId)) {
            liveSessionProgressByKey.remove(key)
            syncLiveUpdateFromMerged()
            return
        }
        val suppressedError = session.status == "error" && (
            manualInterrupts.isRecentlyInterrupted(deviceId, sessionId) ||
                !session.lastInterruptedAt.isNullOrBlank()
            )
        val phase = LiveUpdatePlanner.resolvePhase(
            status = session.status,
            pendingInteractions = session.pendingInteractions,
            activeInteractions = activeInteractions,
            suppressedError = suppressedError,
        )
        if (phase.isTerminal) {
            liveSessionProgressByKey.remove(key)
        } else {
            val progress = checklistProgress
            val existing = liveSessionProgressByKey[key]
            liveSessionProgressByKey[key] = LiveUpdateProgressSnapshot(
                todoDone = progress?.done ?: existing?.todoDone ?: 0,
                todoTotal = progress?.total ?: existing?.todoTotal ?: 0,
                detail = progress?.activeText?.trim()?.takeIf { it.isNotEmpty() }
                    ?: activeInteractions.firstOrNull { it.blocking }?.title?.trim()?.takeIf { it.isNotEmpty() }
                    ?: activeInteractions.firstOrNull { !it.blocking && it.role.equals("question", ignoreCase = true) }?.title?.trim()?.takeIf { it.isNotEmpty() }
                    ?: existing?.detail,
                agentName = session.agent.title?.trim()?.takeIf { it.isNotEmpty() } ?: existing?.agentName,
            )
        }
        // Always merge into full multi-session live state so pinned & other active tasks are preserved.
        syncLiveUpdateFromMerged()
    }

    private fun syncLiveUpdateFromMerged() {
        if (!liveUpdatesEnabled) {
            liveUpdates.dismiss(
                keepForegroundNotification = LiveKeepAliveService.isActive && (mainHasActiveTerminals || sheetHasActiveTerminals),
                hasActiveTerminal = mainHasActiveTerminals || sheetHasActiveTerminals,
            )
            evaluateBackgroundKeepAlive()
            return
        }

        val activeConv = destination as? PrimaryDestination.Conversation
        val liveActive = activeSession
        val entriesByKey = LinkedHashMap<String, LiveUpdateSessionEntry>()
        val activeKeys = HashSet<String>()

        for (s in visibleMergedSessions) {
            if (isSessionSilencedBySharedPref(s.deviceId, s.lastActorRole, s.lastActorUserId)) continue
            val viewingSession = if (activeConv?.deviceId == s.deviceId && activeConv.sessionId == s.id) liveActive else null
            val rawKey = "${s.deviceId}:${s.id}"
            val effectiveStatus = viewingSession?.status ?: s.state
            val effectiveInterruptedAt = viewingSession?.lastInterruptedAt ?: s.lastInterruptedAt
            val suppressedError = effectiveStatus == "error" && (
                manualInterrupts.isRecentlyInterrupted(s.deviceId, s.id) ||
                    !effectiveInterruptedAt.isNullOrBlank()
                )
            val phase = LiveUpdatePlanner.resolvePhase(
                status = effectiveStatus,
                pendingInteractions = if (viewingSession != null && viewingSession.pendingInteractions.isNotEmpty()) {
                    viewingSession.pendingInteractions
                } else {
                    s.pendingInteractions
                },
                activeInteractions = if (viewingSession != null) activeInteractions else emptyList(),
                suppressedError = suppressedError,
            )
            if (phase.isTerminal) continue

            activeKeys.add(rawKey)
            val cached = liveSessionProgressByKey[rawKey]
            val dev = devices.firstOrNull { it.id == s.deviceId }
            val encrypted = requiresCloudE2eeRedaction(s.deviceId)
            val updatedAtEpoch = runCatching { java.time.Instant.parse(s.updatedAt).epochSecond.toDouble() }.getOrDefault(0.0)
            val rawTitle = if (viewingSession != null) {
                SessionTitles.conversationTitle(viewingSession.title, s.title).orEmpty()
            } else {
                s.title
            }
            val interactionDetail = when (phase) {
                LiveUpdatePhase.WAITING_APPROVAL -> s.pendingInteractions.firstOrNull { it.blocking }?.title?.takeIf { it.isNotBlank() }
                LiveUpdatePhase.WAITING_QUESTION -> s.pendingInteractions.firstOrNull { !it.blocking && it.role.equals("question", ignoreCase = true) }?.title?.takeIf { it.isNotBlank() }
                else -> null
            }
            val viewingAgent = viewingSession?.let { cached?.agentName ?: resolveAgentDisplayName(it.agent.id, it.agent.title) }
            entriesByKey[rawKey] = LiveUpdateSessionEntry(
                activity = if (viewingSession != null) liveActivity.activity() else null,
                prompt = viewingAgent?.let { LiveUpdatePrompt.pending(activeInteractions, activeToolItems, it) },
                deviceId = s.deviceId,
                deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: resolveDeviceName(s.deviceId),
                deviceColor = resolveDeviceColor(s.deviceId),
                sessionId = s.id,
                agentId = viewingSession?.agent?.id ?: s.agent,
                agentName = cached?.agentName ?: resolveAgentDisplayName(viewingSession?.agent?.id ?: s.agent, viewingSession?.agent?.title),
                title = rawTitle,
                detail = interactionDetail ?: cached?.detail,
                phase = phase,
                todoDone = cached?.todoDone ?: 0,
                todoTotal = cached?.todoTotal ?: 0,
                startedAtEpoch = updatedAtEpoch,
                updatedAtEpoch = updatedAtEpoch,
                lastOpenedAtEpoch = sessionLastOpenedAtByKey[rawKey],
                encrypted = encrypted,
            )
        }

        // Include actively watched session even if its slice has not yet arrived in `visibleMergedSessions`.
        if (activeConv != null && liveActive != null) {
            val rawKey = "${activeConv.deviceId}:${activeConv.sessionId}"
            if (rawKey !in entriesByKey && !isSessionSilencedBySharedPref(activeConv.deviceId, liveActive.lastActorRole, liveActive.lastActorUserId)) {
                val suppressedError = liveActive.status == "error" && (
                    manualInterrupts.isRecentlyInterrupted(activeConv.deviceId, activeConv.sessionId) ||
                        !liveActive.lastInterruptedAt.isNullOrBlank()
                    )
                val phase = LiveUpdatePlanner.resolvePhase(
                    status = liveActive.status,
                    pendingInteractions = liveActive.pendingInteractions,
                    activeInteractions = activeInteractions,
                    suppressedError = suppressedError,
                )
                if (!phase.isTerminal) {
                    activeKeys.add(rawKey)
                    val cached = liveSessionProgressByKey[rawKey]
                    val dev = devices.firstOrNull { it.id == activeConv.deviceId }
                    val mergedTitle = mergedSessions.firstOrNull { it.deviceId == activeConv.deviceId && it.id == activeConv.sessionId }?.title
                    val nowEpoch = System.currentTimeMillis() / 1000.0
                    entriesByKey[rawKey] = LiveUpdateSessionEntry(
                        activity = liveActivity.activity(),
                        prompt = LiveUpdatePrompt.pending(activeInteractions, activeToolItems, cached?.agentName ?: resolveAgentDisplayName(liveActive.agent.id, liveActive.agent.title)),
                        deviceId = activeConv.deviceId,
                        deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: resolveDeviceName(activeConv.deviceId),
                        deviceColor = resolveDeviceColor(activeConv.deviceId),
                        sessionId = activeConv.sessionId,
                        agentId = liveActive.agent.id,
                        agentName = cached?.agentName ?: resolveAgentDisplayName(liveActive.agent.id, liveActive.agent.title),
                        title = SessionTitles.conversationTitle(liveActive.title, mergedTitle).orEmpty(),
                        detail = cached?.detail,
                        phase = phase,
                        todoDone = cached?.todoDone ?: 0,
                        todoTotal = cached?.todoTotal ?: 0,
                        startedAtEpoch = nowEpoch,
                        updatedAtEpoch = nowEpoch,
                        lastOpenedAtEpoch = sessionLastOpenedAtByKey[rawKey] ?: nowEpoch,
                        encrypted = requiresCloudE2eeRedaction(activeConv.deviceId),
                    )
                }
            }
        }

        // Prune cached progress for sessions that are no longer active.
        liveSessionProgressByKey.keys.removeIf { it !in activeKeys }

        val effectivePinnedKey = pinnedLiveUpdateKey?.let { pin ->
            val sep = pin.indexOf(':')
            if (sep > 0) {
                val pinDev = pin.substring(0, sep)
                val pinSess = pin.substring(sep + 1)
                LiveUpdatePlanner.sessionKey(pinDev, pinSess, encrypted = requiresCloudE2eeRedaction(pinDev))
            } else {
                pin
            }
        }

        val multiState = LiveUpdatePlanner.orderSessions(
            sessions = entriesByKey.values.toList(),
            pinnedKeyOverride = effectivePinnedKey,
        )
        liveUpdates.updateMulti(
            state = multiState,
            keepForegroundNotification = LiveKeepAliveService.isActive,
            hasActiveTerminal = mainHasActiveTerminals || sheetHasActiveTerminals,
        )
        evaluateBackgroundKeepAlive()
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
                    delay(1_000L)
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
                    if (poll.status == "approved" && sasPairingSheet is SasPairingUiState.ConfirmCode) {
                        // Host has already confirmed; stop polling and wait for local human confirmation.
                        return@launch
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
        sasPollJob = scope.launch {
            try {
                // Wait for the host device to reach `"approved"` BEFORE attempting Noise_IK verification
                // (mirrors Web `pair-device-dialog.tsx` & iOS `SASPairingView.swift`), so clicking Confirm
                // on Android before clicking Confirm on the computer never fails prematurely.
                sasCoordinator.awaitHostApproval(
                    deviceId = current.deviceId,
                    pairingId = current.challenge.pairingId,
                    initialStatus = current.remoteStatus,
                    pollIntervalMs = 1_000L,
                    maxAttempts = 120,
                    onStatus = { status ->
                        val active = sasPairingSheet
                        if (active is SasPairingUiState.ConfirmCode && active.deviceId == current.deviceId) {
                            sasPairingSheet = active.copy(remoteStatus = status)
                        }
                    },
                )
                sasCoordinator.confirmAndVerify(
                    deviceId = current.deviceId,
                    devicePub = current.challenge.devicePub,
                    deviceNameHint = resolveDeviceName(current.deviceId),
                ) {
                    try {
                        tunnelPool.verifyPairedConnection(current.deviceId)
                    } catch (firstErr: PairingException) {
                        if (firstErr.code != PairingErrorCode.E2E_HANDSHAKE_FAILED) throw firstErr
                        // Brief propagation grace retry right after host writes paired_clients.
                        delay(400L)
                        tunnelPool.verifyPairedConnection(current.deviceId)
                    }
                }
                activatedEncryptedDevices.add(current.deviceId)
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - current.deviceId
                trustStoreRevision += 1
                sasPairingSheet = SasPairingUiState.Paired(current.deviceId, resolveDeviceName(current.deviceId))
                syncDeviceWatchers(forceRebuild = true)
                refreshDeviceProjects(current.deviceId)
                pushDevicesToActiveWebViews()
                if ((destination as? PrimaryDestination.Device)?.deviceId == current.deviceId) {
                    replayCurrentRouteToMain()
                }
            } catch (e: CancellationException) {
                throw e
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
        when (val current = sasPairingSheet) {
            is SasPairingUiState.WaitingAllow -> if (current.pairingId.isNotEmpty()) sasCoordinator.cancel(current.pairingId)
            is SasPairingUiState.ConfirmCode -> if (current.challenge.pairingId.isNotEmpty()) sasCoordinator.cancel(current.challenge.pairingId)
            else -> Unit
        }
        sasPairingSheet = null
    }

    private fun wireTunnelPoolRevocation() {
        tunnelRevokedUnsub?.invoke()
        tunnelRevokedUnsub = tunnelPool.addClientRevokedListener { revokedDeviceId ->
            scope.launch { onClientRevokedFromTunnel(revokedDeviceId) }
        }
    }

    /**
     * Scenario 1 Path 1 — Remote revocation (`client_revoked`, `client_not_paired`, or server
     * `e2e_handshake_failed` with unchanged `device_pub`).
     * Strictly guarded against `mode_hint == "normal"` (Scenario 2 downgrade protection).
     */
    internal suspend fun onClientRevokedFromTunnel(deviceId: String) {
        if (!revokingDeviceIds.add(deviceId)) return
        try {
            if (isLanDirectDevice(deviceId)) {
                handleDirectLanFailed(
                    peerDeviceId = deviceId,
                    err = PairingException(PairingErrorCode.TUNNEL_REVOKED, "这台电脑已移除本机的内网配对权限，请重新配对。"),
                    revoked = true,
                )
                return
            }
            if (isLanRelayedDevice(deviceId)) return
            if (!isDevicePaired(deviceId)) return
            val dev = devices.firstOrNull { it.id == deviceId }
            if (dev != null && dev.modeHint == "normal") return
            val deviceName = resolveDeviceName(deviceId)
            removeLocalDeviceTrust(deviceId)
            val notice = "「$deviceName」已移除本端访问权限，请重新配对后再连接。"
            showToast(notice, "warning")
            if (dev == null || dev.presence == "online") {
                val currentPairing = sasPairingSheet
                val alreadyShowingForDevice = when (currentPairing) {
                    is SasPairingUiState.Ready -> currentPairing.deviceId == deviceId
                    is SasPairingUiState.WaitingAllow -> currentPairing.deviceId == deviceId
                    is SasPairingUiState.ConfirmCode -> currentPairing.deviceId == deviceId
                    else -> false
                }
                if (!alreadyShowingForDevice) {
                    sasPairingSheet = SasPairingUiState.Ready(
                        deviceId = deviceId,
                        deviceName = deviceName,
                        notice = notice,
                    )
                }
            }
        } finally {
            revokingDeviceIds.remove(deviceId)
        }
    }

    /**
     * Unified local trust cleanup mirroring Web v3 `removeLocalDeviceTrust(deviceId)`:
     * closes the device tunnel & background watchers, clears E2EE pin, purges local session/device/project
     * caches, resets UI error state, and refreshes active WebViews.
     */
    suspend fun removeLocalDeviceTrust(deviceId: String) {
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceWatchers.remove(deviceId)?.cancel()
        deviceWatchUnsupported.remove(deviceId)
        slicePersistJobs.remove(deviceId)?.cancel()
        tunnelPool.invalidate(deviceId)
        val targetTrust = trustStore
        withContext(Dispatchers.IO) { targetTrust.remove(deviceId) }
        trustStoreRevision += 1
        activatedEncryptedDevices.remove(deviceId)
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
        deviceInfoById = deviceInfoById - deviceId
        deviceUsageSupportedAgents = deviceUsageSupportedAgents - deviceId
        deviceAgentMetadataLoaded = deviceAgentMetadataLoaded - deviceId
        projectsStore.removeDevice(currentProjectAccountScope(), deviceId)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.onDeviceRemoved(deviceId)
        sortModeByDevice = sortModeByDevice - deviceId
        subscriptionUsageStore.invalidateDevice(deviceId)
        mergeState = SessionMerge.removeDevice(mergeState, deviceId)
        removeSessionSliceAsync(deviceId)
        val conv = destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            stopConversationWatch(clearState = true)
            activeConversationErrorBanner = null
        }
        pushDevicesToActiveWebViews()
        refreshLiveUpdatesForDeviceChange()
        if ((destination as? PrimaryDestination.Device)?.deviceId == deviceId) {
            replayCurrentRouteToMain()
        }
    }

    /** Opens the native two-step confirmation dialog before unpairing [deviceId]. */
    fun requestUnpairDeviceConfirm(deviceId: String) {
        if (!isDevicePaired(deviceId)) return
        unpairConfirmDeviceId = deviceId
    }

    fun dismissUnpairDeviceConfirm() {
        if (!unpairingDevice) {
            unpairConfirmDeviceId = null
        }
    }

    /**
     * Confirms local unpair for [deviceId] after secondary user confirmation.
     * Optionally attempts best-effort remote `aa.v3.Device/revoke_paired_client` when [revokeRemote] is true.
     */
    fun confirmUnpairDevice(deviceId: String, revokeRemote: Boolean = false) {
        if (unpairingDevice) return
        unpairingDevice = true
        scope.launch {
            try {
                val deviceName = resolveDeviceName(deviceId)
                if (revokeRemote) {
                    val dev = devices.firstOrNull { it.id == deviceId }
                    if (dev != null && isDeviceAccessible(dev)) {
                        runCatching {
                            val myPub = identityStore.publicKey()
                            tunnelPool.withDeviceClient(deviceId) { it.revokePairedClient(clientPubKey = myPub) }
                        }
                    }
                }
                removeLocalDeviceTrust(deviceId)
                unpairConfirmDeviceId = null
                showToast("已取消与「$deviceName」的配对")
            } finally {
                unpairingDevice = false
            }
        }
    }

    fun removeDeviceTrust(deviceId: String) {
        scope.launch {
            val deviceName = resolveDeviceName(deviceId)
            removeLocalDeviceTrust(deviceId)
            showToast("已移除「$deviceName」的加密配对记录")
        }
    }

    // ── Device Sharing REST Actions (`server-v3` PR #1063) ──

    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse =
        auth.listDeviceShares(deviceId)

    suspend fun createDeviceShareInvite(
        deviceId: String,
        inviteeEmail: String? = null,
        expiresInHours: Int? = 168,
        maxUses: Int? = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
    ): CreateShareInviteResponse {
        if (!debugDemoActive) telemetry.recordFeatureUsed("device_share")
        return auth.createDeviceShareInvite(
            deviceId = deviceId,
            req = CreateShareInviteRequest(
                inviteeEmail = inviteeEmail?.trim()?.takeIf { it.isNotEmpty() },
                expiresInHours = expiresInHours,
                maxUses = maxUses,
            ),
        )
    }

    suspend fun disableAllDeviceSharing(
        deviceId: String,
        shares: List<dev.agentsanywhere.v3.core.auth.DeviceShareMemberView>,
        invites: List<dev.agentsanywhere.v3.core.auth.DeviceShareInviteView>,
    ): DeviceSync.DisableAllDeviceSharingResult = DeviceSync.disableAllDeviceSharing(
        shares = shares,
        invites = invites,
        revokeShare = { shareId -> auth.revokeDeviceShare(deviceId, shareId) },
        revokeInvite = { inviteId -> auth.revokeDeviceShareInvite(deviceId, inviteId).ok },
    )

    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean =
        auth.revokeDeviceShareInvite(deviceId, inviteId).ok

    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse =
        auth.revokeDeviceShare(deviceId, shareId)

    suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse =
        auth.previewShareInvite(token)

    suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse {
        val resp = auth.acceptShareInvite(token)
        applyDeviceUpsert(resp.device)
        return resp
    }

    suspend fun leaveSharedDevice(deviceId: String) {
        val name = resolveDeviceName(deviceId)
        auth.leaveSharedDevice(deviceId)
        removeLocalDeviceTrust(deviceId)
        applyDeviceRemoved(deviceId)
        deviceSettingsRequest = null
        showToast("已退出「$name」的共享。", "success")
    }

    suspend fun deleteDevice(deviceId: String) {
        if (isLanDirectDevice(deviceId)) {
            removeLanPeer(deviceId)
            return
        }
        val name = resolveDeviceName(deviceId)
        val ok = control.deleteDevice(deviceId)
        if (!ok) {
            throw IllegalStateException("登出设备失败，请稍后重试")
        }
        applyDeviceRemoved(deviceId)
        closeDeviceSettingsSheet()
        showToast("已在「$name」上登出。", "success")
    }

    /** Scenario 2: Re-opens the explicit downgrade confirmation dialog even if previously dismissed this session. */
    fun requestNormalFallbackConfirm(deviceId: String) {
        if (normalModeDowngradeDevices.any { it.id == deviceId }) {
            manualNormalFallbackDeviceId = deviceId
        }
    }

    fun dismissNormalFallbackConfirm(deviceId: String) {
        if (confirmingNormalFallback) return
        if (manualNormalFallbackDeviceId == deviceId) {
            manualNormalFallbackDeviceId = null
        }
        dismissedNormalFallbackIds = dismissedNormalFallbackIds + deviceId
    }

    /**
     * Scenario 2 (`confirmNormalModeFallback`): ONLY called after explicit destructive user confirmation.
     * Clears the old E2EE pin & encrypted caches, then reconnects in Standard Protection and refreshes
     * sessions, projects, watchers, and active conversation/device view.
     */
    fun confirmNormalModeFallback(deviceId: String) {
        if (confirmingNormalFallback) return
        confirmingNormalFallback = true
        scope.launch {
            try {
                val deviceName = resolveDeviceName(deviceId)
                removeLocalDeviceTrust(deviceId)
                dismissedNormalFallbackIds = dismissedNormalFallbackIds - deviceId
                if (manualNormalFallbackDeviceId == deviceId) {
                    manualNormalFallbackDeviceId = null
                }
                syncDeviceWatchers(forceRebuild = true)
                refreshAllSessions()
                refreshDeviceProjects(deviceId)
                val conv = destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == deviceId) {
                    activeConversationErrorBanner = null
                    reconnectActiveConversation(force = true)
                } else if ((destination as? PrimaryDestination.Device)?.deviceId == deviceId) {
                    replayCurrentRouteToMain()
                }
                showToast("已更新「$deviceName」的信任状态，并以标准保护重新连接。", "success")
            } finally {
                confirmingNormalFallback = false
            }
        }
    }

    /** Retries establishing an E2EE tunnel for a paired encrypted device after a transient handshake/network error. */
    fun retryEncryptedDevice(deviceId: String) {
        val dev = devices.firstOrNull { it.id == deviceId } ?: return
        if (dev.presence != "online" || !isDevicePaired(deviceId)) return
        if (isDeviceNormalDowngraded(dev)) {
            requestNormalFallbackConfirm(deviceId)
            return
        }
        scope.launch {
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
            deviceInfoById[deviceId]?.let { existing ->
                deviceInfoById = deviceInfoById + (deviceId to existing.clearError())
            }
            try {
                tunnelPool.tunnel(deviceId, forceRefresh = true)
                activatedEncryptedDevices.add(deviceId)
                refreshDeviceProjects(deviceId)
                restartWatchersForDevice(deviceId)
            } catch (e: CancellationException) {
                throw e
            } catch (err: PairingException) {
                if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (deviceId to err.message)
                }
            } catch (err: Throwable) {
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (deviceId to (err.message ?: "重连加密设备失败"))
            }
        }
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
                subscriptionUsageStore.invalidate(msg.deviceId, agentId)
            } else {
                subscriptionUsageStore.invalidateDevice(msg.deviceId)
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
                        val liveConv = destination as? PrimaryDestination.Conversation
                        if (liveConv?.deviceId == msg.deviceId && liveConv.sessionId == msg.sessionId) {
                            (slice as? JsonObject)?.get("has_more")?.bool?.let { activeHasMore = it }
                        }
                        bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, slice))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (err: Throwable) {
                        // Release WebView's `loadingOlder` spinner on error / epoch_mismatch
                        // while preserving the last known `has_more` state instead of forcing `true`.
                        val fallback = buildJsonObject {
                            put("epoch", msg.epoch.orEmpty())
                            put("turns", kotlinx.serialization.json.JsonArray(emptyList()))
                            put("has_more", activeHasMore)
                        }
                        bridge.send(NativeToWebMessage.AapOlder(msg.deviceId, msg.sessionId, fallback))
                        showToast(err.message ?: "加载历史消息失败", "danger")
                    }
                }
            }
            is WebToNativeMessage.AapInteract -> respondInteraction(msg.interactionId, msg.actionId, msg.input)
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
                sasPairingSheet = SasPairingUiState.Ready(msg.deviceId, resolveDeviceName(msg.deviceId))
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
                        CustomTabsLauncher.open(app, resolveHelpCenterUrl(msg.slug))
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
                if (!isSignedInCloud) {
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
                val res = tunnelPool.withDeviceClient(deviceId) { it.fsRead(filePath = resolvedPath) }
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
                        tunnelPool.withDeviceClient(deviceId) {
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

    // ── Settings & Preferences ──

    fun updateSortMode(mode: String) {
        sortMode = mode
        prefs.edit().putString("sort_mode", mode).apply()
    }

    val chatFontScaleMultiplier: Float
        get() = when (chatFontSize) {
            "small" -> 0.88f
            "large" -> 1.12f
            "extraLarge", "xl" -> 1.24f
            "huge" -> 1.38f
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

    fun chromePrefsPayload(): Map<String, JsonElement> = mapOf(
        "detail" to JsonPrimitive(chatDetail),
        "subagent_detail" to JsonPrimitive(subagentDetail),
        "send_while_running" to JsonPrimitive(sendWhileRunning),
    )

    fun broadcastChromePrefs() {
        val msg = NativeToWebMessage.ChromePrefs(chromePrefsPayload())
        webPool.main.send(msg)
        webPool.sheetIfCreated?.send(msg)
    }

    fun updateChatDetail(value: String) {
        chatDetail = value
        prefs.edit().putString("chat_detail", value).apply()
        broadcastChromePrefs()
    }

    fun updateSubagentDetail(value: String) {
        subagentDetail = value
        prefs.edit().putString("subagent_detail", value).apply()
        broadcastChromePrefs()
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
        broadcastChromePrefs()
    }

    private fun wirePushRuntimeBridge() {
        PushRuntimeBridge.attach(
            onRegistrationId = { regId ->
                scope.launch {
                    pushCoordinator.onRegistrationIdReceived(regId)
                    syncPush()
                }
            },
            onDestinationOpened = { dest ->
                scope.launch { handlePushDestination(dest) }
            },
        )
        publishPushRuntimeSnapshot()
    }

    fun currentNotificationPreferences(): NotificationPreferences = NotificationPreferences(
        pushEnabled = pushEnabled,
        liveUpdatesEnabled = liveUpdatesEnabled,
        notifyOnApproval = notifyOnApproval,
        notifyOnQuestion = notifyOnQuestion,
        notifyOnComplete = notifyOnComplete,
        notifyOnError = notifyOnError,
        notifySound = notifySound,
        questionSoundEnabled = false,
        notifySharedActivity = notifySharedActivity,
        onlyWhenBackground = onlyWhenBackground,
    )

    private fun applyLocalNotificationPreferences(next: NotificationPreferences) {
        pushEnabled = next.pushEnabled
        liveUpdatesEnabled = next.liveUpdatesEnabled
        notifyOnApproval = next.notifyOnApproval
        notifyOnQuestion = next.notifyOnQuestion
        notifyOnComplete = next.notifyOnComplete
        notifyOnError = next.notifyOnError
        notifySound = next.notifySound
        onlyWhenBackground = next.onlyWhenBackground
        notifySharedActivity = next.notifySharedActivity
    }

    private fun persistCurrentNotificationPreferences() {
        val accountScope = activeAccountScopeKey ?: auth.accountScopeKey()
        NotificationPrefsStore.save(prefs, currentNotificationPreferences(), accountScope = accountScope)
        publishPushRuntimeSnapshot()
    }

    private fun publishPushRuntimeSnapshot() {
        val conv = destination as? PrimaryDestination.Conversation
        val sharedIds = devices.filter(DeviceSync::isSharedDevice).map { it.id }.toSet()
        PushRuntimeBridge.updateSnapshot(
            PushRuntimeSnapshot(
                isAppForegrounded = isAppForegrounded,
                activeDeviceId = conv?.deviceId,
                activeSessionId = conv?.sessionId,
                sharedDeviceIds = sharedIds,
                preferences = currentNotificationPreferences(),
            ),
        )
    }

    fun updatePushEnabled(enabled: Boolean) {
        pushEnabled = enabled
        if (enabled && !debugDemoActive) telemetry.recordFeatureUsed("push_notifications")
        persistCurrentNotificationPreferences()
        syncPush()
    }

    fun updateLiveUpdatesEnabled(enabled: Boolean) {
        liveUpdatesEnabled = enabled
        if (enabled && !debugDemoActive) telemetry.recordFeatureUsed("live_activity")
        persistCurrentNotificationPreferences()
        syncLiveUpdateFromMerged()
    }

    fun updateOnlyWhenBackground(enabled: Boolean) {
        onlyWhenBackground = enabled
        persistCurrentNotificationPreferences()
    }

    fun updateNotifyOnApproval(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnApproval = enabled) }

    fun updateNotifyOnQuestion(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnQuestion = enabled) }

    fun updateNotifyOnComplete(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnComplete = enabled) }

    fun updateNotifyOnError(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifyOnError = enabled) }

    fun updateNotifySound(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifySound = enabled) }

    fun updateNotifySharedActivity(enabled: Boolean) = updateSyncedNotificationPreference { it.copy(notifySharedActivity = enabled) }

    private fun updateSyncedNotificationPreference(transform: (NotificationPreferences) -> NotificationPreferences) {
        val previous = currentNotificationPreferences()
        val next = transform(previous)
        applyLocalNotificationPreferences(next)
        persistCurrentNotificationPreferences()
        refreshLiveUpdatesForDeviceChange()
        if (debugDemoActive || authState !is AuthState.SignedIn) return
        notificationPrefsSaving = true
        scope.launch {
            try {
                val updated = pushCoordinator.updatePreferences(next.toPutPushPreferencesRequest())
                if (updated != null) {
                    applyLocalNotificationPreferences(currentNotificationPreferences().mergeFromServer(updated))
                    persistCurrentNotificationPreferences()
                    refreshLiveUpdatesForDeviceChange()
                }
                syncPush()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                Log.w(TAG, "Failed updating /push/preferences: ${err.message}")
                applyLocalNotificationPreferences(previous)
                persistCurrentNotificationPreferences()
                refreshLiveUpdatesForDeviceChange()
                showToast("保存通知设置失败，请稍后重试。", "danger")
            } finally {
                notificationPrefsSaving = false
            }
        }
    }

    fun isDeviceSharedWithMe(deviceId: String): Boolean =
        devices.firstOrNull { it.id == deviceId }?.let(DeviceSync::isSharedDevice) == true

    fun isSessionSharedActivity(
        deviceId: String,
        lastActorRole: String?,
        lastActorUserId: String?,
    ): Boolean = NotificationPolicy.isSharedActivitySession(
        isSharedDevice = isDeviceSharedWithMe(deviceId),
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
        currentUserId = auth.currentUser?.id,
    )

    fun isSessionSilencedBySharedPref(
        deviceId: String,
        lastActorRole: String?,
        lastActorUserId: String?,
    ): Boolean = NotificationPolicy.shouldSuppressForSharedPreference(
        notifySharedActivity = notifySharedActivity,
        isSharedDevice = isDeviceSharedWithMe(deviceId),
        lastActorRole = lastActorRole,
        lastActorUserId = lastActorUserId,
        currentUserId = auth.currentUser?.id,
    )

    fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean =
        session.unread && !isSessionSilencedBySharedPref(
            deviceId = session.deviceId,
            lastActorRole = session.lastActorRole,
            lastActorUserId = session.lastActorUserId,
        )

    /**
     * Hydrates `GET /push/preferences` into local state (silently keeping local cache when
     * connected to an older control plane returning 404/405 or when temporarily offline).
     */
    fun syncPushPreferencesFromServer(force: Boolean = false) {
        if (debugDemoActive || authState !is AuthState.SignedIn) return
        val accountScope = activeAccountScopeKey ?: auth.accountScopeKey()
        if (!force && pushPrefSyncedScopeKey == accountScope) return
        pushPrefSyncedScopeKey = accountScope
        scope.launch {
            try {
                val remote = pushCoordinator.fetchPreferences() ?: return@launch
                if (activeAccountScopeKey != accountScope) return@launch
                applyLocalNotificationPreferences(currentNotificationPreferences().mergeFromServer(remote))
                persistCurrentNotificationPreferences()
                refreshLiveUpdatesForDeviceChange()
            } catch (err: CancellationException) {
                throw err
            } catch (err: Throwable) {
                if (pushPrefSyncedScopeKey == accountScope) {
                    pushPrefSyncedScopeKey = null
                }
                Log.d(TAG, "Background /push/preferences sync skipped: ${err.message}")
            }
        }
    }

    private fun observeWatchSessionNotification(deviceId: String, ev: dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent) {
        when (ev.type) {
            "sessions_snapshot" -> {
                watchNotificationTracker.onSessionsSnapshot(deviceId, ev.sessions.orEmpty())
            }
            "session_deleted" -> {
                val sid = ev.sessionId ?: return
                watchNotificationTracker.onSessionDeleted(deviceId, sid)
                manualInterrupts.clear(deviceId, sid)
                liveSessionProgressByKey.remove("$deviceId:$sid")
            }
            "session_upsert" -> {
                val session = ev.session ?: return
                val normalizedNext = NotificationPolicy.normalizeState(session.status) ?: session.status
                val locallyInterrupted = if (normalizedNext == "idle" || normalizedNext == "error") {
                    manualInterrupts.consumeRecentInterrupt(deviceId, session.id)
                } else {
                    false
                }
                val candidates = watchNotificationTracker.onSessionUpsert(
                    deviceId = deviceId,
                    session = session,
                    locallyInterrupted = locallyInterrupted,
                    onFreshTurnStarted = { manualInterrupts.clear(deviceId, session.id) },
                )
                if (candidates.isEmpty()) return

                val activeConv = destination as? PrimaryDestination.Conversation
                val isViewingTarget = activeConv?.deviceId == deviceId && activeConv.sessionId == session.id
                val dev = devices.firstOrNull { it.id == deviceId }
                val deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: resolveDeviceName(deviceId)
                val deviceColor = resolveDeviceColor(deviceId)
                val encrypted = requiresCloudE2eeRedaction(deviceId)
                val mergedTitle = mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == session.id }?.title
                val title = SessionTitles.conversationTitle(session.title, mergedTitle).orEmpty()
                val notifPrefs = currentNotificationPreferences()

                for (candidate in candidates) {
                    val kind = LocalSessionNotificationKind.fromEventType(candidate.eventType) ?: continue
                    val decision = NotificationPolicy.evaluateLocalDelivery(
                        preferences = notifPrefs,
                        eventType = candidate.eventType,
                        isAppForegrounded = isAppForegrounded,
                        isViewingTarget = isViewingTarget,
                        isSharedDevice = isDeviceSharedWithMe(deviceId),
                        lastActorRole = session.lastActorRole,
                        lastActorUserId = session.lastActorUserId,
                        currentUserId = auth.currentUser?.id,
                        locallyInterrupted = locallyInterrupted,
                        lastInterruptedAt = session.lastInterruptedAt,
                    )
                    if (!decision.showBanner) continue

                    val fallbackKey = NotificationEventId.legacyFallbackKey(deviceId, session.id, candidate.eventType)
                    val secondaryTurnKey = if (candidate.eventType == NotificationEventType.ACTIVITY || candidate.eventType == NotificationEventType.ERROR) {
                        fallbackKey
                    } else {
                        null
                    }
                    if (!PushRuntimeBridge.dedup.claim(
                            eventId = candidate.eventId,
                            fallbackKey = fallbackKey,
                            secondaryTurnKey = secondaryTurnKey,
                        )
                    ) {
                        continue
                    }

                    liveUpdates.notifySessionEvent(
                        deviceId = deviceId,
                        deviceName = deviceName,
                        deviceColor = deviceColor,
                        sessionId = session.id,
                        agentId = session.agent.id,
                        agentName = session.agent.title,
                        encrypted = encrypted,
                        kind = kind,
                        rawTitle = title,
                        // The open conversation knows the final reply or error; others only their title.
                        rawBody = if (isViewingTarget && !encrypted) liveActivity.notificationBody(kind) else null,
                        interactionId = candidate.interactionId,
                        interactionTitle = candidate.interactionTitle,
                        playSound = decision.playSound,
                    )
                }
            }
        }
    }

    fun grantPrivacyConsent() {
        privacyConsented = true
        prefs.edit().putBoolean("privacy_consented", true).apply()
        syncPush()
    }

    private fun syncPush() {
        val cid = auth.clientId ?: return
        val snapshotPrefs = currentNotificationPreferences()
        scope.launch {
            pushCoordinator.syncRegistration(
                clientId = cid,
                enabledByUser = snapshotPrefs.pushEnabled,
                privacyConsented = privacyConsented,
                preferences = snapshotPrefs,
            )
        }
    }

    fun clearOfflineCache() {
        val targetCache = cache
        ioScope.launch { targetCache.clear() }
        showToast("离线缓存已清空")
    }

    // ── In-App Version Check & Direct-APK Auto-Updater ──

    private fun initAppUpdater() {
        scope.launch(Dispatchers.IO) {
            runCatching {
                AppUpdateManager.cleanupStaleApks(
                    context = app,
                    currentVersion = BuildConfig.VERSION_NAME,
                    deletePartFiles = !appUpdateController.isDownloadActive,
                )
            }
        }
        scope.launch {
            delay(UPDATE_INITIAL_CHECK_DELAY_MS)
            while (isActive) {
                if (!debugDemoActive && isAppForegrounded) {
                    checkForAppUpdates(manual = false)
                }
                val deadlineMs = System.currentTimeMillis() + UPDATE_PERIODIC_CHECK_INTERVAL_MS
                var remainingMs = UPDATE_PERIODIC_CHECK_INTERVAL_MS
                while (remainingMs > 0L && isActive) {
                    delay(remainingMs)
                    remainingMs = deadlineMs - System.currentTimeMillis()
                }
            }
        }
    }

    private fun resumePendingApkInstallIfPermitted(context: Context) {
        if (appUpdateState.awaitingInstallPermission && AppUpdateManager.canRequestPackageInstalls(app)) {
            appUpdateController.updateState { it.copy(awaitingInstallPermission = false, errorMessage = null) }
            installAppUpdate(context)
        }
    }

    private fun maybeRunPeriodicUpdateCheckOnForeground() {
        if (debugDemoActive) return
        val baselineMs = appUpdateState.lastCheckedAtMs ?: appStartedAtMs
        if (System.currentTimeMillis() - baselineMs >= UPDATE_PERIODIC_CHECK_INTERVAL_MS) {
            checkForAppUpdates(manual = false)
        }
    }

    fun checkForAppUpdates(manual: Boolean = true) {
        if (debugDemoActive && !manual) return
        appUpdateController.checkForUpdates(manual = manual)
    }

    private suspend fun verifyExistingCachedApk(version: String, expectedSha256: String): File? =
        withContext(Dispatchers.IO) {
            val candidateFile = AppUpdateManager.apkFileForVersion(app, version)
            if (!candidateFile.isFile || candidateFile.length() <= 0L) return@withContext null
            val hashMatches = runCatching {
                AppUpdateClient.computeFileSha256(candidateFile).equals(expectedSha256.trim(), ignoreCase = true)
            }.getOrDefault(false)
            if (!hashMatches) {
                runCatching { candidateFile.delete() }
                return@withContext null
            }
            when (AppUpdateManager.verifyApkPackageAndSignature(app, candidateFile)) {
                ApkVerificationResult.Valid -> candidateFile
                is ApkVerificationResult.Invalid -> {
                    runCatching { candidateFile.delete() }
                    null
                }
            }
        }

    fun downloadAppUpdate() {
        appUpdateController.downloadUpdate()
    }

    fun cancelAppUpdateDownload() {
        appUpdateController.cancelDownload()
    }

    fun installAppUpdate(activityContext: Context) {
        val cur = appUpdateState
        if (!cur.supportsInAppApkUpdate) {
            openStoreUpdatePage(activityContext)
            return
        }
        if (cur.status == AppUpdateStatus.INSTALLING) return

        if (!AppUpdateManager.canRequestPackageInstalls(app)) {
            appUpdateController.updateState { it.copy(awaitingInstallPermission = true, errorMessage = null) }
            val opened = AppUpdateManager.openUnknownSourcesSettings(activityContext)
            if (!opened) {
                appUpdateController.updateState {
                    it.copy(
                        awaitingInstallPermission = false,
                        errorMessage = "无法打开系统设置，请在系统设置中允许本应用安装未知应用。",
                    )
                }
            }
            return
        }

        val version = cur.latestVersion
        val targetFile = cur.downloadedApkPath?.let(::File)
            ?: version?.let { AppUpdateManager.apkFileForVersion(app, it) }
        if (targetFile == null) {
            appUpdateController.updateState {
                it.copy(
                    status = AppUpdateStatus.ERROR,
                    awaitingInstallPermission = false,
                    errorMessage = "找不到已下载的安装包，请重新下载。",
                )
            }
            return
        }

        appUpdateController.updateState {
            it.copy(
                status = AppUpdateStatus.INSTALLING,
                awaitingInstallPermission = false,
                errorMessage = null,
            )
        }

        scope.launch {
            val expectedSha = cur.expectedSha256
            val verification = withContext(Dispatchers.IO) {
                if (!targetFile.isFile || targetFile.length() <= 0L) {
                    return@withContext null
                }
                if (!expectedSha.isNullOrBlank()) {
                    val hashOk = runCatching {
                        AppUpdateClient.computeFileSha256(targetFile).equals(expectedSha.trim(), ignoreCase = true)
                    }.getOrDefault(false)
                    if (!hashOk) {
                        runCatching { targetFile.delete() }
                        return@withContext ApkVerificationResult.Invalid("安装包完整性校验失败，请重新下载。")
                    }
                }
                AppUpdateManager.verifyApkPackageAndSignature(app, targetFile)
            }

            when (verification) {
                null -> {
                    appUpdateController.updateState { s ->
                        s.copy(
                            status = if (!s.latestVersion.isNullOrBlank()) {
                                if (s.hasVerifiedDirectApk) AppUpdateStatus.AVAILABLE else AppUpdateStatus.PACKAGE_UNAVAILABLE
                            } else {
                                AppUpdateStatus.ERROR
                            },
                            downloadedApkPath = null,
                            downloadedBytes = 0L,
                            errorMessage = "安装包缓存已被系统清理，请重新下载。",
                        )
                    }
                }

                is ApkVerificationResult.Invalid -> {
                    withContext(Dispatchers.IO) {
                        runCatching { targetFile.delete() }
                    }
                    appUpdateController.updateState {
                        it.copy(
                            status = AppUpdateStatus.ERROR,
                            downloadedApkPath = null,
                            downloadedBytes = 0L,
                            errorMessage = verification.message,
                        )
                    }
                }

                ApkVerificationResult.Valid -> {
                    val launched = AppUpdateManager.launchApkInstaller(activityContext, targetFile)
                    if (launched) {
                        // Return to READY after handing off to the system package installer so if the user cancels
                        // the OS install dialog, they can tap "立即安装更新" again immediately.
                        delay(500L)
                        if (appUpdateState.status == AppUpdateStatus.INSTALLING) {
                            appUpdateController.updateState { it.copy(status = AppUpdateStatus.READY) }
                        }
                    } else {
                        appUpdateController.updateState {
                            it.copy(
                                status = AppUpdateStatus.ERROR,
                                errorMessage = "无法唤起系统安装程序，请稍后重试。",
                            )
                        }
                    }
                }
            }
        }
    }

    fun openStoreUpdatePage(activityContext: Context) {
        val cur = appUpdateState
        val classification = InstallSourceClassification(
            channel = cur.channel,
            installerPackage = cur.installerPackage,
            storeDisplayName = cur.storeDisplayName,
            storeWebUrlTemplate = cur.storeWebUrlTemplate,
        )
        val fallbackUrl = cur.releasePageUrl ?: GitHubReleaseFeed.DEFAULT_RELEASES_WEB_URL
        if (!AppUpdateManager.openStoreUpdatePage(activityContext, classification, fallbackUrl)) {
            copyToClipboard(fallbackUrl)
            showToast("未找到可用应用商店或浏览器，已复制更新页面链接")
        }
    }

    fun ignoreAppUpdate() {
        appUpdateController.ignoreUpdate()
    }

    fun updateAllowPrerelease(allow: Boolean) {
        appUpdateController.setAllowPrerelease(allow = allow, triggerRecheck = !debugDemoActive)
    }

    fun updateAutoDownload(enabled: Boolean) {
        appUpdateController.setAutoDownload(enabled = enabled, allowImmediateDownload = !debugDemoActive)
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
        if (screen in setOf("signin", "onboarding", "onboarding_glass", "onboarding_complete", "qr", "qr_confirm", "manual", "privacy", "lan_confirm", "lan_connected")) {
            debugDemoActive = true
            lanOnlyMode = false
            controlWatchJob?.cancel()
            cancelAllDeviceWatchers()
            cancelAllLanConnectJobs()
            authState = AuthState.SignedOut
            if (screen == "lan_confirm" || screen == "lan_connected") {
                pendingLanPairingUri = null
                addLanFromSignIn = true
                debugLanConnectInitialMode = if (screen == "lan_confirm") "confirm" else "connected"
                addLanDeviceSheetOpen = true
            } else {
                addLanDeviceSheetOpen = false
                addLanFromSignIn = false
                pendingLanPairingUri = null
                debugLanConnectInitialMode = null
            }
            return
        }
        debugDemoActive = true
        controlWatchJob?.cancel()
        cancelAllDeviceWatchers()
        cancelAllLanConnectJobs()
        debugForceScrollToBottom = false
        debugTodoExpanded = false
        debugSettingsInitialAbout = false
        debugSettingsInitialPage = null
        debugLanConnectInitialMode = null
        activeMenu = null
        drawerOpen = false
        settingsOpen = false
        updateSheetOpen = false
        deviceSettingsRequest = null
        sasPairingSheet = null
        addLanDeviceSheetOpen = false
        addLanFromSignIn = false
        pendingLanPairingUri = null
        newConversationOpen = false

        val demoUser = UserView(id = "usr_demo", email = "t4wefan@gmail.com", displayName = "t4wefan")
        authState = AuthState.SignedIn(AppChannelConfig.current.defaultServerUrl, "cid_demo", demoUser)
        devicesLoaded = true
        val baseDemoDevices = listOf(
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
        cloudDevices = baseDemoDevices
        lanRelayedByHost = emptyMap()
        cloudRelayedByHost = emptyMap()
        lanRelayedPeers = emptyList()
        devices = baseDemoDevices
        projectsStore.replaceAllForDebugDemo(
            mapOf(
                "dev-mac" to listOf(
                    SidebarProjectInput("p-aa", "/Users/t4wefan/code/Agents-Anywhere", "Agents-Anywhere", pinned = true, manual = true, updatedAt = "2026-12-12T14:00:00Z"),
                    SidebarProjectInput("p-hidden", "/Users/t4wefan/code/legacy-poc", "legacy-poc", pinned = false, manual = true, archived = true, updatedAt = "2026-12-10T09:00:00Z"),
                ),
            ),
        )
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.resetAll()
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
            "settings_general" -> {
                debugSettingsInitialPage = "general"
                settingsOpen = true
            }
            "settings_liquid_glass" -> {
                debugSettingsInitialPage = "liquid_glass"
                settingsOpen = true
            }
            "settings_liquid_glass_more" -> {
                debugSettingsInitialPage = "liquid_glass_more"
                settingsOpen = true
            }
            "settings_subagent_detail" -> {
                debugSettingsInitialPage = "subagent_detail"
                settingsOpen = true
            }
            "settings_about" -> {
                debugSettingsInitialAbout = true
                settingsOpen = true
            }
            "device_settings" -> deviceSettingsRequest = DeviceSettingsRequest("dev-mac", null)
            "device_settings_hidden" -> deviceSettingsRequest = DeviceSettingsRequest("dev-mac", DeviceSettingsSection.HIDDEN)
            "cloud_relayed_sidebar", "cloud_relayed_device", "cloud_relayed_settings", "cloud_host_lan_settings" -> {
                val demoCloudRelayed = LanRelayedPeerEntry(
                    peerDeviceId = "lan-gpu-cloud",
                    name = "实验室 GPU 4090",
                    deviceColor = "sky",
                    platform = "linux",
                    status = LanPeerConnectionStatus.ONLINE,
                    relayHostDeviceId = "dev-mac",
                    relayHostName = "MacBook Pro 16",
                    relayHostOnline = true,
                    allowRelay = true,
                    viaCloud = true,
                    activeEndpoint = "192.168.1.88:17420",
                    activeEndpointKind = LanEndpointKind.LAN.wire,
                )
                cloudRelayedByHost = mapOf("dev-mac" to listOf(demoCloudRelayed))
                recomputeUnifiedDevices(notifyWebViews = false)
                when (screen) {
                    "cloud_relayed_sidebar" -> {
                        destination = PrimaryDestination.NewSession("lan-gpu-cloud")
                        drawerOpen = true
                    }
                    "cloud_relayed_device" -> {
                        destination = PrimaryDestination.Device("lan-gpu-cloud")
                    }
                    "cloud_relayed_settings" -> {
                        destination = PrimaryDestination.Device("lan-gpu-cloud")
                        deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-cloud", DeviceSettingsSection.LAN_CONNECTION)
                    }
                    "cloud_host_lan_settings" -> {
                        destination = PrimaryDestination.Device("dev-mac")
                        deviceSettingsRequest = DeviceSettingsRequest("dev-mac", DeviceSettingsSection.LAN_CONNECTION)
                    }
                }
            }
            "lan_only", "lan_add", "lan_empty", "lan_new_session", "lan_app_settings", "lan_device_direct", "lan_device_offline", "lan_device_relayed", "lan_settings_direct", "lan_settings_direct_root", "lan_settings_relayed", "lan_settings_relayed_general" -> {
                val demoDirect = LanPeerRecord(
                    peerDeviceId = "lan-mac-studio",
                    name = "Mac Studio · 办公室",
                    deviceColor = "emerald",
                    platform = "darwin",
                    e2ePublicKey = dev.agentsanywhere.v3.core.security.Base64Url.encode(ByteArray(32) { (it + 11).toByte() }),
                    endpoints = listOf(
                        LanEndpoint("192.168.1.42", 17420, LanEndpointKind.LAN.wire, label = "Wi-Fi (en0)"),
                        LanEndpoint("100.88.1.9", 17420, LanEndpointKind.VPN.wire, label = "Tailscale (utun4)"),
                    ),
                    lastGoodEndpoint = "192.168.1.42:17420",
                    pinnedEndpoint = null,
                    addedAt = "2026-12-15T08:00:00Z",
                    lastConnectedAt = "2026-12-15T12:00:00Z",
                )
                val demoRelayed = LanRelayedPeerEntry(
                    peerDeviceId = "lan-gpu-server",
                    name = "GPU 训练机 4090",
                    deviceColor = "blue",
                    platform = "linux",
                    status = LanPeerConnectionStatus.ONLINE,
                    relayHostDeviceId = "lan-mac-studio",
                    relayHostName = "Mac Studio · 办公室",
                    relayHostOnline = true,
                    activeEndpoint = "10.0.0.88:17420",
                    activeEndpointKind = LanEndpointKind.LAN.wire,
                )
                lanOnlyMode = true
                authState = AuthState.SignedOut
                cloudDevices = emptyList()
                lanDirectPeers = listOf(demoDirect)
                lanRuntimeById = mapOf(
                    "lan-mac-studio" to LanPeerRuntimeState(
                        status = LanPeerConnectionStatus.ONLINE,
                        activeEndpoint = demoDirect.endpoints.first(),
                        latencyMs = 4L,
                        relayEnabled = true,
                    ),
                )
                lanRelayedByHost = mapOf("lan-mac-studio" to listOf(demoRelayed))
                recomputeUnifiedDevices(notifyWebViews = false)
                when (screen) {
                    "lan_only" -> {
                        destination = PrimaryDestination.NewSession("lan-mac-studio")
                        drawerOpen = true
                    }
                    "lan_add" -> {
                        lanDirectPeers = emptyList()
                        lanRelayedByHost = emptyMap()
                        recomputeUnifiedDevices(notifyWebViews = false)
                        destination = PrimaryDestination.NewSession()
                        addLanFromSignIn = true
                        addLanDeviceSheetOpen = true
                    }
                    "lan_empty" -> {
                        lanDirectPeers = emptyList()
                        lanRelayedByHost = emptyMap()
                        recomputeUnifiedDevices(notifyWebViews = false)
                        destination = PrimaryDestination.NewSession()
                    }
                    "lan_new_session" -> {
                        splitSidebarOpen = false
                        destination = PrimaryDestination.NewSession("lan-mac-studio")
                    }
                    "lan_app_settings" -> {
                        destination = PrimaryDestination.NewSession("lan-mac-studio")
                        settingsOpen = true
                    }
                    "lan_device_direct" -> destination = PrimaryDestination.Device("lan-mac-studio")
                    "lan_device_offline" -> {
                        lanRuntimeById = mapOf(
                            "lan-mac-studio" to LanPeerRuntimeState(
                                status = LanPeerConnectionStatus.OFFLINE,
                                activeEndpoint = null,
                                lastError = "无法连接到 192.168.1.42:17420",
                            ),
                        )
                        recomputeUnifiedDevices(notifyWebViews = false)
                        destination = PrimaryDestination.Device("lan-mac-studio")
                    }
                    "lan_device_relayed" -> destination = PrimaryDestination.Device("lan-gpu-server")
                    "lan_settings_direct" -> {
                        destination = PrimaryDestination.Device("lan-mac-studio")
                        deviceSettingsRequest = DeviceSettingsRequest("lan-mac-studio", DeviceSettingsSection.GENERAL)
                    }
                    "lan_settings_direct_root" -> {
                        destination = PrimaryDestination.Device("lan-mac-studio")
                        deviceSettingsRequest = DeviceSettingsRequest("lan-mac-studio", null)
                    }
                    "lan_settings_relayed" -> {
                        destination = PrimaryDestination.Device("lan-gpu-server")
                        deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.LAN_CONNECTION)
                    }
                    "lan_settings_relayed_general" -> {
                        destination = PrimaryDestination.Device("lan-gpu-server")
                        deviceSettingsRequest = DeviceSettingsRequest("lan-gpu-server", DeviceSettingsSection.GENERAL)
                    }
                }
            }
            "e2ee_downgrade" -> {
                val demoTrust = TrustStore(dev.agentsanywhere.v3.core.security.InMemorySecureStore(), "demo")
                val pub = dev.agentsanywhere.v3.core.security.Base64Url.encode(ByteArray(32) { (it + 7).toByte() })
                demoTrust.save(
                    dev.agentsanywhere.v3.core.security.DeviceTrustRecord(
                        deviceId = "dev-studio",
                        devicePub = pub,
                        requireE2ee = true,
                        deviceNameHint = "Mac Studio · 加密",
                    ),
                )
                trustStore = demoTrust
                devices = devices.map { if (it.id == "dev-studio") it.copy(modeHint = "normal") else it }
                dismissedNormalFallbackIds = emptySet()
                manualNormalFallbackDeviceId = null
                destination = PrimaryDestination.Conversation("dev-studio", "claude:s1")
                trustStoreRevision += 1
            }
            "drawer_paired_enc" -> {
                val demoTrust = TrustStore(dev.agentsanywhere.v3.core.security.InMemorySecureStore(), "demo")
                val pub = dev.agentsanywhere.v3.core.security.Base64Url.encode(ByteArray(32) { (it + 7).toByte() })
                demoTrust.save(
                    dev.agentsanywhere.v3.core.security.DeviceTrustRecord(
                        deviceId = "dev-studio",
                        devicePub = pub,
                        requireE2ee = true,
                        deviceNameHint = "Mac Studio · 加密",
                    ),
                )
                trustStore = demoTrust
                trustStoreRevision += 1
                drawerOpen = true
            }
            "e2ee_unpair" -> {
                val demoTrust = TrustStore(dev.agentsanywhere.v3.core.security.InMemorySecureStore(), "demo")
                val pub = dev.agentsanywhere.v3.core.security.Base64Url.encode(ByteArray(32) { (it + 7).toByte() })
                demoTrust.save(
                    dev.agentsanywhere.v3.core.security.DeviceTrustRecord(
                        deviceId = "dev-studio",
                        devicePub = pub,
                        requireE2ee = true,
                        deviceNameHint = "Mac Studio · 加密",
                    ),
                )
                trustStore = demoTrust
                trustStoreRevision += 1
                deviceSettingsRequest = DeviceSettingsRequest("dev-studio", null)
                unpairConfirmDeviceId = "dev-studio"
            }
            "e2ee_revoked" -> {
                sasPairingSheet = SasPairingUiState.Ready(
                    deviceId = "dev-studio",
                    deviceName = "Mac Studio · 加密",
                    notice = "「Mac Studio · 加密」已移除本端访问权限，请重新配对后再连接。",
                )
            }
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
            "approval_claude" -> {
                activeToolItems = mapOf(
                    "tool-claude-1" to buildJsonObject {
                        put("id", "tool-claude-1")
                        put("type", "tool")
                        put("kind", "execute")
                        put(
                            "input",
                            buildJsonObject {
                                put("command", "git status -sb && ./gradlew :core:test")
                                put("cwd", "/Users/t4wefan/code/Agents-Anywhere/android-v3")
                            },
                        )
                    },
                )
                activeInteractions = listOf(
                    AapInteraction(
                        id = "int-claude-1",
                        role = "approval",
                        blocking = true,
                        title = "Bash",
                        summary = "检查工作区状态并运行核心单测",
                        itemId = "tool-claude-1",
                        actions = listOf(
                            AapInteractionAction(id = "allow", label = "Allow", kind = "button", tone = "accent"),
                            AapInteractionAction(id = "always_allow", label = "Always allow Bash(git status)", kind = "button"),
                            AapInteractionAction(id = "deny", label = "Deny", kind = "button", tone = "danger"),
                            AapInteractionAction(
                                id = "deny_feedback",
                                label = "Deny with feedback",
                                kind = "text_input",
                                placeholder = "Tell Claude what to do instead",
                                submitLabel = "Deny with feedback",
                            ),
                        ),
                        createdAt = "2026-12-16T00:00:00Z",
                    ),
                )
            }
            else -> buildDebugDemoExtraPatch(screen)?.let { patch ->
                patch.overlay?.let { activeOverlay = it }
                patch.interactions?.let { activeInteractions = it }
            }
        }
        replayCurrentRouteToMain()
    }

    /**
     * Debug-only preview hook (`--es debug_update available|downloading|verifying|ready|store`)
     * for visual verification on the emulator. Strict no-op in Release builds (`!BuildConfig.DEBUG`).
     */
    fun applyDebugUpdatePreview(mode: String?, demoScreen: String? = null) {
        if (!BuildConfig.DEBUG || mode.isNullOrBlank()) return
        val key = mode.trim().lowercase()
        if (!debugDemoActive && authState !is AuthState.SignedIn) {
            applyDebugDemoScreen("chat")
        }
        debugDemoActive = true

        val sampleNotes = """
            ### 新增与改进
            • 支持 **Android** 商店外直装应用内自动下载、完整性与签名校验及一键覆盖安装
            • 侧边栏底部新增紧凑更新状态指示，实时展示下载进度环与安装就绪提醒
            • 在 `设置 › 关于` 中支持手动检查更新、自动下载与预览版更新通道开关

            ### 问题修复
            • 修复内嵌页面操作菜单在平板分栏模式下的锚点偏移问题
        """.trimIndent()

        val parsedCur = AppUpdateVersion.parse(BuildConfig.VERSION_NAME)
        val previewVersion = when {
            parsedCur == null -> "3.0.1"
            parsedCur.prerelease.size >= 2 && parsedCur.prerelease.last().all { it.isDigit() } -> {
                val nextNum = (parsedCur.prerelease.last().toIntOrNull() ?: 1) + 1
                val nextPre = (parsedCur.prerelease.dropLast(1) + nextNum.toString()).joinToString(".")
                "${parsedCur.release.joinToString(".")}-$nextPre"
            }
            parsedCur.prerelease.isNotEmpty() -> parsedCur.release.joinToString(".")
            else -> {
                val parts = parsedCur.release.toMutableList()
                while (parts.size < 3) parts.add(java.math.BigInteger.ZERO)
                parts[parts.lastIndex] = parts.last().add(java.math.BigInteger.ONE)
                parts.joinToString(".")
            }
        }
        val previewTotalBytes = 38_400_000L
        val now = System.currentTimeMillis()
        val baseState = AppUpdateState(
            currentVersion = BuildConfig.VERSION_NAME,
            channel = InstallChannel.DIRECT_APK,
            installerPackage = null,
            storeDisplayName = null,
            latestVersion = previewVersion,
            latestTag = "v$previewVersion",
            releaseDate = "2026-12-14T09:00:00Z",
            releaseNotes = sampleNotes,
            releasePageUrl = GitHubReleaseFeed.releasePageUrl("v$previewVersion"),
            apkUrl = GitHubReleaseFeed.apkDownloadUrl("v$previewVersion", previewVersion),
            expectedSha256 = "2".repeat(64),
            allowPrerelease = true,
            autoDownload = true,
            ignoredVersion = null,
            lastCheckedAtMs = now,
        )

        val previewState = when (key) {
            "available" -> baseState.copy(
                status = AppUpdateStatus.AVAILABLE,
                autoDownload = false,
            )
            "package_unavailable" -> baseState.copy(
                status = AppUpdateStatus.PACKAGE_UNAVAILABLE,
                apkUrl = null,
                expectedSha256 = null,
            )
            "downloading" -> baseState.copy(
                status = AppUpdateStatus.DOWNLOADING,
                downloadedBytes = 24_576_000L,
                totalBytes = previewTotalBytes,
                bytesPerSecond = 4_194_304L,
            )
            "verifying" -> baseState.copy(
                status = AppUpdateStatus.VERIFYING,
                downloadedBytes = previewTotalBytes,
                totalBytes = previewTotalBytes,
            )
            "ready" -> baseState.copy(
                status = AppUpdateStatus.READY,
                downloadedApkPath = AppUpdateManager.apkFileForVersion(app, previewVersion).absolutePath,
                downloadedBytes = previewTotalBytes,
                totalBytes = previewTotalBytes,
            )
            "permission" -> baseState.copy(
                status = AppUpdateStatus.READY,
                downloadedApkPath = AppUpdateManager.apkFileForVersion(app, previewVersion).absolutePath,
                downloadedBytes = previewTotalBytes,
                totalBytes = previewTotalBytes,
                awaitingInstallPermission = true,
            )
            "error" -> baseState.copy(
                status = AppUpdateStatus.ERROR,
                errorMessage = "下载安装包中断，请检查网络连接后重试。",
            )
            "store" -> baseState.copy(
                channel = InstallChannel.APP_STORE,
                installerPackage = "com.android.vending",
                storeDisplayName = "Google Play",
                storeWebUrlTemplate = "https://play.google.com/store/apps/details?id=%s",
                status = AppUpdateStatus.AVAILABLE,
                apkUrl = null,
                expectedSha256 = null,
            )
            else -> return
        }
        appUpdateController.resetForDebugPreview(previewState)

        val keepHostScreenVisible = demoScreen in setOf("drawer", "sidebar", "settings", "settings_about")
        updateSheetOpen = !keepHostScreenVisible
    }

    companion object {
        private const val TAG = "AAv3State"
        private const val PREF_LAN_ONLY_MODE = "lan_only_mode"
        private const val LAN_ONLY_CACHE_SCOPE = "__lan__"
        private const val PREF_UPDATE_ALLOW_PRERELEASE = "update_allow_prerelease"
        private const val PREF_UPDATE_AUTO_DOWNLOAD = "update_auto_download"
        private const val PREF_UPDATE_IGNORED_VERSION = "update_ignored_version"
        private const val PREF_UPDATE_LAST_CHECKED_MS = "update_last_checked_ms"
        private const val UPDATE_INITIAL_CHECK_DELAY_MS = 15_000L
        private const val UPDATE_PERIODIC_CHECK_INTERVAL_MS = 4L * 60L * 60L * 1000L
        const val NORMAL_DOWNGRADE_BLOCKED_MSG = "此设备已切换为标准保护，但本机仍要求端到端加密连接。"
        private const val SLICE_PERSIST_DEBOUNCE_MS = 600L
        private const val HEALTHY_WATCH_RESET_MS = 10_000L
        private const val FOREGROUND_RESYNC_THRESHOLD_MS = 5_000L
        private const val SYNC_SETTLE_CLEAR_DELAY_MS = 50L
        private const val BACKGROUND_IDLE_CLOSE_DELAY_MS = 30_000L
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
