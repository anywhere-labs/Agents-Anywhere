package dev.agentsanywhere.v3

import android.app.Application
import android.content.Context
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.bridge.AppBridgeCoordinator
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.AppChannelConfig
import dev.agentsanywhere.v3.core.aap.AapAgentDescriptor
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapCommand
import dev.agentsanywhere.v3.core.aap.AapInspectContextResponse
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapLoadState
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSelectionUpdate
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.FsListResponse
import dev.agentsanywhere.v3.core.generated.FsMkdirResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.HelpCenterUrls
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInviteLinkParser
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.auth.resolveUserAvatarUrl
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.composer.AapChecklistLogic
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.anywherelabs.uikit.MenuRequest
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.HiddenDeviceItems
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SessionTitles
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarSections
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.lan.LanCrypto
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointProber
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanHttpClient
import dev.agentsanywhere.v3.core.lan.LanPairingCoordinator
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.push.AuthSessionPushRegistrar
import dev.agentsanywhere.v3.core.push.LiveUpdatePhase
import dev.agentsanywhere.v3.core.push.LiveUpdatePlanner
import dev.agentsanywhere.v3.core.push.LiveUpdateProgressSnapshot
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
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.BackgroundKeepAlivePolicy
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.DeviceProjectMutationCoordinator
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.KeepAliveDecision
import dev.agentsanywhere.v3.core.sync.KeepAliveSnapshot
import dev.agentsanywhere.v3.core.sync.ProjectDeviceLifecycleToken
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationCoordinator
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageEntry
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.update.ApkSignatureVerdict
import dev.agentsanywhere.v3.core.update.AppUpdateClient
import dev.agentsanywhere.v3.core.update.AppUpdateController
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.core.update.AppUpdateStatus
import dev.agentsanywhere.v3.core.update.AppUpdateVersion
import dev.agentsanywhere.v3.core.update.GitHubReleaseFeed
import dev.agentsanywhere.v3.core.update.InstallSourceClassification
import dev.agentsanywhere.v3.data.FileCacheStore
import dev.agentsanywhere.v3.data.KeystoreSecureStore
import dev.agentsanywhere.v3.debug.DebugDemoSeeder
import dev.agentsanywhere.v3.platform.AndroidTelemetryHost
import dev.agentsanywhere.v3.platform.ApkVerificationResult
import dev.agentsanywhere.v3.platform.AppUpdateManager
import dev.agentsanywhere.v3.platform.CustomTabsLauncher
import dev.agentsanywhere.v3.security.AppStateDeviceTrustHost
import dev.agentsanywhere.v3.security.DeviceTrustAndShareController
import dev.agentsanywhere.v3.session.AppStateConversationActionHost
import dev.agentsanywhere.v3.session.AppStateConversationRuntimeHost
import dev.agentsanywhere.v3.session.ConversationActionExecutor
import dev.agentsanywhere.v3.session.ConversationRuntimeController
import dev.agentsanywhere.v3.sync.AppStateWorkspaceSyncHost
import dev.agentsanywhere.v3.sync.SidebarProjectionController
import dev.agentsanywhere.v3.sync.WorkspaceSyncController
import dev.agentsanywhere.v3.topology.AppStateLanTopologyHost
import dev.agentsanywhere.v3.topology.DeviceTopologyCoordinator
import dev.agentsanywhere.v3.topology.LanTopologyController
import dev.agentsanywhere.v3.topology.ScopedLanDeviceRouteResolver
import java.io.File
import dev.agentsanywhere.v3.push.AndroidJPushTokenProvider
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import dev.agentsanywhere.v3.push.LiveUpdateManager
import dev.agentsanywhere.v3.push.NotificationPrefsStore
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import dev.agentsanywhere.v3.push.PushRuntimeSnapshot
import io.github.t4wefan.meshcall.CallOptions
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import java.util.concurrent.ConcurrentHashMap

/**
 * Application-wide reactive coordinator uniting `:core` protocols with Jetpack Compose,
 * single persistent WebView, live per-device `watch_sessions`, unified hide/recovery,
 * Plan A ApprovalDock, 120Hz Composer + QueuedMessageBar, and Live Updates.
 */
@Stable
class AppState(
    internal val app: Application,
    val webPool: WebViewPool,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val defaultDispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    /** Root `cordis-lite` lifecycle tree: `appScope -> accountScope -> conversationScope`. */
    val appScope: Scope = Scope.root(
        name = "app",
        dispatcher = mainDispatcher,
        onError = { err, ctx -> Log.w(TAG, "Scope cleanup error ($ctx): ${err.message}", err) },
    )
    val scope: CoroutineScope
        get() = appScope.coroutineScope
    private val ioScopeContainer: Scope = appScope.fork("io", dispatcher = ioDispatcher)
    private val ioScope: CoroutineScope
        get() = ioScopeContainer.coroutineScope
    private val bridgeScopeContainer: Scope = appScope.fork("bridge", dispatcher = defaultDispatcher)
    internal val bridgeScope: CoroutineScope
        get() = bridgeScopeContainer.coroutineScope

    /** Active workspace/account lifecycle scope; atomically disposed on sign-out, account switch, or LAN mode exit. */
    @Volatile
    var accountScope: Scope = appScope.fork("account:signed_out")
        private set

    /** Active conversation lifecycle scope (child of [accountScope]), owned by [conversationRuntime]. */
    val conversationScope: Scope?
        get() = conversationRuntime.conversationScope

    private var cacheHydrationJob: Job? = null

    val secureStore = KeystoreSecureStore(app)
    val identityStore = ClientIdentityStore(secureStore)
    val auth = AuthSession(secureStore)
    val liveUpdates = LiveUpdateManager(app)

    internal val prefs = app.getSharedPreferences("aa.v3.prefs", Context.MODE_PRIVATE)
    val telemetry = AndroidTelemetryHost(
        app = app,
        serverUrlProvider = { if (debugDemoActive) null else auth.serverUrl },
        prefs = prefs,
    )
    private val jpushProvider = AndroidJPushTokenProvider(app)

    private var accountCacheStore = FileCacheStore(app, auth.accountScopeKey())
    var trustStore: TrustStore = TrustStore(secureStore, auth.accountScopeKey())
        internal set
    @Volatile
    var cache: LocalCache = LocalCache(accountCacheStore)
        private set
    private val detachedUsageScopeContainer: Scope = appScope.fork("usage", dispatcher = ioDispatcher)
    private val detachedUsageScope: CoroutineScope
        get() = detachedUsageScopeContainer.coroutineScope
    var subscriptionUsageStore: SubscriptionUsageStore = createSubscriptionUsageStore(accountCacheStore)
        private set
    private var subscriptionUsageObserverJob: Job? = null

    val control = ControlPlaneClient(auth)
    val lanPeerStore = LanPeerStore(secureStore)
    val lanHttpClient = LanHttpClient()
    val lanProber = LanEndpointProber(lanHttpClient)
    private val lanMeshHttpClient = LanHttpClient.defaultDirectMeshOkHttpClient()
    val lanPairingCoordinator = LanPairingCoordinator(lanHttpClient, lanProber, identityStore)

    private val lanTopology: LanTopologyController = LanTopologyController(AppStateLanTopologyHost(this))
    private val deviceTopology: DeviceTopologyCoordinator = DeviceTopologyCoordinator(this, ioDispatcher)
    private val deviceTrust: DeviceTrustAndShareController = DeviceTrustAndShareController(
        host = AppStateDeviceTrustHost(this),
        ioDispatcher = ioDispatcher,
    )
    private val workspaceSync: WorkspaceSyncController = WorkspaceSyncController(
        host = AppStateWorkspaceSyncHost(this, ioDispatcher),
        ioDispatcher = ioDispatcher,
    )
    private val sidebarProjection: SidebarProjectionController = SidebarProjectionController(this)
    private val bridgeCoordinator: AppBridgeCoordinator = AppBridgeCoordinator(this, ioDispatcher)

    private fun currentUserDisplayName(): String? =
        auth.currentUser?.displayName?.trim()?.takeIf { it.isNotEmpty() } ?: auth.currentUser?.label

    private fun createDeviceTunnelPool(
        targetTrustStore: TrustStore,
        boundAccountScope: Scope,
    ): DeviceTunnelPool = DeviceTunnelPool(
        issuer = control,
        trustStore = targetTrustStore,
        identityStore = identityStore,
        userDisplayNameProvider = ::currentUserDisplayName,
        lanRouteResolver = ScopedLanDeviceRouteResolver(
            boundAccountScope = boundAccountScope,
            resolveRoute = lanTopology::resolveRoute,
            currentPeerScope = lanTopology::currentPeerScope,
            onConnected = { peerId, endpoint, latencyMs, hello, opened, expectedScope ->
                lanTopology.handleDirectLanConnected(
                    peerDeviceId = peerId,
                    winningEndpoint = endpoint,
                    latencyMs = latencyMs,
                    hello = hello,
                    opened = opened,
                    expectedScope = expectedScope,
                )
            },
            onFailed = { peerId, err, revoked, expectedScope ->
                lanTopology.handleDirectLanFailed(
                    peerDeviceId = peerId,
                    err = err,
                    revoked = revoked,
                    expectedScope = expectedScope,
                )
            },
        ),
        lanHttpClient = lanHttpClient,
        lanProber = lanProber,
        lanMeshHttpClient = lanMeshHttpClient,
        onConnectionResult = { conn, outcome, latencyMs, err ->
            if (!debugDemoActive) {
                telemetry.recordConnectionResult(conn, outcome, latencyMs, err)
            }
        },
    )

    @Volatile
    var tunnelPool: DeviceTunnelPool = createDeviceTunnelPool(trustStore, accountScope)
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
    var authState by mutableStateOf<AuthState>(auth.state.value); internal set
    var lanOnlyMode by mutableStateOf(prefs.getBoolean(PREF_LAN_ONLY_MODE, false)); internal set
    val isSignedInCloud: Boolean get() = authState is AuthState.SignedIn
    val canEnterWorkspace: Boolean get() = isSignedInCloud || lanOnlyMode
    var cloudDevices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList()); internal set
    var lanDirectPeers by mutableStateOf<List<LanPeerRecord>>(lanPeerStore.all()); internal set
    var lanRuntimeById by mutableStateOf<Map<String, LanPeerRuntimeState>>(emptyMap()); internal set
    var lanRelayedByHost by mutableStateOf<Map<String, List<LanRelayedPeerEntry>>>(emptyMap()); internal set
    var cloudRelayedByHost by mutableStateOf<Map<String, List<LanRelayedPeerEntry>>>(emptyMap()); internal set
    var lanRelayedPeers by mutableStateOf<List<LanRelayedPeerEntry>>(emptyList()); internal set
    var devices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList()); internal set
    var devicesLoaded by mutableStateOf(false); internal set
    var devicesError by mutableStateOf<String?>(null); internal set
    var deviceInfoById by mutableStateOf<Map<String, CachedDeviceInfoState>>(emptyMap()); internal set
    var deviceUsageSupportedAgents by mutableStateOf<Map<String, Set<String>>>(emptyMap()); internal set
    var deviceAgentMetadataLoaded by mutableStateOf<Set<String>>(emptySet()); internal set
    var sharedDeviceColors by mutableStateOf<Map<String, String>>(emptyMap()); internal set
    var subscriptionUsageRevision by mutableIntStateOf(0); private set
    var trustStoreRevision by mutableIntStateOf(0); internal set
    var encryptedConnectionErrorByDevice by mutableStateOf<Map<String, String>>(emptyMap()); internal set
    var dismissedNormalFallbackIds by mutableStateOf<Set<String>>(emptySet()); internal set
    var manualNormalFallbackDeviceId by mutableStateOf<String?>(null); internal set
    var confirmingNormalFallback by mutableStateOf(false); internal set
    var unpairConfirmDeviceId by mutableStateOf<String?>(null); internal set
    var unpairingDevice by mutableStateOf(false); internal set
    var mergeState by mutableStateOf(SessionMerge.createState()); internal set
    internal val projectsStore = DeviceProjectsStore(DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE)
    internal val projectMutations = DeviceProjectMutationCoordinator(
        store = projectsStore,
        currentAccountScope = { currentProjectAccountScope() },
        isDevicePresent = { devId -> devices.any { it.id == devId } },
        onSnapshotChanged = { snapshot -> projectsByDevice = snapshot },
    )
    internal val sessionMetaMutations = SessionMetaMutationCoordinator(
        captureLifecycle = { devId -> projectMutations.captureLifecycle(devId) },
        isLifecycleCurrent = { lifecycle -> projectMutations.isLifecycleCurrent(lifecycle) },
        getMergeState = { mergeState },
        setMergeState = { next -> mergeState = next },
        activeConversationTarget = { destination.asSessionTargetKey() },
        getActiveSession = { activeSession },
        setActiveSession = { next -> activeSession = next },
        onSliceMutated = { devId -> scheduleSlicePersist(devId) },
    )
    var projectsByDevice by mutableStateOf<Map<String, List<SidebarProjectInput>>>(emptyMap()); internal set
    var sortModeByDevice by mutableStateOf<Map<String, SessionSortMode>>(emptyMap()); internal set
    var destination by mutableStateOf<PrimaryDestination>(PrimaryDestination.NewSession()); internal set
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
    var mainHasActiveTerminals by mutableStateOf(false); internal set
    var sheetHasActiveTerminals by mutableStateOf(false); internal set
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
    var activeSession by mutableStateOf<AapSession?>(null); internal set
    var activeLoadState by mutableStateOf<AapLoadState?>(null); internal set
    var activeInteractions by mutableStateOf<List<AapInteraction>>(emptyList()); internal set
    var activeQueued by mutableStateOf<List<AapQueuedMessage>>(emptyList()); internal set
    var activeSlots by mutableStateOf<List<AapSlotSummary>>(emptyList()); internal set
    var activeSnapshotRaw by mutableStateOf<JsonElement?>(null); internal set
    var activeToolItems by mutableStateOf<Map<String, JsonElement>>(emptyMap()); internal set
    var activeTodoEntries by mutableStateOf<List<AapChecklistEntry>?>(null); internal set
    var activeTodoLoading by mutableStateOf(false); internal set
    var activeTodoError by mutableStateOf<String?>(null); internal set
    var activeConversationStale by mutableStateOf(false); internal set
    var activeConversationSyncPhase by mutableStateOf<ConversationSyncPhase>(ConversationSyncPhase.Live); internal set
    var debugSyncPhaseOverride by mutableStateOf<ConversationSyncPhase?>(null); internal set
    var activeConversationErrorBanner by mutableStateOf<String?>(null)
    internal var activeHasMore: Boolean = false
    var isSendingMessage by mutableStateOf(false); internal set
    var isUploadingAttachment by mutableStateOf(false); internal set
    var isContinuingWithProvider by mutableStateOf(false); internal set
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
    var debugLanConnectInitialMode by mutableStateOf<String?>(null); internal set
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
    var debugDemoActive by mutableStateOf(false); internal set
    var debugForceScrollToBottom by mutableStateOf(false); internal set
    var debugTodoExpanded by mutableStateOf(false); internal set
    var debugSettingsInitialAbout by mutableStateOf(false); internal set
    var debugSettingsInitialPage by mutableStateOf<String?>(null); internal set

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
    internal val appUpdateController: AppUpdateController = AppUpdateController(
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

    private var backgroundIdleCloseJob: Job? = null
    private var keepAliveGraceStopJob: Job? = null
    internal val activatedEncryptedDevices = ConcurrentHashMap.newKeySet<String>()
    internal val manualInterrupts = ManualInterruptTracker()
    internal val watchNotificationTracker = SessionWatchNotificationTracker()
    private val liveSessionProgressByKey = ConcurrentHashMap<String, LiveUpdateProgressSnapshot>()
    private val sessionLastOpenedAtByKey = ConcurrentHashMap<String, Double>()
    private var pushPrefSyncedScopeKey: String? = null
    private var backgroundedAtMs: Long? = null
    internal var activeAccountScopeKey: String? = null
    private var lastProfileSyncAccountKey: String? = null
    private var lastProfileSyncAtMs: Long = 0L
    private var probedWebOriginServerUrl: String? = null
    var serverWebOrigin by mutableStateOf<String?>(null); private set
    @Volatile internal var isAppForegrounded = true
    @Volatile private var hasEnteredBackground = false

    private val conversationRuntime: ConversationRuntimeController = ConversationRuntimeController(
        host = AppStateConversationRuntimeHost(this),
        defaultDispatcher = defaultDispatcher,
    )

    private val conversationActions: ConversationActionExecutor = ConversationActionExecutor(
        host = AppStateConversationActionHost(this, ioDispatcher),
        runtime = conversationRuntime,
    )

    private val debugDemoSeeder: DebugDemoSeeder = DebugDemoSeeder(app, this)

    private fun launchInAccountScope(
        targetScope: Scope = accountScope,
        dispatcher: CoroutineDispatcher? = null,
        block: suspend CoroutineScope.() -> Unit,
    ): Job? {
        if (targetScope.isDisposed) return null
        return try {
            if (dispatcher != null) targetScope.launch(dispatcher, block)
            else targetScope.launch(block)
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    /**
     * Atomically tears down the previous [accountScope] (cascading cancellation to any active
     * `conversationScope`, per-peer `lanPeerScope`s, `sasPairingScope`, watchers, timers,
     * bridge streams, and prior `tunnelPool`) and forks a fresh live child scope under [appScope].
     */
    internal fun resetAccountScope(scopeKey: String): Scope {
        conversationRuntime.stopWatch(clearState = true)
        lanTopology.disposeAllPeerScopes()
        deviceTrust.onAccountScopeReset()
        workspaceSync.onAccountScopeReset()
        bridgeCoordinator.onAccountScopeReset()
        val previous = accountScope
        previous.disposeAsync()
        cacheHydrationJob = null
        backgroundIdleCloseJob = null
        keepAliveGraceStopJob = null
        subscriptionUsageObserverJob = null
        isSendingMessage = false
        isUploadingAttachment = false
        isContinuingWithProvider = false
        val next = appScope.fork("account:$scopeKey")
        accountScope = next
        return next
    }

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
        launchInAccountScope {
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
        val initialPool = tunnelPool
        accountScope.effect { withContext(ioDispatcher) { initialPool.closeAll() } }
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
        appScope.launch {
            auth.state.collect { next ->
                if (!debugDemoActive) {
                    authState = next
                    onAuthStateChanged(next)
                }
            }
        }
        appScope.launch {
            pushCoordinator.state.collect { pushState = it }
        }
    }

    private fun wireDeviceFileReader() = bridgeCoordinator.wireDeviceFileReader()

    private fun onAuthStateChanged(next: AuthState) {
        when (next) {
            AuthState.SignedOut -> {
                activeAccountScopeKey = null
                probedWebOriginServerUrl = null
                serverWebOrigin = null
                keepAliveTimedOut = false
                mainHasActiveTerminals = false
                sheetHasActiveTerminals = false
                LiveKeepAliveService.stop(app)
                // Single-stroke teardown: cancels conversationScope, per-device scopes, SAS polls, timers,
                // bridge streams, revocation listener, and closes prior tunnelPool.
                resetAccountScope("signed_out")
                bridgeCoordinator.cancelAllActiveStreams()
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
                manualInterrupts.clearAll()
                watchNotificationTracker.clearAll()
                liveSessionProgressByKey.clear()
                pushPrefSyncedScopeKey = null
                notifySharedActivity = false
                notificationPrefsSaving = false
                lanTopology.clearCloudLanListUnsupported()
                trustStoreRevision += 1
                mergeState = SessionMerge.createState()
                destination = PrimaryDestination.NewSession()
                liveUpdates.dismiss()
                publishPushRuntimeSnapshot()
                appScope.launch {
                    if (!auth.isSignedIn) {
                        withContext(ioDispatcher) { control.close() }
                    }
                }
                if (lanOnlyMode) {
                    activateLanOnlyWorkspaceScope()
                } else {
                    recomputeUnifiedDevices(notifyWebViews = false)
                }
            }
            is AuthState.SignedIn -> {
                val accountKey = auth.accountScopeKey()
                // Token refreshes & profile updates re-emit `AuthState.SignedIn` for the SAME account:
                // NEVER tear down active `accountScope` / control watch / `tunnelPool` / watchers mid-flight!
                if (activeAccountScopeKey == accountKey) {
                    return
                }
                if (lanOnlyMode) {
                    lanOnlyMode = false
                    prefs.edit().putBoolean(PREF_LAN_ONLY_MODE, false).apply()
                }
                activeAccountScopeKey = accountKey
                val nextAccountScope = resetAccountScope(accountKey)
                bridgeCoordinator.cancelAllActiveStreams()
                accountCacheStore = FileCacheStore(app, accountKey)
                trustStore = TrustStore(secureStore, accountKey)
                cache = LocalCache(accountCacheStore)
                val newTunnelPool = createDeviceTunnelPool(trustStore, nextAccountScope)
                tunnelPool = newTunnelPool
                nextAccountScope.effect { withContext(ioDispatcher) { newTunnelPool.closeAll() } }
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
                sharedDeviceColors = loadSharedDeviceColors(accountKey)
                projectsStore.switchAccount(accountKey)
                projectsByDevice = projectsStore.snapshotMap()
                sessionMetaMutations.resetAll()
                sortModeByDevice = emptyMap()
                encryptedConnectionErrorByDevice = emptyMap()
                dismissedNormalFallbackIds = emptySet()
                manualNormalFallbackDeviceId = null
                unpairConfirmDeviceId = null
                activatedEncryptedDevices.clear()
                manualInterrupts.clearAll()
                watchNotificationTracker.clearAll()
                liveSessionProgressByKey.clear()
                pushPrefSyncedScopeKey = null
                applyLocalNotificationPreferences(NotificationPrefsStore.load(prefs, accountKey))
                notificationPrefsSaving = false
                lanTopology.clearCloudLanListUnsupported()
                trustStoreRevision += 1
                wireMainBridge()

                lanDirectPeers = emptyList()
                lanRelayedByHost = emptyMap()
                cloudRelayedByHost = emptyMap()
                lanRuntimeById = emptyMap()
                val targetScopeKey = accountKey
                val targetCache = cache
                val targetTrustStore = trustStore
                cacheHydrationJob = launchInAccountScope(nextAccountScope) {
                    val (localE2eeIds, cachedDevices, slices) = withContext(ioDispatcher) {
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
                    if (nextAccountScope.isDisposed || activeAccountScopeKey != targetScopeKey) return@launchInAccountScope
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

    internal fun activateLanOnlyWorkspaceScope() {
        val nextAccountScope = resetAccountScope(LAN_ONLY_CACHE_SCOPE)
        activeAccountScopeKey = LAN_ONLY_CACHE_SCOPE
        projectsStore.switchAccount(LAN_ONLY_CACHE_SCOPE)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.resetAll()
        accountCacheStore = FileCacheStore(app, LAN_ONLY_CACHE_SCOPE)
        trustStore = TrustStore(secureStore, LAN_ONLY_CACHE_SCOPE)
        cache = LocalCache(accountCacheStore).also { it.purgeLegacySnapshots() }
        val newTunnelPool = createDeviceTunnelPool(trustStore, nextAccountScope)
        tunnelPool = newTunnelPool
        nextAccountScope.effect { withContext(ioDispatcher) { newTunnelPool.closeAll() } }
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

    private fun wireMainBridge() = bridgeCoordinator.wireMainBridge()

    fun acquireSheetBridge(): NativeWebViewBridge = bridgeCoordinator.acquireSheetBridge()

    fun closePanelSheet() = bridgeCoordinator.closePanelSheet()

    fun closeComplexWebSheet() = bridgeCoordinator.closeComplexWebSheet()

    fun closeDeviceSettingsSheet() = bridgeCoordinator.closeDeviceSettingsSheet()

    fun releaseSettingsSheetBridgeIfIdle() = bridgeCoordinator.releaseSettingsSheetBridgeIfIdle()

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

    internal fun evaluateBackgroundKeepAlive() {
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
                    keepAliveGraceStopJob = launchInAccountScope {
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
        backgroundIdleCloseJob = launchInAccountScope {
            delay(BACKGROUND_IDLE_CLOSE_DELAY_MS)
            if (isAppForegrounded || debugDemoActive) return@launchInAccountScope
            if (BackgroundKeepAlivePolicy.shouldKeepSocketsAliveInBackground(currentKeepAliveSnapshot())) return@launchInAccountScope
            closeBackgroundSocketsNow()
        }
    }

    private suspend fun closeBackgroundSocketsNow() {
        cancelAllDeviceWatchers()
        conversationRuntime.stopWatch(clearState = false)
        workspaceSync.stopControlPlaneWatch()
        bridgeCoordinator.cancelAllActiveStreams()
        val targetPool = tunnelPool
        withContext(ioDispatcher) {
            control.close()
            targetPool.closeAll()
        }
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
        launchInAccountScope {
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
        launchInAccountScope {
            recoverConnections(forceWatcherRestart = true, awayDurationMs = 0L)
        }
    }

    private suspend fun recoverConnections(forceWatcherRestart: Boolean, awayDurationMs: Long) {
        val (alive, pruned) = coroutineScope {
            val controlTask = async { if (isSignedInCloud) control.checkConnection(4_000L) else true }
            val tunnelsTask = async { tunnelPool.checkAllConnections(4_000L) }
            controlTask.await() to tunnelsTask.await()
        }
        if (isSignedInCloud && (!alive || !workspaceSync.isControlWatchActive || devicesError != null)) {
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
        workspaceSync.stopDeviceSettingsWatchersOnly()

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
        workspaceSync.stopAllWatchLoopsForBackground()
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
    // Delegates cleanly to `LanTopologyController` (owns per-peer `lanPeerScope`s and route table).

    fun isLanDirectDevice(deviceId: String): Boolean = lanTopology.isLanDirectDevice(deviceId)

    fun isLanRelayedDevice(deviceId: String): Boolean = lanTopology.isLanRelayedDevice(deviceId)

    fun isCloudRelayedLanDevice(deviceId: String): Boolean = lanTopology.isCloudRelayedLanDevice(deviceId)

    fun isLanDevice(deviceId: String): Boolean = lanTopology.isLanDevice(deviceId)

    /** True for direct LAN or local 1-hop LAN relayed devices (never routed through cloud servers). */
    fun isLocalLanDevice(deviceId: String): Boolean = lanTopology.isLocalLanDevice(deviceId)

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

    fun lanDeviceMeta(deviceId: String): LanDeviceMeta? = lanTopology.lanDeviceMeta(deviceId)

    /** Single primary direct LAN computer in signed-out LAN-only mode (`docs/v3/lan-mode-spec.md`). */
    val primaryLanHost: LanPeerRecord?
        get() = lanTopology.primaryLanHost

    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) =
        lanTopology.openAddLanDeviceSheet(initialUri, fromSignIn)

    fun closeAddLanDeviceSheet() = lanTopology.closeAddLanDeviceSheet()

    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) = lanTopology.enterLanOnlyMode(openAddIfEmpty)

    /** Disconnects the active single primary LAN host, clears its local connection/tunnel state, and returns to SignInScreen. */
    fun disconnectLanAndReturnToSignIn() = lanTopology.disconnectLanAndReturnToSignIn()

    fun exitLanOnlyModeToSignIn() = lanTopology.disconnectLanAndReturnToSignIn()

    suspend fun completeLanPeerPaired(
        record: LanPeerRecord,
        endpoint: LanEndpoint,
        hello: LanHelloPayload,
        activateImmediately: Boolean = false,
    ): String? = lanTopology.completeLanPeerPaired(record, endpoint, hello, activateImmediately)

    fun enterPairedLanWorkspace(deviceId: String? = null) = lanTopology.enterPairedLanWorkspace(deviceId)

    fun reconnectLanPeer(deviceId: String) = lanTopology.reconnectLanPeer(deviceId)

    fun removeLanPeer(deviceId: String) = lanTopology.removeLanPeer(deviceId)

    fun connectAllLanDirectPeers(forceRefresh: Boolean = false) = lanTopology.connectAllLanDirectPeers(forceRefresh)

    fun connectLanDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) =
        lanTopology.connectLanDirectPeer(peerDeviceId, forceRefresh)

    internal fun handleDirectLanFailedFromTrust(
        peerDeviceId: String,
        err: Throwable,
        revoked: Boolean,
        expectedScope: Scope?,
    ) = lanTopology.handleDirectLanFailed(peerDeviceId, err, revoked, expectedScope)

    suspend fun refreshLanJumpPeers(hostDeviceId: String) = lanTopology.refreshLanJumpPeers(hostDeviceId)

    suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null) =
        lanTopology.refreshCloudRelayedPeers(hostDeviceId)

    internal fun recomputeUnifiedDevices(notifyWebViews: Boolean) =
        lanTopology.recomputeUnifiedDevices(notifyWebViews)

    internal fun clearCloudLanListUnsupported(deviceId: String? = null) =
        lanTopology.clearCloudLanListUnsupported(deviceId)

    internal fun notifyConversationDeviceWentOffline(deviceId: String) =
        conversationRuntime.onDeviceWentOffline(deviceId)

    fun isDevicePaired(deviceId: String): Boolean = deviceTopology.isDevicePaired(deviceId)

    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean = deviceTopology.isSharedDevice(device)

    fun isSharedDevice(deviceId: String): Boolean = deviceTopology.isSharedDevice(deviceId)

    /** True when the remote device is treated as cloud E2EE-protected in UI (LAN devices have their own Wi-Fi identity). */
    fun isRemoteEncryptedDevice(device: ListDevicesResponseDeviceRecord): Boolean =
        deviceTopology.isRemoteEncryptedDevice(device)

    /** True when the device stays isolated under "Work Devices" (shared OR cloud remote E2EE) and drills into Pane 2. */
    fun isIsolatedSidebarDevice(device: ListDevicesResponseDeviceRecord): Boolean =
        deviceTopology.isIsolatedSidebarDevice(device)

    /**
     * Resolves the effective device color token for rendering:
     * collaborator local preference overrides server color on shared devices.
     */
    fun resolveDeviceColor(deviceId: String): String? = deviceTopology.resolveDeviceColor(deviceId)

    fun setLocalSharedDeviceColor(deviceId: String, color: String?) =
        deviceTopology.setLocalSharedDeviceColor(deviceId, color)

    private fun loadSharedDeviceColors(scopeKey: String): Map<String, String> =
        deviceTopology.loadSharedDeviceColors(scopeKey)

    /** True when a locally pinned E2EE device now reports `mode_hint == "normal"` (Scenario 2 anti-downgrade block). */
    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean =
        deviceTopology.isDeviceNormalDowngraded(device)

    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean =
        deviceTopology.isDeviceAccessible(device)

    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean =
        deviceTopology.isDeviceDowngraded(device)

    /**
     * Unified device display name fallback order (PR #1046):
     * `settings.device_name` -> control-plane `device.name` -> `status.device_name` -> cleaned `hostname` -> `device_id`.
     */
    fun resolveDeviceName(deviceId: String): String = deviceTopology.resolveDeviceName(deviceId)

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

    private fun startControlPlaneSync() = workspaceSync.startControlPlaneSync()

    internal fun applyDeviceEvent(ev: WatchDevicesEvent) = deviceTopology.applyDeviceEvent(ev)

    internal fun applyDevicesSnapshot(nextList: List<ListDevicesResponseDeviceRecord>) =
        deviceTopology.applyDevicesSnapshot(nextList)

    internal fun applyDeviceUpsert(nextDev: ListDevicesResponseDeviceRecord) =
        deviceTopology.applyDeviceUpsert(nextDev)

    internal fun applyDeviceRemoved(deviceId: String) = deviceTopology.applyDeviceRemoved(deviceId)

    internal fun cleanupRemovedDevice(deviceId: String) = deviceTopology.cleanupRemovedDevice(deviceId)

    internal fun disposeDeviceScope(deviceId: String, clearUnsupported: Boolean = false) =
        workspaceSync.disposeDeviceScope(deviceId, clearUnsupported = clearUnsupported)

    internal fun clearDeviceWatchUnsupported(deviceId: String? = null) =
        workspaceSync.clearDeviceWatchUnsupported(deviceId)

    internal fun cancelAllDeviceWatchers() = workspaceSync.disposeAllDeviceScopes()

    internal fun restartWatchersForDevice(deviceId: String) = workspaceSync.restartWatchersForDevice(deviceId)

    internal fun syncDeviceWatchers(forceRebuild: Boolean) = workspaceSync.syncDeviceWatchers(forceRebuild)

    /**
     * Subscribes to `aa.v3.Agents/watch` for [deviceId] (used by `NewSessionScreen` for live available agents).
     * Gracefully exits on older Connectors returning `method_not_found`.
     */
    suspend fun watchAgentsForDevice(
        deviceId: String,
        onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit,
    ) = workspaceSync.watchAgentsForDevice(deviceId, onAgentsUpdated)

    /** Updates device name and/or color (passing `hasColor = true, color = null` clears color) with optimistic sync. */
    suspend fun updateDeviceAppearance(
        deviceId: String,
        name: String? = null,
        hasColor: Boolean = false,
        color: String? = null,
    ) = workspaceSync.updateDeviceAppearance(deviceId, name, hasColor, color)

    suspend fun refreshDeviceTelemetryInfo(deviceId: String) =
        workspaceSync.refreshDeviceTelemetryInfo(deviceId)

    suspend fun updateDeviceTelemetry(deviceId: String, enabled: Boolean) =
        workspaceSync.updateDeviceTelemetry(deviceId, enabled)

    internal fun scheduleDevicesPersist(snapshot: List<ListDevicesResponseDeviceRecord>) =
        workspaceSync.scheduleDevicesPersist(snapshot)

    internal fun removeSessionSliceAsync(deviceId: String) {
        val targetCache = cache
        ioScope.launch { targetCache.removeSessionSlice(deviceId) }
    }

    internal fun updateTrustNameHintAsync(deviceId: String, name: String?) {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val targetTrust = trustStore
        val existing = targetTrust.record(deviceId) ?: return
        if (existing.deviceNameHint == trimmed) return
        scope.launch {
            val updated = withContext(ioDispatcher) { targetTrust.updateNameHint(deviceId, trimmed) }
            if (updated && trustStore === targetTrust) {
                trustStoreRevision += 1
            }
        }
    }

    internal fun scheduleSlicePersist(deviceId: String) = workspaceSync.scheduleSlicePersist(deviceId)

    fun refreshNow() = workspaceSync.refreshNow()

    suspend fun refreshAllSessions() = workspaceSync.refreshAllSessions()

    internal fun refreshAllDeviceProjects() = workspaceSync.refreshAllDeviceProjects()

    internal fun currentProjectAccountScope(): String =
        activeAccountScopeKey
            ?: if (lanOnlyMode) LAN_ONLY_CACHE_SCOPE else DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE

    suspend fun refreshDeviceProjects(deviceId: String) = workspaceSync.refreshDeviceProjects(deviceId)

    // ── SidebarTree Helpers & Unified Hide / Recovery (delegates to `SidebarProjectionController`) ──

    fun sidebarSections(
        deviceIds: List<String>,
        filterDeviceId: String = "all",
        filterAgentId: String = "all",
    ): SidebarSections = sidebarProjection.sidebarSections(deviceIds, filterDeviceId, filterAgentId)

    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems =
        sidebarProjection.hiddenItemsForDevice(deviceId)

    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) =
        sidebarProjection.hideProject(deviceId, projectId, cwd, name)

    fun restoreProject(
        deviceId: String,
        projectId: String,
        restorePinned: Boolean = false,
        lifecycle: ProjectDeviceLifecycleToken? = null,
    ) = sidebarProjection.restoreProject(deviceId, projectId, restorePinned, lifecycle)

    fun hideSession(deviceId: String, sessionId: String) =
        sidebarProjection.hideSession(deviceId, sessionId)

    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) =
        sidebarProjection.restoreSession(deviceId, sessionId, restorePinned)

    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) =
        sidebarProjection.togglePinSession(deviceId, sessionId, pinned)

    fun renameSession(deviceId: String, sessionId: String, newTitle: String) =
        sidebarProjection.renameSession(deviceId, sessionId, newTitle)

    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) =
        sidebarProjection.togglePinProject(deviceId, projectId, cwd, name, pinned)

    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) =
        sidebarProjection.renameProject(deviceId, projectId, cwd, currentName, newName)

    fun createProject(deviceId: String, cwd: String, name: String? = null) =
        sidebarProjection.createProject(deviceId, cwd, name)

    fun markAllSessionsRead() = sidebarProjection.markAllSessionsRead()

    // ── Navigation & WebView Bridge Projection (delegates to `AppBridgeCoordinator`) ──

    fun devicesJsonForBridge(): JsonElement = bridgeCoordinator.devicesJsonForBridge()

    internal fun pushDevicesToActiveWebViews() = bridgeCoordinator.pushDevicesToActiveWebViews()

    internal fun refreshLiveUpdatesForDeviceChange() {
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
        val dest = PrimaryDestination.Conversation(deviceId, sessionId)
        destination = dest
        publishPushRuntimeSnapshot()
        syncLiveUpdateFromMerged()
        val wasUnread = mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == sessionId }?.unread == true
        if (wasUnread) {
            mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, unread = false)
            scheduleSlicePersist(deviceId)
            if (!debugDemoActive) {
                launchInAccountScope {
                    runCatching {
                        tunnelPool.withDeviceClient(deviceId) { it.markSessionRead(sessionId, unread = false) }
                    }
                }
            }
        }
        bridgeCoordinator.navigateMainForDestination(dest)
        if (!debugDemoActive) {
            conversationRuntime.openOrReconnect(deviceId, sessionId)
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
        val dest = PrimaryDestination.Device(deviceId, tab)
        destination = dest
        if (!debugDemoActive) {
            when (tab?.trim()?.lowercase()) {
                "terminals" -> telemetry.recordFeatureUsed("terminal")
                "files" -> telemetry.recordFeatureUsed("files")
                "previews" -> telemetry.recordFeatureUsed("port_preview")
            }
        }
        publishPushRuntimeSnapshot()
        bridgeCoordinator.navigateMainForDestination(dest, overrideEncrypted = isEncrypted, overridePaired = paired)
    }

    fun openDrive(path: String = "/") {
        if (!isSignedInCloud) return
        activeMenu = null
        drawerOpen = false
        stopConversationWatch(clearState = true)
        val dest = PrimaryDestination.Drive(path)
        destination = dest
        bridgeCoordinator.navigateMainForDestination(dest)
    }

    fun openOrches() {
        activeMenu = null
        drawerOpen = false
        stopConversationWatch(clearState = true)
        destination = PrimaryDestination.Orches
        if (!debugDemoActive) telemetry.recordFeatureUsed("orches_cloud")
        bridgeCoordinator.navigateMainForDestination(PrimaryDestination.Orches)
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

    fun panelBridgeRoute(panel: PanelSheetState): BridgeRoute =
        bridgeCoordinator.panelBridgeRoute(panel)

    internal fun replayCurrentRouteToMain() = bridgeCoordinator.replayCurrentRouteToMain()

    // ── Active Conversation AAP Streaming, 3-Stage Sync Lifecycle (`8c18f8eca`), Todo Slot Watch & Actions ──
    // Delegates cleanly to `ConversationRuntimeController` (owns `conversationScope`) & `ConversationActionExecutor`.

    internal fun stopConversationWatch(clearState: Boolean) =
        conversationRuntime.stopWatch(clearState = clearState)

    private fun prepareConversationForForegroundResume(awayDurationMs: Long) =
        conversationRuntime.prepareForForegroundResume(awayDurationMs)

    private fun handleConversationConnectivityRecovery(
        deviceId: String,
        sessionId: String,
        deviceTunnelPruned: Boolean,
        awayDurationMs: Long,
    ) = conversationRuntime.handleConnectivityRecovery(
        deviceId = deviceId,
        sessionId = sessionId,
        deviceTunnelPruned = deviceTunnelPruned,
        awayDurationMs = awayDurationMs,
    )

    fun reconnectActiveConversation(force: Boolean = true) =
        conversationRuntime.reconnectActiveConversation(force = force)

    fun applyDebugSyncPhasePreview(mode: String?) =
        conversationRuntime.applyDebugSyncPhasePreview(mode)

    fun startWatchingTodoSlot(slotId: String) =
        conversationRuntime.startWatchingTodoSlot(slotId)

    fun stopWatchingTodoSlot() =
        conversationRuntime.stopWatchingTodoSlot()

    fun toolContextFor(interaction: AapInteraction): InteractionToolContext =
        conversationRuntime.toolContextFor(interaction)

    fun sendMessage(
        text: String,
        attachments: List<LocalDraftAttachment> = emptyList(),
        delivery: String = "auto",
        restoreOnFailure: PendingRestoredDraft? = null,
    ) = conversationActions.sendMessage(
        text = text,
        attachments = attachments,
        delivery = delivery,
        restoreOnFailure = restoreOnFailure,
    )

    fun executeSlashCommand(command: AapCommand, args: String? = null) =
        conversationActions.executeSlashCommand(command, args)

    fun compactActiveContext() =
        conversationActions.compactActiveContext()

    fun forkActiveSession() =
        conversationActions.forkActiveSession()

    fun continueActiveSessionWithProvider(providerId: String, providerName: String) =
        conversationActions.continueActiveSessionWithProvider(providerId, providerName)

    fun reloadActiveSession() =
        conversationActions.reloadActiveSession()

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

    fun exportLoadedMessagesJson() =
        conversationActions.exportLoadedMessagesJson()

    suspend fun exportSessionContext(
        deviceId: String,
        sessionId: String,
        maxTurns: Int?,
        filters: ExportContextFilters,
    ): ExportSessionContextCallResult =
        conversationActions.exportSessionContext(deviceId, sessionId, maxTurns, filters)

    fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String = "text/markdown") =
        conversationActions.shareExportArtifact(artifact, mimeType)

    fun handoffContextToNewSession(artifact: SessionExportArtifact) =
        conversationActions.handoffContextToNewSession(artifact)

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

    fun interruptActiveTurn() =
        conversationActions.interruptActiveTurn()

    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null) =
        conversationActions.respondInteraction(interactionId, actionId, input)

    fun updateSelection(selectionId: String, update: AapSelectionUpdate) =
        conversationActions.updateSelection(selectionId, update)

    fun cancelQueued(queueId: String) =
        conversationActions.cancelQueued(queueId)

    fun promoteQueued(queueId: String, mode: String = "steer") =
        conversationActions.promoteQueued(queueId, mode)

    /** Recalls a queued message back into the Composer preserving BOTH text & attachments (`6a2e873cd`). */
    fun recallQueuedForEdit(queued: AapQueuedMessage) =
        conversationActions.recallQueuedForEdit(queued)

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
        subscriptionUsageObserverJob = launchInAccountScope {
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
    ) = conversationActions.createConversation(
        deviceId = deviceId,
        agentId = agentId,
        cwd = cwd,
        initialPrompt = initialPrompt,
        attachments = attachments,
        selections = selections,
    )

    // ── Multi-Task Live Updates Sync ──

    internal fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) {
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

    internal fun syncLiveUpdateFromMerged() {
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
            entriesByKey[rawKey] = LiveUpdateSessionEntry(
                deviceId = s.deviceId,
                deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: resolveDeviceName(s.deviceId),
                deviceColor = resolveDeviceColor(s.deviceId),
                sessionId = s.id,
                agentId = viewingSession?.agent?.id ?: s.agent,
                agentName = cached?.agentName ?: viewingSession?.agent?.title,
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
                        deviceId = activeConv.deviceId,
                        deviceName = dev?.name?.trim()?.takeIf { it.isNotEmpty() } ?: resolveDeviceName(activeConv.deviceId),
                        deviceColor = resolveDeviceColor(activeConv.deviceId),
                        sessionId = activeConv.sessionId,
                        agentId = liveActive.agent.id,
                        agentName = cached?.agentName ?: liveActive.agent.title,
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

    // ── Commit-Reveal 8-Digit SAS Pairing, Revocation, Trust Cleanup, Sharing & Normal-Mode Fallback ──
    // Delegates cleanly to `DeviceTrustAndShareController` (owns `sasPairingScope` & revocation subscription).

    fun startSasPairing(deviceId: String, deviceName: String) =
        deviceTrust.startSasPairing(deviceId, deviceName)

    fun confirmSasCodeMatch() = deviceTrust.confirmSasCodeMatch()

    fun dismissSasPairing() = deviceTrust.dismissSasPairing()

    private fun wireTunnelPoolRevocation() = deviceTrust.wireTunnelPoolRevocation()

    internal suspend fun onClientRevokedFromTunnel(deviceId: String) =
        deviceTrust.onClientRevokedFromTunnel(deviceId)

    suspend fun removeLocalDeviceTrust(deviceId: String) =
        deviceTrust.removeLocalDeviceTrust(deviceId)

    fun requestUnpairDeviceConfirm(deviceId: String) =
        deviceTrust.requestUnpairDeviceConfirm(deviceId)

    fun dismissUnpairDeviceConfirm() = deviceTrust.dismissUnpairDeviceConfirm()

    fun confirmUnpairDevice(deviceId: String, revokeRemote: Boolean = false) =
        deviceTrust.confirmUnpairDevice(deviceId, revokeRemote)

    fun removeDeviceTrust(deviceId: String) = deviceTrust.removeDeviceTrust(deviceId)

    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse =
        deviceTrust.listDeviceShares(deviceId)

    suspend fun createDeviceShareInvite(
        deviceId: String,
        inviteeEmail: String? = null,
        expiresInHours: Int? = 168,
        maxUses: Int? = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
    ): CreateShareInviteResponse =
        deviceTrust.createDeviceShareInvite(deviceId, inviteeEmail, expiresInHours, maxUses)

    suspend fun disableAllDeviceSharing(
        deviceId: String,
        shares: List<dev.agentsanywhere.v3.core.auth.DeviceShareMemberView>,
        invites: List<dev.agentsanywhere.v3.core.auth.DeviceShareInviteView>,
    ): DeviceSync.DisableAllDeviceSharingResult =
        deviceTrust.disableAllDeviceSharing(deviceId, shares, invites)

    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean =
        deviceTrust.revokeDeviceShareInvite(deviceId, inviteId)

    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse =
        deviceTrust.revokeDeviceShare(deviceId, shareId)

    suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse =
        deviceTrust.previewShareInvite(token)

    suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse =
        deviceTrust.acceptShareInvite(token)

    suspend fun leaveSharedDevice(deviceId: String) =
        deviceTrust.leaveSharedDevice(deviceId)

    suspend fun deleteDevice(deviceId: String) =
        deviceTrust.deleteDevice(deviceId)

    fun requestNormalFallbackConfirm(deviceId: String) =
        deviceTrust.requestNormalFallbackConfirm(deviceId)

    fun dismissNormalFallbackConfirm(deviceId: String) =
        deviceTrust.dismissNormalFallbackConfirm(deviceId)

    fun confirmNormalModeFallback(deviceId: String) =
        deviceTrust.confirmNormalModeFallback(deviceId)

    fun retryEncryptedDevice(deviceId: String) =
        deviceTrust.retryEncryptedDevice(deviceId)

    // ── Bridge Message Handling (aa.native/3 — delegates to `AppBridgeCoordinator`) ──

    fun copyToClipboard(text: String) = bridgeCoordinator.copyToClipboard(text)

    fun resolveConfirmOverlay(confirmed: Boolean) = bridgeCoordinator.resolveConfirmOverlay(confirmed)

    fun resolveMenuOverlay(selectedId: String?) = bridgeCoordinator.resolveMenuOverlay(selectedId)

    fun resolvePromptOverlay(value: String?) = bridgeCoordinator.resolvePromptOverlay(value)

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

    fun chromePrefsPayload(): Map<String, JsonElement> = bridgeCoordinator.chromePrefsPayload()

    fun broadcastChromePrefs() = bridgeCoordinator.broadcastChromePrefs()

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

    internal fun publishPushRuntimeSnapshot() {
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

    internal fun observeWatchSessionNotification(deviceId: String, ev: dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent) {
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

    // ── Debug-only Visual Demo Seeder (delegates to `debug/DebugDemoSeeder.kt`, NEVER active in Release) ──

    internal fun stopBackgroundTasksForDebugDemo() {
        workspaceSync.stopControlPlaneWatch()
        conversationRuntime.stopWatch(clearState = false)
        workspaceSync.disposeAllDeviceScopes()
        lanTopology.disposeAllPeerScopes()
    }

    fun applyDebugDemoScreen(screen: String?) =
        debugDemoSeeder.applyDebugDemoScreen(screen)

    fun applyDebugUpdatePreview(mode: String?, demoScreen: String? = null) =
        debugDemoSeeder.applyDebugUpdatePreview(mode, demoScreen)

    companion object {
        private const val TAG = "AAv3State"
        internal const val PREF_LAN_ONLY_MODE = "lan_only_mode"
        internal const val LAN_ONLY_CACHE_SCOPE = "__lan__"
        private const val PREF_UPDATE_ALLOW_PRERELEASE = "update_allow_prerelease"
        private const val PREF_UPDATE_AUTO_DOWNLOAD = "update_auto_download"
        private const val PREF_UPDATE_IGNORED_VERSION = "update_ignored_version"
        private const val PREF_UPDATE_LAST_CHECKED_MS = "update_last_checked_ms"
        private const val UPDATE_INITIAL_CHECK_DELAY_MS = 15_000L
        private const val UPDATE_PERIODIC_CHECK_INTERVAL_MS = 4L * 60L * 60L * 1000L
        const val NORMAL_DOWNGRADE_BLOCKED_MSG = "此设备已切换为标准保护，但本机仍要求端到端加密连接。"
        private const val BACKGROUND_IDLE_CLOSE_DELAY_MS = 30_000L
    }
}
