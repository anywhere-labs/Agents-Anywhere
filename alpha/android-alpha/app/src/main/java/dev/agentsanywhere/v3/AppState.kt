package dev.agentsanywhere.v3

import android.app.Application
import android.content.Context
import android.net.Uri
import android.os.Build
import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import dev.agentsanywhere.v3.bridge.*
import dev.agentsanywhere.v3.core.aap.*
import dev.agentsanywhere.v3.core.auth.*
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.cache.*
import dev.agentsanywhere.v3.core.composer.*
import dev.agentsanywhere.v3.core.generated.*
import dev.agentsanywhere.v3.core.kernel.*
import dev.agentsanywhere.v3.core.lan.*
import dev.agentsanywhere.v3.core.merge.*
import dev.agentsanywhere.v3.core.mesh.*
import dev.agentsanywhere.v3.core.push.*
import dev.agentsanywhere.v3.core.scope.*
import dev.agentsanywhere.v3.core.security.*
import dev.agentsanywhere.v3.core.services.*
import dev.agentsanywhere.v3.core.sync.*
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.data.*
import dev.agentsanywhere.v3.debug.DebugDemoSeeder
import dev.agentsanywhere.v3.platform.*
import dev.agentsanywhere.v3.push.*
import dev.agentsanywhere.v3.security.*
import dev.agentsanywhere.v3.session.*
import dev.agentsanywhere.v3.settings.*
import dev.agentsanywhere.v3.stores.*
import dev.agentsanywhere.v3.sync.*
import dev.agentsanywhere.v3.topology.*
import dev.anywherelabs.uikit.MenuRequest
import kotlinx.coroutines.*
import kotlinx.serialization.json.JsonElement

/**
 * Thin Wave C-4a transition facade composing pure Core [AppKernel] + 4 zero-business-logic UI Stores
 * ([NavigationStore], [WorkspaceStore], [SettingsStore], [ConversationStore]) + Android platform bridges.
 *
 * Preserves 100% source compatibility for existing Compose screens until Wave C-4b migrates views
 * directly onto `AppKernel` + the 4 UI Stores and retires this facade.
 */
@Stable
class AppState(
    internal val app: Application,
    val webPool: WebViewPool,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main.immediate,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val defaultDispatcher: CoroutineDispatcher = Dispatchers.Default,
    kvStorage: KvStorageService? = null,
    appRuntime: AppRuntimeService? = null,
    lanDiscovery: LanDiscoveryService? = null,
    cacheStorage: CacheStorageService? = null,
    notificationService: NotificationService? = null,
) {
    private val secureStore = KeystoreSecureStore(app)
    val liveUpdates = LiveUpdateManager(app)
    private val lanMeshHttpClient = OkHttpService.defaultDirectLanMeshOkHttpClient()

    /** Authoritative Core runtime kernel owning `appScope`, 8 peripheral drivers, and 7 Core domains. */
    val kernel: AppKernel = AppKernel(
        drivers = AppKernelDrivers(
            http = OkHttpService(ioDispatcher = ioDispatcher),
            lanHttp = OkHttpService.directLan(ioDispatcher = ioDispatcher),
            secretStore = SecureStoreAdapter(secureStore, ioDispatcher = ioDispatcher),
            secureStore = secureStore,
            clock = SystemClockService(),
            kvStorage = kvStorage ?: AndroidConfigMigrations.defaultKvStorage(app, ioDispatcher),
            appRuntime = appRuntime ?: AndroidAppRuntimeService(app),
            lanDiscovery = lanDiscovery ?: AndroidLanDiscoveryService(app),
            cacheStorage = cacheStorage ?: AndroidFileCacheStorageService(app),
            notification = notificationService,
            notificationFactory = { rootScope, _, _ ->
                AndroidNotificationService(app, liveUpdates).also { driver ->
                    rootScope.effect { driver.close() }
                }
            },
            eventDedup = PushRuntimeBridge.dedup,
            configMigrations = AndroidConfigMigrations.all(),
            mainDispatcher = mainDispatcher,
            ioDispatcher = ioDispatcher,
            onScopeError = { err, ctx -> Log.w(TAG, "Scope cleanup error ($ctx): ${err.message}", err) },
            onConfigError = { err, ctx -> Log.w("AAv3Config", "LocalConfig error ($ctx): ${err.message}", err) },
            tunnelPoolFactory = ::buildAndroidTunnelPool,
            onLanDebugLog = { msg -> Log.d(TAG, msg) },
            onWorkspaceSyncInfoLog = { msg -> Log.i("AAv3Sync", msg) },
            onWorkspaceSyncWarnLog = { msg -> Log.w("AAv3Sync", msg) },
            pushTokenProvider = AndroidJPushTokenProvider(app),
            pushDeviceLabel = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" },
            liveUpdatesEnabledConfigKey = AndroidConfigKeys.liveUpdatesEnabled,
            notifySharedActivityLatestConfigKey = AndroidConfigKeys.notifySharedActivityLatest,
            onAccountDebugLog = { msg -> Log.d("AAv3Account", msg) },
            onNotificationDebugLog = { msg -> Log.d("AAv3Push", msg) },
            onNotificationWarnLog = { msg -> Log.w("AAv3Push", msg) },
            subscriptionUsageFetcher = { deviceId, agentId, refresh ->
                val boundAccount = accountScope
                val res = workspace.fetchSubscriptionUsage(deviceId, agentId, refresh)
                if (!boundAccount.isDisposed) {
                    runCatching { boundAccount.launch { workspace.recordAgentUsageSupport(deviceId, agentId, res.supported) } }
                }
                res
            },
        ),
    ).also { AndroidConfigMigrations.migrateLegacyDraftsIfNeeded(app, it.localConfig) }

    // ── 4 Zero-Business-Logic Thin UI Stores (symmetric with iOS `AgentsAnywhere/Stores/`) ──
    val navigation: NavigationStore = NavigationStore(kernel)
    val workspace: WorkspaceStore = WorkspaceStore(kernel)
    val settings: SettingsStore = SettingsStore(kernel, ioDispatcher)
    val conversation: ConversationStore = ConversationStore(kernel)

    // ── Core Kernel Delegations ──
    val appScope: Scope get() = kernel.appScope
    val scope: CoroutineScope get() = kernel.appScope.coroutineScope
    val accountScope: Scope get() = kernel.accountScope
    val conversationScope: Scope? get() = conversation.conversationScope
    val peripheralServices: MountedPeripheralServices get() = kernel.peripherals
    val notificationService: NotificationService get() = kernel.peripherals.notification
    val localConfigService: LocalConfigDomain get() = kernel.localConfig
    val composerDraftStore: ComposerDraftStore get() = kernel.draftStore
    val currentAccountConfig: LocalConfigDomain get() = kernel.currentAccountConfig
    val identityStore: ClientIdentityStore get() = kernel.identityStore
    val auth: AuthSession get() = kernel.auth
    val accountSessionService: AccountSessionService get() = kernel.accountSession
    val control: ControlPlaneClient get() = kernel.control
    val lanPeerStore: LanPeerStore get() = kernel.lanStore
    val lanPairingCoordinator: LanPairingCoordinator get() = kernel.lanPairing
    var trustStore: TrustStore get() = kernel.trustStore; internal set(v) { kernel.replaceTrustStore(v) }
    val deviceTrustService: DeviceTrustDomain get() = kernel.deviceTrust
    val sasCoordinator: SasPairingCoordinator get() = kernel.sasPairing
    var tunnelPool: DeviceTunnelPool get() = kernel.tunnels; internal set(v) { kernel.replaceTunnelPool(v) }
    val deviceTopologyService: DeviceTopologyService get() = kernel.deviceTopology
    val workspaceSyncEngine: WorkspaceSyncEngine get() = kernel.workspaceSyncEngine
    val conversationSyncService: ConversationSyncDomain get() = kernel.conversationSync
    val pushCoordinator: PushCoordinator get() = kernel.pushCoordinator
    val manualInterrupts: ManualInterruptTracker get() = kernel.notificationEngine.manualInterrupts
    val watchNotificationTracker: SessionWatchNotificationTracker get() = kernel.notificationEngine.watchNotificationTracker
    var subscriptionUsageStore: SubscriptionUsageStore get() = kernel.subscriptionUsageStore; internal set(v) { kernel.replaceSubscriptionUsageStore(v) }

    // ── Platform Bridges & UI Action Helpers ──
    val telemetry = AndroidTelemetryHost(
        app = app, serverUrlProvider = { if (debugDemoActive) null else auth.serverUrl },
        config = localConfigService, httpService = OkHttpService.anonymousTelemetry(ioDispatcher = ioDispatcher),
        clock = peripheralServices.clock, ownerScope = appScope,
    )
    @Volatile var cache: LocalCache = LocalCache(kernel.accountCacheStore(auth.accountScopeKey())); internal set
    private val lanUiActions = LanUiActions(this)
    internal val deviceTopology = DeviceTopologyCoordinator(this, ioDispatcher)
    private val deviceTrust = DeviceTrustAndShareController(AppStateDeviceTrustHost(this), ioDispatcher)
    private val sidebarProjection = SidebarProjectionController(this)
    private val deviceRpcActions = DeviceRpcActions(this)
    internal val bridgeCoordinator = AppBridgeCoordinator(this, ioDispatcher, defaultDispatcher)
    internal val keepAliveCoordinator = BackgroundKeepAliveCoordinator(this, ioDispatcher) {
        kernel.workspaceSyncEngine.cancelAllDeviceWatchers()
        conversationRuntime.stopWatch(clearState = false)
        kernel.workspaceSyncEngine.stopControlPlaneWatch()
        bridgeCoordinator.cancelAllActiveStreams()
    }
    internal val appUpdateCoordinator = AppUpdateCoordinator(
        app = app, config = localConfigService, appScope = appScope, clock = peripheralServices.clock,
        ioDispatcher = ioDispatcher, isDebugDemoActive = { debugDemoActive }, isAppForegrounded = { isAppForegrounded },
        isUpdateSheetOpen = { navigation.updateSheetOpen }, setUpdateSheetOpen = { navigation.updateSheetOpen = it },
        onShowToast = { m, t, a, cb -> navigation.showToast(m, t, a, cb) }, onCopyToClipboard = ::copyToClipboard,
    )
    var attachmentTransfer: AttachmentTransferService = newAttachmentTransfer(accountScope); internal set
    private val appRuntimeController = AppRuntimeController(this)
    @Volatile private var _isAppForegrounded: Boolean = true
    internal var isAppForegrounded: Boolean
        get() = _isAppForegrounded
        set(value) { _isAppForegrounded = value; kernel.notificationEngine.setForegroundOverride(value) }
    internal val conversationRuntime = ConversationRuntimeController(AppStateConversationRuntimeHost(this), defaultDispatcher)
    private val conversationActions = ConversationActionExecutor(AppStateConversationActionHost(this, ioDispatcher), conversationRuntime)
    private val debugDemoSeeder = DebugDemoSeeder(app, this)

    // ── Pure Delegations to `WorkspaceStore` ──
    val authResolved: Boolean get() = workspace.authResolved
    val authState: AuthState get() = workspace.authState
    val isSignedInCloud: Boolean get() = workspace.isSignedInCloud
    val lanOnlyMode: Boolean get() = workspace.lanOnlyMode
    val canEnterWorkspace: Boolean get() = workspace.canEnterWorkspace
    val currentUserAvatarUrl: String? get() = workspace.currentUserAvatarUrl
    val cloudDevices: List<ListDevicesResponseDeviceRecord> get() = workspace.cloudDevices
    val lanDirectPeers: List<LanPeerRecord> get() = workspace.lanDirectPeers
    val lanRuntimeById: Map<String, LanPeerRuntimeState> get() = workspace.lanRuntimeById
    val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = workspace.lanRelayedByHost
    val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = workspace.cloudRelayedByHost
    val lanRelayedPeers: List<LanRelayedPeerEntry> get() = workspace.lanRelayedPeers
    val devices: List<ListDevicesResponseDeviceRecord> get() = workspace.devices
    val primaryLanHost: LanPeerRecord? get() = workspace.primaryLanHost
    val devicesLoaded: Boolean get() = workspace.devicesLoaded
    val devicesError: String? get() = workspace.devicesError
    val deviceInfoById: Map<String, CachedDeviceInfoState> get() = workspace.deviceInfoById
    var sharedDeviceColors: Map<String, String> get() = workspace.sharedDeviceColors; internal set(v) { workspace.sharedDeviceColors = v }
    var trustStoreRevision: Int get() = workspace.trustStoreRevision; internal set(v) { workspace.trustStoreRevision = v }
    val encryptedConnectionErrorByDevice: Map<String, String> get() = workspace.encryptedConnectionErrorByDevice
    val mergeState: SessionMergeState get() = workspace.mergeState
    val projectsByDevice: Map<String, List<SidebarProjectInput>> get() = workspace.projectsByDevice
    val sortModeByDevice: Map<String, SessionSortMode> get() = workspace.sortModeByDevice
    val mergedSessions: List<MergedSessionSummary> get() = workspace.mergedSessions
    val visibleMergedSessions: List<MergedSessionSummary> get() = workspace.visibleMergedSessions
    var lastError: String? get() = workspace.lastError; set(v) { workspace.lastError = v }
    var connectivityEpoch: Int get() = workspace.connectivityEpoch; internal set(v) { workspace.connectivityEpoch = v }
    var debugDemoActive: Boolean get() = workspace.debugDemoActive; internal set(v) { workspace.debugDemoActive = v }
    internal val activatedEncryptedDevices: MutableSet<String> get() = workspace.activatedEncryptedDevices

    // ── Pure Delegations to `NavigationStore` ──
    var destination: PrimaryDestination get() = navigation.destination; internal set(v) { navigation.destination = v }
    var drawerOpen: Boolean get() = navigation.drawerOpen; set(v) { navigation.drawerOpen = v }
    var splitSidebarOpen: Boolean get() = navigation.splitSidebarOpen; set(v) { navigation.splitSidebarOpen = v }
    var dismissedNormalFallbackIds: Set<String> get() = navigation.dismissedNormalFallbackIds; internal set(v) { navigation.dismissedNormalFallbackIds = v }
    var manualNormalFallbackDeviceId: String? get() = navigation.manualNormalFallbackDeviceId; internal set(v) { navigation.manualNormalFallbackDeviceId = v }
    var confirmingNormalFallback: Boolean get() = navigation.confirmingNormalFallback; internal set(v) { navigation.confirmingNormalFallback = v }
    var unpairConfirmDeviceId: String? get() = navigation.unpairConfirmDeviceId; internal set(v) { navigation.unpairConfirmDeviceId = v }
    var unpairingDevice: Boolean get() = navigation.unpairingDevice; internal set(v) { navigation.unpairingDevice = v }
    var panelSheet: PanelSheetState? get() = navigation.panelSheet; set(v) { navigation.panelSheet = v }
    var complexWebSheet: ComplexWebSheetState? get() = navigation.complexWebSheet; set(v) { navigation.complexWebSheet = v }
    var deviceSettingsRequest: DeviceSettingsRequest? get() = navigation.deviceSettingsRequest; set(v) { navigation.deviceSettingsRequest = v }
    var settingsOpen: Boolean get() = navigation.settingsOpen; set(v) { navigation.settingsOpen = v }
    var pendingSettingsSection: String? get() = navigation.pendingSettingsSection; set(v) { navigation.pendingSettingsSection = v }
    var onSettingsWebNav: ((tab: String, path: String?, slotId: String?) -> Boolean)? get() = navigation.onSettingsWebNav; set(v) { navigation.onSettingsWebNav = v }
    var onDeviceSettingsWebNav: ((tab: String) -> Boolean)? get() = navigation.onDeviceSettingsWebNav; set(v) { navigation.onDeviceSettingsWebNav = v }
    var updateSheetOpen: Boolean get() = navigation.updateSheetOpen; set(v) { navigation.updateSheetOpen = v }
    var newConversationOpen: Boolean get() = navigation.newConversationOpen; set(v) { navigation.newConversationOpen = v }
    var sasPairingSheet: SasPairingUiState? get() = navigation.sasPairingSheet; set(v) { navigation.sasPairingSheet = v }
    var addLanDeviceSheetOpen: Boolean get() = navigation.addLanDeviceSheetOpen; set(v) { navigation.addLanDeviceSheetOpen = v }
    var addLanFromSignIn: Boolean get() = navigation.addLanFromSignIn; set(v) { navigation.addLanFromSignIn = v }
    var pendingLanPairingUri: String? get() = navigation.pendingLanPairingUri; set(v) { navigation.pendingLanPairingUri = v }
    var debugLanConnectInitialMode: String? get() = navigation.debugLanConnectInitialMode; internal set(v) { navigation.debugLanConnectInitialMode = v }
    var shareAcceptToken: String? get() = navigation.shareAcceptToken; set(v) { navigation.shareAcceptToken = v }
    var sessionDetailsOpen: Boolean get() = navigation.sessionDetailsOpen; set(v) { navigation.sessionDetailsOpen = v }
    var exportContextOpen: Boolean get() = navigation.exportContextOpen; set(v) { navigation.exportContextOpen = v }
    var renameSessionPrompt: Triple<String, String, String>? get() = navigation.renameSessionPrompt; set(v) { navigation.renameSessionPrompt = v }
    var activeMenu: MenuRequest? get() = navigation.activeMenu; set(v) { navigation.activeMenu = v }
    var activeOverlay: ActiveNativeOverlay? get() = navigation.activeOverlay; set(v) { navigation.activeOverlay = v }
    var toast: ToastBanner? get() = navigation.toast; set(v) { navigation.toast = v }
    var debugForceScrollToBottom: Boolean get() = navigation.debugForceScrollToBottom; internal set(v) { navigation.debugForceScrollToBottom = v }
    var debugTodoExpanded: Boolean get() = navigation.debugTodoExpanded; internal set(v) { navigation.debugTodoExpanded = v }
    var debugSettingsInitialAbout: Boolean get() = navigation.debugSettingsInitialAbout; internal set(v) { navigation.debugSettingsInitialAbout = v }
    var debugSettingsInitialPage: String? get() = navigation.debugSettingsInitialPage; internal set(v) { navigation.debugSettingsInitialPage = v }

    // ── Pure Delegations to `SettingsStore` ──
    var sortMode: String get() = settings.sortMode; set(v) { settings.sortMode = v }
    var appearance: String get() = settings.appearance; set(v) { settings.appearance = v }
    var chatFontSize: String get() = settings.chatFontSize; set(v) { settings.chatFontSize = v }
    var chatDetail: String get() = settings.chatDetail; set(v) { settings.chatDetail = v }
    var subagentDetail: String get() = settings.subagentDetail; set(v) { settings.subagentDetail = v }
    var composerPlacement: String get() = settings.composerPlacement; set(v) { settings.composerPlacement = v }
    var sendWhileRunning: String get() = settings.sendWhileRunning; set(v) { settings.sendWhileRunning = v }
    var panelSheetPrefersLarge: Boolean get() = settings.panelSheetPrefersLarge; set(v) { settings.panelSheetPrefersLarge = v }
    var backgroundKeepAliveEnabled: Boolean get() = settings.backgroundKeepAliveEnabled; internal set(v) { settings.backgroundKeepAliveEnabled = v }
    var keepAliveServiceActive: Boolean get() = settings.keepAliveServiceActive; internal set(v) { settings.keepAliveServiceActive = v }
    var keepAliveTimedOut: Boolean get() = settings.keepAliveTimedOut; internal set(v) { settings.keepAliveTimedOut = v }
    val onboardingCompleted: Boolean get() = settings.onboardingCompleted
    val pushEnabled: Boolean get() = settings.pushEnabled
    val liveUpdatesEnabled: Boolean get() = settings.liveUpdatesEnabled
    val notifyOnApproval: Boolean get() = settings.notifyOnApproval
    val notifyOnQuestion: Boolean get() = settings.notifyOnQuestion
    val notifyOnComplete: Boolean get() = settings.notifyOnComplete
    val notifyOnError: Boolean get() = settings.notifyOnError
    val notifySound: Boolean get() = settings.notifySound
    val onlyWhenBackground: Boolean get() = settings.onlyWhenBackground
    val notifySharedActivity: Boolean get() = settings.notifySharedActivity
    val notificationPrefsSaving: Boolean get() = settings.notificationPrefsSaving
    val privacyConsented: Boolean get() = settings.privacyConsented
    val pushState: PushSyncState get() = settings.pushState
    val chatFontScaleMultiplier: Float get() = settings.chatFontScaleMultiplier
    val appUpdateState: AppUpdateState get() = appUpdateCoordinator.appUpdateState

    // ── Pure Delegations to `ConversationStore` ──
    var activeSession: AapSession? get() = conversation.activeSession; internal set(v) { conversation.activeSession = v }
    var activeLoadState: AapLoadState? get() = conversation.activeLoadState; internal set(v) { conversation.activeLoadState = v }
    var activeInteractions: List<AapInteraction> get() = conversation.activeInteractions; internal set(v) { conversation.activeInteractions = v }
    var activeQueued: List<AapQueuedMessage> get() = conversation.activeQueued; internal set(v) { conversation.activeQueued = v }
    var activeSlots: List<AapSlotSummary> get() = conversation.activeSlots; internal set(v) { conversation.activeSlots = v }
    var activeSnapshotRaw: JsonElement? get() = conversation.activeSnapshotRaw; internal set(v) { conversation.activeSnapshotRaw = v }
    var activeToolItems: Map<String, JsonElement> get() = conversation.activeToolItems; internal set(v) { conversation.activeToolItems = v }
    var activeTodoEntries: List<AapChecklistEntry>? get() = conversation.activeTodoEntries; internal set(v) { conversation.activeTodoEntries = v }
    var activeTodoLoading: Boolean get() = conversation.activeTodoLoading; internal set(v) { conversation.activeTodoLoading = v }
    var activeTodoError: String? get() = conversation.activeTodoError; internal set(v) { conversation.activeTodoError = v }
    var activeConversationStale: Boolean get() = conversation.activeConversationStale; internal set(v) { conversation.activeConversationStale = v }
    var activeConversationSyncPhase: ConversationSyncPhase get() = conversation.activeConversationSyncPhase; internal set(v) { conversation.activeConversationSyncPhase = v }
    var debugSyncPhaseOverride: ConversationSyncPhase? get() = conversation.debugSyncPhaseOverride; internal set(v) { conversation.debugSyncPhaseOverride = v }
    var activeConversationErrorBanner: String? get() = conversation.activeConversationErrorBanner; set(v) { conversation.activeConversationErrorBanner = v }
    internal var activeHasMore: Boolean get() = conversation.activeHasMore; set(v) { conversation.activeHasMore = v }
    var isSendingMessage: Boolean get() = conversation.isSendingMessage; internal set(v) { conversation.isSendingMessage = v }
    var isUploadingAttachment: Boolean get() = conversation.isUploadingAttachment; internal set(v) { conversation.isUploadingAttachment = v }
    var isContinuingWithProvider: Boolean get() = conversation.isContinuingWithProvider; internal set(v) { conversation.isContinuingWithProvider = v }
    var pendingRecalledDraft: RecalledQueuedDraft? get() = conversation.pendingRecalledDraft; set(v) { conversation.pendingRecalledDraft = v }
    var pendingRestoredDraft: PendingRestoredDraft? get() = conversation.pendingRestoredDraft; set(v) { conversation.pendingRestoredDraft = v }
    var pendingPickedAttachments: List<LocalDraftAttachment> get() = conversation.pendingPickedAttachments; set(v) { conversation.pendingPickedAttachments = v }
    var mainHasActiveTerminals: Boolean get() = conversation.mainHasActiveTerminals; internal set(v) { conversation.mainHasActiveTerminals = v }
    var sheetHasActiveTerminals: Boolean get() = conversation.sheetHasActiveTerminals; internal set(v) { conversation.sheetHasActiveTerminals = v }
    val primaryChecklistSlot: AapSlotSummary? get() = conversation.primaryChecklistSlot
    val checklistProgress: AapChecklistProgress? get() = conversation.checklistProgress
    val showsTodoPill: Boolean get() = conversation.showsTodoPill

    val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord> by derivedStateOf {
        @Suppress("UNUSED_VARIABLE") val rev = workspace.trustStoreRevision
        workspace.devices.filter { deviceTopology.isDeviceNormalDowngraded(it) }
    }
    val activeNormalFallbackDevice: ListDevicesResponseDeviceRecord? by derivedStateOf {
        val list = normalModeDowngradeDevices
        val manual = navigation.manualNormalFallbackDeviceId
        if (manual != null) list.firstOrNull { it.id == manual } else list.firstOrNull { it.id !in navigation.dismissedNormalFallbackIds }
    }
    val deviceLabel: String get() = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" }

    init {
        val initialPool = tunnelPool
        accountScope.effect { withContext(ioDispatcher) { initialPool.closeAll() } }
        conversation.bindPlatformProviders({ settings.keepAliveServiceActive }, { conversationRuntime.conversationScope })
        navigation.bindRouteHooks(
            NavigationRouteHooks(
                isDebugDemoActive = { debugDemoActive },
                isSignedInCloud = { isSignedInCloud },
                isDeviceEncryptedAndPaired = { id ->
                    val enc = (devices.firstOrNull { it.id == id }?.modeHint == "encrypted") || tunnelPool.requiresE2ee(id)
                    enc to if (enc) isDevicePaired(id) else null
                },
                activateEncryptedDevice = ::activateEncryptedDevice,
                stopConversationWatch = { conversationRuntime.stopWatch(clearState = it) },
                openOrReconnectConversation = { d, s -> conversationRuntime.openOrReconnect(d, s) },
                navigateMainForDestination = { d, enc, paired -> bridgeCoordinator.navigateMainForDestination(d, enc ?: false, paired) },
                syncLiveUpdateFromMerged = { conversation.syncLiveUpdateFromMerged() },
                recordFeatureUsed = { telemetry.recordFeatureUsed(it) },
            ),
        )
        workspace.attach(::handleAccountLifecycleEvent) { settings.publishPushRuntimeSnapshot() }
        settings.attach(::handleNotificationPolicyEvent, { bridgeCoordinator.broadcastChromePrefs() }) { conversation.syncTerminalState(it) }
        lanUiActions.attach(appScope)
        sidebarProjection.attach(appScope)
        settings.wirePushRuntimeBridge(::handlePushDestination)
        workspace.observeSubscriptionUsageStore()
        deviceTrust.wireTunnelPoolRevocation()
        bridgeCoordinator.wireDeviceFileReader()
        bridgeCoordinator.wireMainBridge()
        keepAliveCoordinator.wireKeepAliveServiceCallbacks()
        webPool.setOnRenderProcessCrash { if (!debugDemoActive) telemetry.recordClientError("webview", "webview_crash") }
        telemetry.start()
        appUpdateCoordinator.start()
        AppRuntimeWiring.attach(
            appScope, peripheralServices.appRuntime, peripheralServices.clock, mainDispatcher,
            AppRuntimeLifecycleHost({ onForeground() }, ::onBackground, ::onNetworkAvailable),
        )
        kernel.accountLifecycle.start()
    }

    private fun buildAndroidTunnelPool(req: AppKernelTunnelPoolRequest): DeviceTunnelPool = DeviceTunnelPool(
        issuer = req.issuer, trustStore = req.trustStore, identityStore = req.identityStore, clock = req.clock,
        ownerScope = req.ownerScope, ioDispatcher = req.ioDispatcher, userDisplayNameProvider = req.userDisplayNameProvider,
        lanRouteResolver = req.lanRouteResolver, lanHttpClient = req.lanHttpClient, lanProber = req.lanProber,
        lanMeshHttpClient = lanMeshHttpClient,
        onConnectionResult = { c, o, ms, e -> if (!debugDemoActive) telemetry.recordConnectionResult(c, o, ms, e) },
    )

    private fun newAttachmentTransfer(ownerScope: Scope): AttachmentTransferService = AttachmentTransferService(
        auth = auth, tunnels = tunnelPool, httpService = peripheralServices.http, clock = peripheralServices.clock,
        ownerScope = ownerScope, onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
    )

    private fun handleAccountLifecycleEvent(event: AccountLifecycleEvent) {
        when (event) {
            AccountLifecycleEvent.ResetTransientControllers -> {
                conversationRuntime.stopWatch(clearState = true)
                deviceTrust.onAccountScopeReset()
                bridgeCoordinator.onAccountScopeReset()
                keepAliveCoordinator.onAccountScopeReset()
                conversation.resetSendingFlags()
            }
            is AccountLifecycleEvent.EnteredSignedOut -> {
                settings.keepAliveTimedOut = false
                conversation.resetTerminalsForSignOut()
                LiveKeepAliveService.stop(app)
                bridgeCoordinator.cancelAllActiveStreams()
                navigation.resetForSignOut()
            }
            is AccountLifecycleEvent.EnteredCloudPending -> bridgeCoordinator.cancelAllActiveStreams()
            is AccountLifecycleEvent.EnteredSignedIn -> {
                bridgeCoordinator.cancelAllActiveStreams()
                bindActiveAccountShellResources(event.resources.cache, event.accountScope)
                workspace.sharedDeviceColors = deviceTopology.loadSharedDeviceColors()
                navigation.resetTrustPrompts()
                navigation.consumePendingShareInviteOnSignIn()
                navigation.flushPendingPushDestinations(canEnterWorkspace, ::openConversation) { openDevice(it) }
            }
            is AccountLifecycleEvent.EnteredLan -> {
                bindActiveAccountShellResources(event.resources.cache, event.accountScope)
                navigation.flushPendingPushDestinations(canEnterWorkspace, ::openConversation) { openDevice(it) }
            }
            AccountLifecycleEvent.ClearUiOverlays -> navigation.clearOverlaysOnSignOut()
            AccountLifecycleEvent.CompleteOnboardingRequested -> settings.completeOnboarding()
            is AccountLifecycleEvent.ToastMessage -> navigation.showToast(event.message, event.tone)
            else -> Unit
        }
    }

    private fun bindActiveAccountShellResources(localCache: LocalCache, boundScope: Scope) {
        cache = localCache
        deviceTrust.wireTunnelPoolRevocation()
        attachmentTransfer = newAttachmentTransfer(boundScope)
        workspace.observeSubscriptionUsageStore()
        bridgeCoordinator.wireMainBridge()
    }

    private fun handleNotificationPolicyEvent(event: NotificationPolicyEvent) {
        when (event) {
            is NotificationPolicyEvent.ToastMessage -> navigation.showToast(event.message, event.tone)
            NotificationPolicyEvent.EvaluateBackgroundKeepAlive -> keepAliveCoordinator.evaluateBackgroundKeepAlive()
            is NotificationPolicyEvent.FeatureUsed -> if (!debugDemoActive) telemetry.recordFeatureUsed(event.feature)
            is NotificationPolicyEvent.RuntimeMirrorUpdated -> Unit
        }
    }

    internal fun launchInAccountScope(targetScope: Scope = accountScope, dispatcher: CoroutineDispatcher? = null, block: suspend CoroutineScope.() -> Unit): Job? =
        if (targetScope.isDisposed) null else try {
            if (dispatcher != null) targetScope.launch(dispatcher, block) else targetScope.launch(block)
        } catch (_: ScopeDisposedException) { null }

    // ── Thin View & Coordinator Compatibility Forwarders (retired in Wave C-4b) ──
    internal fun scopedDeviceClient(deviceId: String): DeviceClient = deviceTopology.scopedDeviceClient(deviceId)
    fun resolveAvatarUrl(raw: String?): String? = workspace.resolveAvatarUrl(raw)
    fun recordServerWebOrigin(serverUrl: String, webOrigin: String?) = workspace.recordServerWebOrigin(serverUrl, webOrigin)
    suspend fun ensureServerWebOriginLoaded(serverUrl: String) = workspace.ensureServerWebOriginLoaded(serverUrl)
    fun completeOnboarding() = settings.completeOnboarding()
    fun resolveHelpCenterUrl(slug: String? = null): String = workspace.resolveHelpCenterUrl(slug)
    fun syncAccountProfile(force: Boolean = false) {
        if (force) dev.agentsanywhere.v3.design.AvatarImageCache.clearFailureCooldown(currentUserAvatarUrl)
        kernel.accountLifecycle.syncAccountProfile(force = force)
    }
    fun acquireSheetBridge(): NativeWebViewBridge = bridgeCoordinator.acquireSheetBridge()
    fun closePanelSheet() = bridgeCoordinator.closePanelSheet()
    fun closeComplexWebSheet() = bridgeCoordinator.closeComplexWebSheet()
    fun closeDeviceSettingsSheet() = bridgeCoordinator.closeDeviceSettingsSheet()
    fun releaseSettingsSheetBridgeIfIdle() = bridgeCoordinator.releaseSettingsSheetBridgeIfIdle()
    fun updatePanelSheetPrefersLarge(large: Boolean) = settings.updatePanelSheetPrefersLarge(large)
    fun isPickerUsageExpanded(deviceId: String, agentId: String): Boolean = settings.isPickerUsageExpanded(deviceId, agentId)
    fun setPickerUsageExpanded(deviceId: String, agentId: String, expanded: Boolean) = settings.setPickerUsageExpanded(deviceId, agentId, expanded)
    fun updateBackgroundKeepAliveEnabled(enabled: Boolean) = keepAliveCoordinator.updateBackgroundKeepAliveEnabled(enabled)
    internal fun evaluateBackgroundKeepAlive() = keepAliveCoordinator.evaluateBackgroundKeepAlive()
    fun onForeground() = appRuntimeController.onForeground()
    fun onActivityResumed(activityContext: Context) { if (!debugDemoActive) appUpdateCoordinator.resumePendingApkInstallIfPermitted(activityContext) }
    fun onNetworkAvailable() = appRuntimeController.onNetworkAvailable()
    fun onBackground() = appRuntimeController.onBackground()
    suspend fun signInLocal(serverUrl: String, email: String, password: String, activateImmediately: Boolean = true) = workspace.signInLocal(serverUrl, email, password, activateImmediately)
    suspend fun exchangeMobileQrLogin(payload: MobileLoginPayload, requestSecret: String, activateImmediately: Boolean = false) = workspace.exchangeMobileQrLogin(payload, requestSecret, activateImmediately)
    suspend fun pollDeviceFlow(serverUrl: String, deviceCode: String, activateImmediately: Boolean = false): DeviceFlowPollOutcome = workspace.pollDeviceFlow(serverUrl, deviceCode, activateImmediately)
    suspend fun enterSignedInWorkspace() = workspace.enterSignedInWorkspace()
    suspend fun prepareOidcAuthorizeUrl(serverUrl: String): String = navigation.prepareOidcAuthorizeUrl(serverUrl)
    fun handleDeepLink(uri: Uri) = navigation.handleDeepLink(uri, onOpenLanPairing = { openAddLanDeviceSheet(initialUri = it) }, onOpenShareInvite = ::openShareInvite)
    fun handlePushDestination(dest: PushNotificationDestination) = navigation.handlePushDestination(dest, canEnterWorkspace, ::openConversation) { openDevice(it) }
    fun openShareInvite(token: String, serverOrigin: String? = null) = navigation.openShareInvite(token, serverOrigin, isSignedInCloud)
    fun dismissShareAcceptSheet() = navigation.dismissShareAcceptSheet()
    fun switchAccountForShareInvite(token: String) { navigation.pendingShareInviteToken = token.trim().takeIf { it.isNotEmpty() }; navigation.shareAcceptToken = null; signOut() }
    fun signOut() = workspace.signOut()
    fun isLanDirectDevice(deviceId: String): Boolean = workspace.isLanDirectDevice(deviceId)
    fun isLanRelayedDevice(deviceId: String): Boolean = workspace.isLanRelayedDevice(deviceId)
    fun isCloudRelayedLanDevice(deviceId: String): Boolean = workspace.isCloudRelayedLanDevice(deviceId)
    fun isLanDevice(deviceId: String): Boolean = workspace.isLanDevice(deviceId)
    fun lanDeviceMeta(deviceId: String): LanDeviceMeta? = workspace.lanDeviceMeta(deviceId)
    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) = lanUiActions.openAddLanDeviceSheet(initialUri, fromSignIn)
    fun closeAddLanDeviceSheet() = lanUiActions.closeAddLanDeviceSheet()
    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) = lanUiActions.enterLanOnlyMode(openAddIfEmpty)
    fun disconnectLanAndReturnToSignIn() = lanUiActions.disconnectLanAndReturnToSignIn()
    suspend fun completeLanPeerPaired(record: LanPeerRecord, endpoint: LanEndpoint, hello: LanHelloPayload, activateImmediately: Boolean = false): String? = lanUiActions.completeLanPeerPaired(record, endpoint, hello, activateImmediately)
    fun enterPairedLanWorkspace(deviceId: String? = null) = lanUiActions.enterPairedLanWorkspace(deviceId)
    fun reconnectLanPeer(deviceId: String) = workspace.reconnectLanPeer(deviceId)
    fun removeLanPeer(deviceId: String) = lanUiActions.removeLanPeer(deviceId)
    fun connectLanDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) = workspace.connectLanDirectPeer(peerDeviceId, forceRefresh)
    suspend fun refreshLanJumpPeers(hostDeviceId: String) = lanUiActions.refreshLanJumpPeers(hostDeviceId)
    suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null) = lanUiActions.refreshCloudRelayedPeers(hostDeviceId)
    fun isDevicePaired(deviceId: String): Boolean = deviceTopology.isDevicePaired(deviceId)
    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean = deviceTopology.isSharedDevice(device)
    fun isSharedDevice(deviceId: String): Boolean = deviceTopology.isSharedDevice(deviceId)
    fun isRemoteEncryptedDevice(device: ListDevicesResponseDeviceRecord): Boolean = deviceTopology.isRemoteEncryptedDevice(device)
    fun isIsolatedSidebarDevice(device: ListDevicesResponseDeviceRecord): Boolean = deviceTopology.isIsolatedSidebarDevice(device)
    fun resolveDeviceColor(deviceId: String): String? = deviceTopology.resolveDeviceColor(deviceId)
    fun setLocalSharedDeviceColor(deviceId: String, color: String?) = deviceTopology.setLocalSharedDeviceColor(deviceId, color)
    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean = deviceTopology.isDeviceNormalDowngraded(device)
    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = deviceTopology.isDeviceAccessible(device)
    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean = deviceTopology.isDeviceDowngraded(device)
    fun resolveDeviceName(deviceId: String): String = deviceTopology.resolveDeviceName(deviceId)
    fun pairedClientsRevision(deviceId: String): Int = workspace.pairedClientsRevision(deviceId)
    fun subscriptionUsageSupported(deviceId: String, agentId: String): Boolean? = workspace.subscriptionUsageSupported(deviceId, agentId)
    suspend fun ensureAgentUsageCapabilities(deviceId: String) = workspace.ensureAgentUsageCapabilities(deviceId)
    fun activateEncryptedDevice(deviceId: String) { if (isDevicePaired(deviceId)) workspace.activatedEncryptedDevices.add(deviceId) }
    suspend fun watchAgentsForDevice(deviceId: String, onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit) = workspace.watchAgentsForDevice(deviceId, onAgentsUpdated)
    suspend fun updateDeviceAppearance(deviceId: String, name: String? = null, hasColor: Boolean = false, color: String? = null) = workspace.updateDeviceAppearance(deviceId, name, hasColor, color)
    suspend fun refreshDeviceTelemetryInfo(deviceId: String) = workspace.refreshDeviceTelemetryInfo(deviceId)
    suspend fun updateDeviceTelemetry(deviceId: String, enabled: Boolean) = workspace.updateDeviceTelemetry(deviceId, enabled)
    fun refreshNow() = workspace.refreshNow()
    suspend fun refreshAllSessions() = workspace.refreshAllSessions()
    suspend fun refreshDeviceProjects(deviceId: String) = workspace.refreshDeviceProjects(deviceId)
    fun sidebarSections(deviceIds: List<String>, filterDeviceId: String = "all", filterAgentId: String = "all"): SidebarSections = sidebarProjection.sidebarSections(deviceIds, filterDeviceId, filterAgentId)
    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems = sidebarProjection.hiddenItemsForDevice(deviceId)
    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) = sidebarProjection.hideProject(deviceId, projectId, cwd, name)
    fun restoreProject(deviceId: String, projectId: String, restorePinned: Boolean = false, lifecycle: ProjectDeviceLifecycleToken? = null) = sidebarProjection.restoreProject(deviceId, projectId, restorePinned, lifecycle)
    fun hideSession(deviceId: String, sessionId: String) = sidebarProjection.hideSession(deviceId, sessionId)
    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) = sidebarProjection.restoreSession(deviceId, sessionId, restorePinned)
    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) = sidebarProjection.togglePinSession(deviceId, sessionId, pinned)
    fun renameSession(deviceId: String, sessionId: String, newTitle: String) = sidebarProjection.renameSession(deviceId, sessionId, newTitle)
    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) = sidebarProjection.togglePinProject(deviceId, projectId, cwd, name, pinned)
    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) = sidebarProjection.renameProject(deviceId, projectId, cwd, currentName, newName)
    fun createProject(deviceId: String, cwd: String, name: String? = null) = sidebarProjection.createProject(deviceId, cwd, name)
    fun markAllSessionsRead() = sidebarProjection.markAllSessionsRead()
    fun devicesJsonForBridge(): JsonElement = bridgeCoordinator.devicesJsonForBridge()
    fun openConversation(deviceId: String, sessionId: String) = navigation.openConversation(deviceId, sessionId)
    fun openDevice(deviceId: String, tab: String? = null, closeDrawer: Boolean = true) = navigation.openDevice(deviceId, tab, closeDrawer)
    fun openDrive(path: String = "/") = navigation.openDrive(path)
    fun openOrches() = navigation.openOrches()
    fun openNewConversation(deviceId: String? = null, agentId: String? = null, cwd: String? = null) = navigation.openNewConversation(deviceId, agentId, cwd)
    fun openDeviceSettings(deviceId: String, section: DeviceSettingsSection? = null) = navigation.openDeviceSettings(deviceId, section)
    fun openPanelSheet(tab: String, path: String? = null, slotId: String? = null, terminalId: String? = null) = navigation.openPanelSheet(tab, path, slotId, terminalId)
    fun panelBridgeRoute(panel: PanelSheetState): BridgeRoute = bridgeCoordinator.panelBridgeRoute(panel)
    fun reconnectActiveConversation(force: Boolean = true) = conversationRuntime.reconnectActiveConversation(force)
    fun applyDebugSyncPhasePreview(mode: String?) = conversationRuntime.applyDebugSyncPhasePreview(mode)
    fun startWatchingTodoSlot(slotId: String) = conversationRuntime.startWatchingTodoSlot(slotId)
    fun stopWatchingTodoSlot() = conversationRuntime.stopWatchingTodoSlot()
    fun toolContextFor(interaction: AapInteraction): InteractionToolContext = conversationRuntime.toolContextFor(interaction)
    fun sendMessage(text: String, attachments: List<LocalDraftAttachment> = emptyList(), delivery: String = "auto", restoreOnFailure: PendingRestoredDraft? = null) = conversationActions.sendMessage(text, attachments, delivery, restoreOnFailure)
    fun executeSlashCommand(command: AapCommand, args: String? = null) = conversationActions.executeSlashCommand(command, args)
    fun compactActiveContext() = conversationActions.compactActiveContext()
    fun forkActiveSession() = conversationActions.forkActiveSession()
    fun continueActiveSessionWithProvider(providerId: String, providerName: String) = conversationActions.continueActiveSessionWithProvider(providerId, providerName)
    fun reloadActiveSession() = conversationActions.reloadActiveSession()
    fun openRenameConversationPrompt(deviceId: String, sessionId: String, currentTitle: String) = navigation.openRenameConversationPrompt(deviceId, sessionId, currentTitle)
    fun isLiveUpdatePinned(deviceId: String, sessionId: String): Boolean = settings.isLiveUpdatePinned(deviceId, sessionId)
    fun togglePinLiveUpdate(deviceId: String, sessionId: String) = settings.togglePinLiveUpdate(deviceId, sessionId)
    fun exportLoadedMessagesJson() = conversationActions.exportLoadedMessagesJson()
    suspend fun exportSessionContext(deviceId: String, sessionId: String, maxTurns: Int?, filters: ExportContextFilters): ExportSessionContextCallResult = conversationActions.exportSessionContext(deviceId, sessionId, maxTurns, filters)
    fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String = "text/markdown") = conversationActions.shareExportArtifact(artifact, mimeType)
    fun handoffContextToNewSession(artifact: SessionExportArtifact) = conversationActions.handoffContextToNewSession(artifact)
    fun uploadFilesToDrive(files: List<LocalDraftAttachment>, folder: String) = deviceRpcActions.uploadFilesToDrive(files, folder)
    fun interruptActiveTurn() = conversationActions.interruptActiveTurn()
    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null) = conversationActions.respondInteraction(interactionId, actionId, input)
    fun updateSelection(selectionId: String, update: AapSelectionUpdate) = conversationActions.updateSelection(selectionId, update)
    fun cancelQueued(queueId: String) = conversationActions.cancelQueued(queueId)
    fun promoteQueued(queueId: String, mode: String = "steer") = conversationActions.promoteQueued(queueId, mode)
    fun recallQueuedForEdit(queued: AapQueuedMessage) = conversationActions.recallQueuedForEdit(queued)
    suspend fun searchDeviceFiles(deviceId: String, cwd: String, query: String): List<String> = deviceRpcActions.searchDeviceFiles(deviceId, cwd, query)
    suspend fun searchDeviceFileEntries(deviceId: String, cwd: String, query: String, maxResults: Long = 50L): List<FsEntry> = deviceRpcActions.searchDeviceFileEntries(deviceId, cwd, query, maxResults)
    fun subscriptionUsageEntry(deviceId: String?, agentId: String?): SubscriptionUsageEntry = workspace.subscriptionUsageEntry(deviceId, agentId)
    fun loadSubscriptionUsage(deviceId: String, agentId: String, force: Boolean = false) = workspace.loadSubscriptionUsage(deviceId, agentId, force)
    suspend fun loadAgentsForDevice(deviceId: String): List<AapAgentDescriptor> = deviceRpcActions.loadAgentsForDevice(deviceId)
    suspend fun inspectContextForDevice(deviceId: String, agentId: String?, cwd: String?, draftSelections: Map<String, AapSelectionUpdate>? = null): AapInspectContextResponse? = deviceRpcActions.inspectContextForDevice(deviceId, agentId, cwd, draftSelections)
    suspend fun listDeviceDirectory(deviceId: String, dirPath: String): FsListResponse = deviceRpcActions.listDeviceDirectory(deviceId, dirPath)
    suspend fun createDeviceDirectory(deviceId: String, dirPath: String, recursive: Boolean = false): FsMkdirResponse = deviceRpcActions.createDeviceDirectory(deviceId, dirPath, recursive)
    suspend fun readRemoteDeviceFileBytes(deviceId: String, path: String): ByteArray = deviceRpcActions.readRemoteDeviceFileBytes(deviceId, path)
    suspend fun createConversation(deviceId: String, agentId: String?, cwd: String?, initialPrompt: String?, attachments: List<LocalDraftAttachment> = emptyList(), selections: Map<String, AapSelectionUpdate> = emptyMap()) = conversationActions.createConversation(deviceId, agentId, cwd, initialPrompt, attachments, selections)
    internal fun syncLiveUpdateFromActive(deviceId: String, sessionId: String) = conversation.syncLiveUpdateFromActive(deviceId, sessionId)
    internal fun syncLiveUpdateFromMerged() = conversation.syncLiveUpdateFromMerged()
    fun startSasPairing(deviceId: String, deviceName: String) = deviceTrust.startSasPairing(deviceId, deviceName)
    fun confirmSasCodeMatch() = deviceTrust.confirmSasCodeMatch()
    fun dismissSasPairing() = deviceTrust.dismissSasPairing()
    internal suspend fun onClientRevokedFromTunnel(deviceId: String) = deviceTrust.onClientRevokedFromTunnel(deviceId)
    suspend fun removeLocalDeviceTrust(deviceId: String) = deviceTrust.removeLocalDeviceTrust(deviceId)
    fun requestUnpairDeviceConfirm(deviceId: String) = deviceTrust.requestUnpairDeviceConfirm(deviceId)
    fun dismissUnpairDeviceConfirm() = deviceTrust.dismissUnpairDeviceConfirm()
    fun confirmUnpairDevice(deviceId: String, revokeRemote: Boolean = false) = deviceTrust.confirmUnpairDevice(deviceId, revokeRemote)
    fun removeDeviceTrust(deviceId: String) = deviceTrust.removeDeviceTrust(deviceId)
    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse = deviceTrust.listDeviceShares(deviceId)
    suspend fun createDeviceShareInvite(deviceId: String, inviteeEmail: String? = null, expiresInHours: Int? = 168, maxUses: Int? = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES): CreateShareInviteResponse = deviceTrust.createDeviceShareInvite(deviceId, inviteeEmail, expiresInHours, maxUses)
    suspend fun disableAllDeviceSharing(deviceId: String, shares: List<DeviceShareMemberView>, invites: List<DeviceShareInviteView>): DeviceSync.DisableAllDeviceSharingResult = deviceTrust.disableAllDeviceSharing(deviceId, shares, invites)
    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean = deviceTrust.revokeDeviceShareInvite(deviceId, inviteId)
    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse = deviceTrust.revokeDeviceShare(deviceId, shareId)
    suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse = deviceTrust.previewShareInvite(token)
    suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse = deviceTrust.acceptShareInvite(token)
    suspend fun leaveSharedDevice(deviceId: String) = deviceTrust.leaveSharedDevice(deviceId)
    suspend fun deleteDevice(deviceId: String) = deviceTrust.deleteDevice(deviceId)
    fun requestNormalFallbackConfirm(deviceId: String) = deviceTrust.requestNormalFallbackConfirm(deviceId)
    fun dismissNormalFallbackConfirm(deviceId: String) = deviceTrust.dismissNormalFallbackConfirm(deviceId)
    fun confirmNormalModeFallback(deviceId: String) = deviceTrust.confirmNormalModeFallback(deviceId)
    fun retryEncryptedDevice(deviceId: String) = deviceTrust.retryEncryptedDevice(deviceId)
    fun copyToClipboard(text: String) = bridgeCoordinator.copyToClipboard(text)
    fun resolveConfirmOverlay(confirmed: Boolean) = bridgeCoordinator.resolveConfirmOverlay(confirmed)
    fun resolveMenuOverlay(selectedId: String?) = bridgeCoordinator.resolveMenuOverlay(selectedId)
    fun resolvePromptOverlay(value: String?) = bridgeCoordinator.resolvePromptOverlay(value)
    fun updateSortMode(mode: String) = settings.updateSortMode(mode)
    fun updateAppearance(mode: String) = settings.updateAppearance(mode)
    fun updateChatFontSize(value: String) = settings.updateChatFontSize(value)
    fun chromePrefsPayload(): Map<String, JsonElement> = bridgeCoordinator.chromePrefsPayload()
    fun broadcastChromePrefs() = bridgeCoordinator.broadcastChromePrefs()
    fun updateChatDetail(value: String) = settings.updateChatDetail(value)
    fun updateSubagentDetail(value: String) = settings.updateSubagentDetail(value)
    suspend fun fetchDriveQuota(): DriveQuotaResponse = settings.fetchDriveQuota()
    suspend fun listMcpGrants(): List<McpGrantItem> = settings.listMcpGrants()
    suspend fun revokeMcpGrant(grantId: String) = settings.revokeMcpGrant(grantId)
    fun updateComposerPlacement(mode: String) = settings.updateComposerPlacement(mode)
    fun updateSendWhileRunning(mode: String) = settings.updateSendWhileRunning(mode)
    fun clearOfflineCache() = settings.clearOfflineCache(cache) { navigation.showToast("离线缓存已清空") }
    fun updatePushEnabled(enabled: Boolean) = settings.updatePushEnabled(enabled)
    fun updateLiveUpdatesEnabled(enabled: Boolean) = settings.updateLiveUpdatesEnabled(enabled)
    fun updateOnlyWhenBackground(enabled: Boolean) = settings.updateOnlyWhenBackground(enabled)
    fun updateNotifyOnApproval(enabled: Boolean) = settings.updateNotifyOnApproval(enabled)
    fun updateNotifyOnQuestion(enabled: Boolean) = settings.updateNotifyOnQuestion(enabled)
    fun updateNotifyOnComplete(enabled: Boolean) = settings.updateNotifyOnComplete(enabled)
    fun updateNotifyOnError(enabled: Boolean) = settings.updateNotifyOnError(enabled)
    fun updateNotifySound(enabled: Boolean) = settings.updateNotifySound(enabled)
    fun updateNotifySharedActivity(enabled: Boolean) = settings.updateNotifySharedActivity(enabled)
    fun isSessionSilencedBySharedPref(deviceId: String, lastActorRole: String?, lastActorUserId: String?): Boolean = settings.isSessionSilencedBySharedPref(deviceId, lastActorRole, lastActorUserId)
    fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean = settings.isSessionUnreadVisible(session)
    fun syncPushPreferencesFromServer(force: Boolean = false) = settings.syncPushPreferencesFromServer(force)
    fun grantPrivacyConsent() = settings.grantPrivacyConsent()
    fun checkForAppUpdates(manual: Boolean = true) = appUpdateCoordinator.checkForAppUpdates(manual)
    fun downloadAppUpdate() = appUpdateCoordinator.downloadAppUpdate()
    fun cancelAppUpdateDownload() = appUpdateCoordinator.cancelAppUpdateDownload()
    fun installAppUpdate(activityContext: Context) = appUpdateCoordinator.installAppUpdate(activityContext)
    fun openStoreUpdatePage(activityContext: Context) = appUpdateCoordinator.openStoreUpdatePage(activityContext)
    fun ignoreAppUpdate() = appUpdateCoordinator.ignoreAppUpdate()
    fun updateAllowPrerelease(allow: Boolean) = appUpdateCoordinator.updateAllowPrerelease(allow)
    fun updateAutoDownload(enabled: Boolean) = appUpdateCoordinator.updateAutoDownload(enabled)
    fun showToast(message: String, tone: String = "default", actionLabel: String? = null, onAction: (() -> Unit)? = null) = navigation.showToast(message, tone, actionLabel, onAction)
    internal fun stopBackgroundTasksForDebugDemo() {
        kernel.workspaceSyncEngine.stopControlPlaneWatch()
        conversationRuntime.stopWatch(clearState = false)
        kernel.workspaceSyncEngine.cancelAllDeviceWatchers()
        kernel.lanTopology.disposeAllPeerScopes()
    }
    fun applyDebugDemoScreen(screen: String?) = debugDemoSeeder.applyDebugDemoScreen(screen)
    fun applyDebugUpdatePreview(mode: String?, demoScreen: String? = null) = debugDemoSeeder.applyDebugUpdatePreview(mode, demoScreen)

    companion object {
        private const val TAG = "AAv3State"
        const val NORMAL_DOWNGRADE_BLOCKED_MSG = "此设备已切换为标准保护，但本机仍要求端到端加密连接。"
    }
}
