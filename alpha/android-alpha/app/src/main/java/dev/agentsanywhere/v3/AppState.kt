package dev.agentsanywhere.v3

import android.app.Application
import android.content.Context
import android.net.Uri
import androidx.compose.runtime.Stable
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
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
import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceShareInviteView
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.DriveQuotaResponse
import dev.agentsanywhere.v3.core.auth.McpGrantItem
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.bridge.BridgeRoute
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.composer.ExportContextFilters
import dev.agentsanywhere.v3.core.composer.ExportSessionContextCallResult
import dev.agentsanywhere.v3.core.composer.InteractionToolContext
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.composer.SessionExportArtifact
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.FsEntry
import dev.agentsanywhere.v3.core.generated.FsListResponse
import dev.agentsanywhere.v3.core.generated.FsMkdirResponse
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanEndpointProber
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanHttpClient
import dev.agentsanywhere.v3.core.lan.LanPairingCoordinator
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanPeerStore
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.HiddenDeviceItems
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarSections
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.push.NotificationPreferences
import dev.agentsanywhere.v3.core.push.PushCoordinator
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.push.PushSyncState
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.ProjectDeviceLifecycleToken
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageEntry
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.data.KeystoreSecureStore
import dev.agentsanywhere.v3.platform.AndroidTelemetryHost
import dev.agentsanywhere.v3.push.LiveUpdateManager
import dev.agentsanywhere.v3.state.AppStateGraph
import dev.agentsanywhere.v3.state.LanModeCoordinator
import dev.anywherelabs.uikit.MenuRequest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement

/**
 * Application-wide composition root and thin reactive facade over the cohesive domain
 * coordinators in [dev.agentsanywhere.v3.state] (assembled by [AppStateGraph]).
 *
 * Preserves the exact public API consumed by Compose UI screens while delegating all domain
 * state and side effects to single-responsibility coordinators:
 * - `AuthAndAccountCoordinator`, `LanModeCoordinator`, `DeviceRegistryCoordinator`,
 *   `DeviceInfoAndUsageStore`, `DeviceWatchCoordinator`, `DeviceTrustAndPairingCoordinator`,
 *   `SidebarSessionStore`, `ConversationStreamCoordinator`, `ConversationActionsCoordinator`,
 *   `NavigationAndBridgeCoordinator`, `NotificationAndKeepAliveCoordinator`,
 *   `SettingsPreferencesStore`, `AppUpdateCoordinator`, `DebugDemoCoordinator`.
 */
@Stable
class AppState(
    app: Application,
    val webPool: WebViewPool,
) {
    val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val ioScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val bridgeScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val detachedUsageScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val prefs = app.getSharedPreferences("aa.v3.prefs", Context.MODE_PRIVATE)
    val secureStore = KeystoreSecureStore(app)
    val identityStore = ClientIdentityStore(secureStore)
    val auth = AuthSession(secureStore)
    val liveUpdates = LiveUpdateManager(app)
    val control = ControlPlaneClient(auth)

    private var cacheHydrationJob: Job? = null
    private var activeAccountScopeKey: String? = null
    private var backgroundedAtMs: Long? = null
    @Volatile private var isAppForegrounded = true
    @Volatile private var hasEnteredBackground = false

    private val graph: AppStateGraph = AppStateGraph(
        app = app,
        webPool = webPool,
        prefs = prefs,
        scope = scope,
        ioScope = ioScope,
        bridgeScope = bridgeScope,
        detachedUsageScope = detachedUsageScope,
        secureStore = secureStore,
        identityStore = identityStore,
        auth = auth,
        liveUpdates = liveUpdates,
        control = control,
        lifecycleHost = object : AppStateGraph.LifecycleHost {
            override val isAppForegrounded: Boolean get() = this@AppState.isAppForegrounded
            override val activeAccountScopeKey: String? get() = this@AppState.activeAccountScopeKey
            override fun onAuthStateChanged(next: AuthState) = this@AppState.onAuthStateChanged(next)
            override fun onActivateLanOnlyWorkspaceScope() = activateLanOnlyWorkspaceScope()
            override fun onNavigateToPushDestination(dest: PushNotificationDestination) = navigateToPushDestination(dest)
            override suspend fun onCloseBackgroundSocketsNow() = closeBackgroundSocketsNow()
        },
    )

    init {
        graph.startAll()
    }

    // ── Account Scope & Process Lifecycle Orchestration ──

    private fun onAuthStateChanged(next: AuthState) {
        when (next) {
            AuthState.SignedOut -> {
                activeAccountScopeKey = null
                graph.authCoordinator.resetWebOriginOnSignOut()
                cacheHydrationJob?.cancel()
                cacheHydrationJob = null
                graph.conversationStream.stopConversationWatch(clearState = true)
                graph.deviceRegistry.resetForSignedOut()
                graph.lan.resetForSignedOut()
                graph.settings.clearSharedDeviceColors()
                graph.sidebar.switchAccount(DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE, resetMergeState = true)
                graph.trust.resetForAccountChange()
                graph.navBridge.resetForSignedOut()
                graph.notifications.resetForSignedOut()
                scope.launch {
                    control.close()
                    graph.tunnelPool.closeAll()
                }
                if (graph.lan.lanOnlyMode) {
                    activateLanOnlyWorkspaceScope()
                } else {
                    graph.deviceRegistry.recomputeUnifiedDevices(notifyWebViews = false)
                }
            }
            is AuthState.SignedIn -> {
                val accountScope = auth.accountScopeKey()
                // Token refreshes & profile updates re-emit `AuthState.SignedIn` for the SAME account:
                // NEVER tear down active `controlWatchJob` / `tunnelPool` / watchers mid-flight!
                if (activeAccountScopeKey == accountScope) return

                activeAccountScopeKey = accountScope
                cacheHydrationJob?.cancel()
                cacheHydrationJob = null
                graph.conversationStream.stopConversationWatch(clearState = true)
                graph.deviceRegistry.resetForSignedIn()
                graph.lan.resetForSignedIn()
                graph.navBridge.cancelAllBridgeStreams()
                graph.rebindAccountServices(accountScope, purgeLegacyImmediately = false)
                graph.settings.loadSharedDeviceColorsForAccount(accountScope)
                graph.sidebar.switchAccount(accountScope, resetMergeState = false)
                graph.trust.resetForAccountChange()
                graph.notifications.resetForSignedIn(accountScope)
                graph.navBridge.wireMainBridge()

                val targetScopeKey = accountScope
                val targetCache = graph.cache
                val targetTrustStore = graph.trustStore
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
                    graph.deviceRegistry.addActivatedEncryptedDevices(localE2eeIds)
                    graph.trust.bumpTrustStoreRevision()
                    if (graph.deviceRegistry.hydrateCachedCloudDevicesIfUnloaded(cachedDevices)) {
                        graph.sidebar.hydrateCachedSlices(slices)
                    }
                }

                graph.deviceRegistry.startControlPlaneSync()
                graph.authCoordinator.syncAccountProfile(force = false)
                graph.notifications.syncPush()
                graph.notifications.syncPushPreferencesFromServer(force = true)
                graph.notifications.publishPushRuntimeSnapshot()
                graph.authCoordinator.consumePendingShareInviteOnSignIn()
                graph.notifications.flushPendingPushDestinations()
            }
        }
    }

    private fun activateLanOnlyWorkspaceScope() {
        activeAccountScopeKey = LanModeCoordinator.LAN_ONLY_CACHE_SCOPE
        graph.sidebar.switchAccount(LanModeCoordinator.LAN_ONLY_CACHE_SCOPE, resetMergeState = false)
        graph.rebindAccountServices(LanModeCoordinator.LAN_ONLY_CACHE_SCOPE, purgeLegacyImmediately = true)
        graph.navBridge.wireMainBridge()

        graph.lan.prepareLanOnlyDirectPeers()
        graph.deviceRegistry.setDevicesLoadedForLanOnly()
        graph.deviceRegistry.recomputeUnifiedDevices(notifyWebViews = false)
        if (graph.deviceRegistry.devices.isNotEmpty()) {
            val slices = graph.cache.allSessionSlices(graph.deviceRegistry.devices.map { it.id })
            graph.sidebar.hydrateCachedSlices(slices)
        }
        graph.lan.connectAllLanDirectPeers(forceRefresh = false)
        graph.notifications.publishPushRuntimeSnapshot()
        graph.notifications.flushPendingPushDestinations()
    }

    private suspend fun closeBackgroundSocketsNow() {
        graph.deviceWatch.cancelAllDeviceWatchers()
        graph.conversationStream.stopForBackgroundSocketClose()
        graph.deviceRegistry.stopControlWatch()
        graph.navBridge.cancelAllBridgeStreams()
        control.close()
        graph.tunnelPool.closeAll()
    }

    private fun navigateToPushDestination(dest: PushNotificationDestination) {
        val sid = dest.sessionId
        if (!dest.encryptedDevice && !sid.isNullOrBlank()) {
            openConversation(dest.deviceId, sid)
        } else {
            openDevice(dest.deviceId)
        }
    }

    fun onForeground() {
        isAppForegrounded = true
        graph.notifications.onForegroundWake()
        if (graph.debugDemo.debugDemoActive) return
        graph.telemetry.onForeground()
        graph.appUpdate.resumePendingApkInstallIfPermitted(webPool.currentActivityOrApp)
        if (hasEnteredBackground) {
            graph.appUpdate.maybeRunPeriodicUpdateCheckOnForeground()
        }
        if (!canEnterWorkspace) return
        if (!hasEnteredBackground) {
            graph.notifications.evaluateBackgroundKeepAlive()
            return
        }
        hasEnteredBackground = false
        val awayDurationMs = backgroundedAtMs?.let { (System.currentTimeMillis() - it).coerceAtLeast(0L) } ?: 0L
        backgroundedAtMs = null
        graph.conversationStream.prepareForForegroundResume(awayDurationMs)
        graph.notifications.evaluateBackgroundKeepAlive()
        if (isSignedInCloud) {
            graph.authCoordinator.syncAccountProfile(force = false)
            graph.notifications.syncPushPreferencesFromServer(force = false)
        }
        scope.launch {
            graph.deviceRegistry.recoverConnections(forceWatcherRestart = true, awayDurationMs = awayDurationMs)
        }
    }

    fun onActivityResumed(activityContext: Context) {
        if (graph.debugDemo.debugDemoActive) return
        graph.appUpdate.resumePendingApkInstallIfPermitted(activityContext)
    }

    /** Immediately wakes watch streams & refreshes projects on Android network recovery. */
    fun onNetworkAvailable() {
        if (!isAppForegrounded || graph.debugDemo.debugDemoActive || !canEnterWorkspace) return
        scope.launch {
            graph.deviceRegistry.recoverConnections(forceWatcherRestart = true, awayDurationMs = 0L)
        }
    }

    fun onBackground() {
        isAppForegrounded = false
        graph.notifications.publishPushRuntimeSnapshot()
        hasEnteredBackground = true
        backgroundedAtMs = System.currentTimeMillis()
        if (graph.debugDemo.debugDemoActive) return
        graph.telemetry.onBackground()
        graph.deviceWatch.stopDeviceWatchersOnly()
        if (graph.notifications.shouldKeepSocketsAliveInBackground()) {
            graph.notifications.cancelBackgroundIdleClose()
            return
        }
        graph.deviceWatch.stopSessionWatchersOnly()
        graph.notifications.scheduleBackgroundIdleClose()
    }

    // ── Core Service & Auth / Sharing Facade ──
    val telemetry: AndroidTelemetryHost get() = graph.telemetry
    val trustStore: TrustStore get() = graph.trustStore
    val cache: LocalCache get() = graph.cache
    val tunnelPool: DeviceTunnelPool get() = graph.tunnelPool
    val sasCoordinator: SasPairingCoordinator get() = graph.sasCoordinator
    val attachmentTransfer: AttachmentTransferService get() = graph.attachmentTransfer
    val subscriptionUsageStore: SubscriptionUsageStore get() = graph.subscriptionUsageStore
    val lanPeerStore: LanPeerStore get() = graph.lan.lanPeerStore
    val lanHttpClient: LanHttpClient get() = graph.lan.lanHttpClient
    val lanProber: LanEndpointProber get() = graph.lan.lanProber
    val lanPairingCoordinator: LanPairingCoordinator get() = graph.lan.lanPairingCoordinator
    val pushCoordinator: PushCoordinator get() = graph.notifications.pushCoordinator
    val deviceLabel: String get() = graph.deviceLabel

    val authResolved: Boolean get() = graph.authCoordinator.authResolved
    val authState: AuthState get() = graph.authCoordinator.authState
    val isSignedInCloud: Boolean get() = graph.authCoordinator.isSignedInCloud
    val lanOnlyMode: Boolean get() = graph.lan.lanOnlyMode
    val canEnterWorkspace: Boolean get() = graph.canEnterWorkspace
    val serverWebOrigin: String? get() = graph.authCoordinator.serverWebOrigin
    val currentUserAvatarUrl: String? get() = graph.authCoordinator.currentUserAvatarUrl
    var shareAcceptToken: String?
        get() = graph.authCoordinator.shareAcceptToken
        set(value) { graph.authCoordinator.shareAcceptToken = value }
    var pendingShareInviteToken: String?
        get() = graph.authCoordinator.pendingShareInviteToken
        set(value) { graph.authCoordinator.pendingShareInviteToken = value }
    var pendingShareServerOrigin: String?
        get() = graph.authCoordinator.pendingShareServerOrigin
        set(value) { graph.authCoordinator.pendingShareServerOrigin = value }

    fun resolveAvatarUrl(raw: String?): String? = graph.authCoordinator.resolveAvatarUrl(raw)
    fun recordServerWebOrigin(serverUrl: String, webOrigin: String?) = graph.authCoordinator.recordServerWebOrigin(serverUrl, webOrigin)
    suspend fun ensureServerWebOriginLoaded(serverUrl: String) = graph.authCoordinator.ensureServerWebOriginLoaded(serverUrl)
    fun resolveHelpCenterUrl(slug: String? = null): String = graph.authCoordinator.resolveHelpCenterUrl(slug)
    fun syncAccountProfile(force: Boolean = false) = graph.authCoordinator.syncAccountProfile(force)
    suspend fun signInLocal(serverUrl: String, email: String, password: String) = graph.authCoordinator.signInLocal(serverUrl, email, password)
    suspend fun enterSignedInWorkspace() = graph.authCoordinator.enterSignedInWorkspace()
    suspend fun prepareOidcAuthorizeUrl(serverUrl: String): String = graph.authCoordinator.prepareOidcAuthorizeUrl(serverUrl)
    suspend fun launchOidc(context: Context, serverUrl: String, darkTheme: Boolean) = graph.authCoordinator.launchOidc(context, serverUrl, darkTheme)
    fun handleDeepLink(uri: Uri) = graph.authCoordinator.handleDeepLink(uri)
    fun openShareInvite(token: String, serverOrigin: String? = null) = graph.authCoordinator.openShareInvite(token, serverOrigin)
    fun dismissShareAcceptSheet() = graph.authCoordinator.dismissShareAcceptSheet()
    fun switchAccountForShareInvite(token: String) = graph.authCoordinator.switchAccountForShareInvite(token)
    fun signOut() = graph.authCoordinator.signOut()
    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse = graph.authCoordinator.listDeviceShares(deviceId)
    suspend fun createDeviceShareInvite(
        deviceId: String,
        inviteeEmail: String? = null,
        expiresInHours: Int? = 168,
        maxUses: Int? = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
    ): CreateShareInviteResponse = graph.authCoordinator.createDeviceShareInvite(deviceId, inviteeEmail, expiresInHours, maxUses)
    suspend fun disableAllDeviceSharing(
        deviceId: String,
        shares: List<DeviceShareMemberView>,
        invites: List<DeviceShareInviteView>,
    ): DeviceSync.DisableAllDeviceSharingResult = graph.authCoordinator.disableAllDeviceSharing(deviceId, shares, invites)
    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean = graph.authCoordinator.revokeDeviceShareInvite(deviceId, inviteId)
    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse = graph.authCoordinator.revokeDeviceShare(deviceId, shareId)
    suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse = graph.authCoordinator.previewShareInvite(token)
    suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse = graph.authCoordinator.acceptShareInvite(token)
    suspend fun leaveSharedDevice(deviceId: String) = graph.authCoordinator.leaveSharedDevice(deviceId)

    // ── LAN Mode & Relayed Peers Facade ──
    val lanDirectPeers: List<LanPeerRecord> get() = graph.lan.lanDirectPeers
    val lanRuntimeById: Map<String, LanPeerRuntimeState> get() = graph.lan.lanRuntimeById
    val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = graph.lan.lanRelayedByHost
    val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = graph.lan.cloudRelayedByHost
    val lanRelayedPeers: List<LanRelayedPeerEntry> get() = graph.lan.lanRelayedPeers
    val primaryLanHost: LanPeerRecord? get() = graph.lan.primaryLanHost
    var addLanDeviceSheetOpen: Boolean
        get() = graph.lan.addLanDeviceSheetOpen
        set(value) { graph.lan.addLanDeviceSheetOpen = value }
    var addLanFromSignIn: Boolean
        get() = graph.lan.addLanFromSignIn
        set(value) { graph.lan.addLanFromSignIn = value }
    var pendingLanPairingUri: String?
        get() = graph.lan.pendingLanPairingUri
        set(value) { graph.lan.pendingLanPairingUri = value }
    val debugLanConnectInitialMode: String? get() = graph.lan.debugLanConnectInitialMode

    fun isLanDirectDevice(deviceId: String): Boolean = graph.lan.isLanDirectDevice(deviceId)
    fun isLanRelayedDevice(deviceId: String): Boolean = graph.lan.isLanRelayedDevice(deviceId)
    fun isCloudRelayedLanDevice(deviceId: String): Boolean = graph.lan.isCloudRelayedLanDevice(deviceId)
    fun isLanDevice(deviceId: String): Boolean = graph.lan.isLanDevice(deviceId)
    fun isLocalLanDevice(deviceId: String): Boolean = graph.lan.isLocalLanDevice(deviceId)
    fun requiresCloudE2eeRedaction(deviceId: String): Boolean = graph.lan.requiresCloudE2eeRedaction(deviceId)
    fun lanDeviceMeta(deviceId: String): LanDeviceMeta? = graph.lan.lanDeviceMeta(deviceId)
    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) = graph.lan.openAddLanDeviceSheet(initialUri, fromSignIn)
    fun closeAddLanDeviceSheet() = graph.lan.closeAddLanDeviceSheet()
    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) = graph.lan.enterLanOnlyMode(openAddIfEmpty)
    fun disconnectLanAndReturnToSignIn() = graph.lan.disconnectLanAndReturnToSignIn()
    fun exitLanOnlyModeToSignIn() = graph.lan.disconnectLanAndReturnToSignIn()
    suspend fun completeLanPeerPaired(
        record: LanPeerRecord,
        endpoint: LanEndpoint,
        hello: LanHelloPayload,
        activateImmediately: Boolean = false,
    ): String? = graph.lan.completeLanPeerPaired(record, endpoint, hello, activateImmediately)
    fun enterPairedLanWorkspace(deviceId: String? = null) = graph.lan.enterPairedLanWorkspace(deviceId)
    fun reconnectLanPeer(deviceId: String) = graph.lan.reconnectLanPeer(deviceId)
    fun removeLanPeer(deviceId: String) = graph.lan.removeLanPeer(deviceId)
    fun connectAllLanDirectPeers(forceRefresh: Boolean = false) = graph.lan.connectAllLanDirectPeers(forceRefresh)
    fun connectLanDirectPeer(peerDeviceId: String, forceRefresh: Boolean = false) = graph.lan.connectLanDirectPeer(peerDeviceId, forceRefresh)
    suspend fun refreshLanJumpPeers(hostDeviceId: String) = graph.lan.refreshLanJumpPeers(hostDeviceId)
    suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null) = graph.lan.refreshCloudRelayedPeers(hostDeviceId)

    // ── Device Registry, Watchers & Usage Facade ──
    val cloudDevices: List<ListDevicesResponseDeviceRecord> get() = graph.deviceRegistry.cloudDevices
    val devices: List<ListDevicesResponseDeviceRecord> get() = graph.deviceRegistry.devices
    val devicesLoaded: Boolean get() = graph.deviceRegistry.devicesLoaded
    val devicesError: String? get() = graph.deviceRegistry.devicesError
    val deviceInfoById: Map<String, CachedDeviceInfoState> get() = graph.deviceInfo.deviceInfoById
    val deviceUsageSupportedAgents: Map<String, Set<String>> get() = graph.deviceInfo.deviceUsageSupportedAgents
    val deviceAgentMetadataLoaded: Set<String> get() = graph.deviceInfo.deviceAgentMetadataLoaded
    val sortModeByDevice: Map<String, SessionSortMode> get() = graph.deviceInfo.sortModeByDevice
    val encryptedConnectionErrorByDevice: Map<String, String> get() = graph.deviceRegistry.encryptedConnectionErrorByDevice
    val subscriptionUsageRevision: Int get() = graph.deviceInfo.subscriptionUsageRevision
    val connectivityEpoch: Int get() = graph.deviceRegistry.connectivityEpoch
    var lastError: String?
        get() = graph.deviceRegistry.lastError
        set(value) { graph.deviceRegistry.lastError = value }

    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean = graph.deviceRegistry.isSharedDevice(device)
    fun isSharedDevice(deviceId: String): Boolean = graph.deviceRegistry.isSharedDevice(deviceId)
    fun resolveDeviceColor(deviceId: String): String? = graph.deviceRegistry.resolveDeviceColor(deviceId)
    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = graph.deviceRegistry.isDeviceAccessible(device)
    fun resolveDeviceName(deviceId: String): String = graph.deviceInfo.resolveDeviceName(deviceId)
    fun pairedClientsRevision(deviceId: String): Int = graph.deviceInfo.pairedClientsRevision(deviceId)
    fun subscriptionUsageSupported(deviceId: String, agentId: String): Boolean? = graph.deviceInfo.subscriptionUsageSupported(deviceId, agentId)
    fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) =
        graph.deviceInfo.updateAgentUsageCapabilities(deviceId, agents)
    fun recordAgentUsageSupport(deviceId: String, agentId: String, supported: Boolean) =
        graph.deviceInfo.recordAgentUsageSupport(deviceId, agentId, supported)
    suspend fun ensureAgentUsageCapabilities(deviceId: String) = graph.deviceInfo.ensureAgentUsageCapabilities(deviceId)
    fun activateEncryptedDevice(deviceId: String) = graph.deviceRegistry.activateEncryptedDevice(deviceId)
    suspend fun watchAgentsForDevice(deviceId: String, onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit) =
        graph.deviceWatch.watchAgentsForDevice(deviceId, onAgentsUpdated)
    suspend fun updateDeviceAppearance(deviceId: String, name: String? = null, hasColor: Boolean = false, color: String? = null) =
        graph.deviceInfo.updateDeviceAppearance(deviceId, name, hasColor, color)
    suspend fun refreshDeviceTelemetryInfo(deviceId: String) = graph.deviceInfo.refreshDeviceTelemetryInfo(deviceId)
    suspend fun updateDeviceTelemetry(deviceId: String, enabled: Boolean) = graph.deviceInfo.updateDeviceTelemetry(deviceId, enabled)
    suspend fun deleteDevice(deviceId: String) = graph.deviceRegistry.deleteDevice(deviceId)
    fun refreshNow() = graph.deviceRegistry.refreshNow()
    suspend fun refreshAllSessions() = graph.deviceRegistry.refreshAllSessions()
    suspend fun refreshDeviceProjects(deviceId: String) = graph.deviceWatch.refreshDeviceProjects(deviceId)
    suspend fun fetchSubscriptionUsage(deviceId: String, agentId: String, refresh: Boolean = false): SubscriptionUsageResponse =
        graph.deviceInfo.fetchSubscriptionUsage(deviceId, agentId, refresh)
    fun subscriptionUsageEntry(deviceId: String?, agentId: String?): SubscriptionUsageEntry =
        graph.deviceInfo.subscriptionUsageEntry(deviceId, agentId)
    fun loadSubscriptionUsage(deviceId: String, agentId: String, force: Boolean = false) =
        graph.deviceInfo.loadSubscriptionUsage(deviceId, agentId, force)

    // ── Trust, SAS Pairing & Anti-Downgrade Facade ──
    val trustStoreRevision: Int get() = graph.trust.trustStoreRevision
    val dismissedNormalFallbackIds: Set<String> get() = graph.trust.dismissedNormalFallbackIds
    val manualNormalFallbackDeviceId: String? get() = graph.trust.manualNormalFallbackDeviceId
    val confirmingNormalFallback: Boolean get() = graph.trust.confirmingNormalFallback
    val unpairConfirmDeviceId: String? get() = graph.trust.unpairConfirmDeviceId
    val unpairingDevice: Boolean get() = graph.trust.unpairingDevice
    val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord> get() = graph.trust.normalModeDowngradeDevices
    val activeNormalFallbackDevice: ListDevicesResponseDeviceRecord? get() = graph.trust.activeNormalFallbackDevice
    var sasPairingSheet: SasPairingUiState?
        get() = graph.trust.sasPairingSheet
        set(value) { graph.trust.sasPairingSheet = value }

    fun isDevicePaired(deviceId: String): Boolean = graph.trust.isDevicePaired(deviceId)
    fun isRemoteEncryptedDevice(device: ListDevicesResponseDeviceRecord): Boolean = graph.trust.isRemoteEncryptedDevice(device)
    fun isIsolatedSidebarDevice(device: ListDevicesResponseDeviceRecord): Boolean = graph.trust.isIsolatedSidebarDevice(device)
    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean = graph.trust.isDeviceNormalDowngraded(device)
    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean = graph.trust.isDeviceDowngraded(device)
    fun startSasPairing(deviceId: String, deviceName: String) = graph.trust.startSasPairing(deviceId, deviceName)
    fun confirmSasCodeMatch() = graph.trust.confirmSasCodeMatch()
    fun dismissSasPairing() = graph.trust.dismissSasPairing()
    internal suspend fun onClientRevokedFromTunnel(deviceId: String) = graph.trust.onClientRevokedFromTunnel(deviceId)
    suspend fun removeLocalDeviceTrust(deviceId: String) = graph.trust.removeLocalDeviceTrust(deviceId)
    fun requestUnpairDeviceConfirm(deviceId: String) = graph.trust.requestUnpairDeviceConfirm(deviceId)
    fun dismissUnpairDeviceConfirm() = graph.trust.dismissUnpairDeviceConfirm()
    fun confirmUnpairDevice(deviceId: String, revokeRemote: Boolean = false) = graph.trust.confirmUnpairDevice(deviceId, revokeRemote)
    fun removeDeviceTrust(deviceId: String) = graph.trust.removeDeviceTrust(deviceId)
    fun requestNormalFallbackConfirm(deviceId: String) = graph.trust.requestNormalFallbackConfirm(deviceId)
    fun dismissNormalFallbackConfirm(deviceId: String) = graph.trust.dismissNormalFallbackConfirm(deviceId)
    fun confirmNormalModeFallback(deviceId: String) = graph.trust.confirmNormalModeFallback(deviceId)
    fun retryEncryptedDevice(deviceId: String) = graph.trust.retryEncryptedDevice(deviceId)

    // ── Sidebar, Projects & Unified Hide / Recovery Facade ──
    val mergeState: SessionMergeState get() = graph.sidebar.mergeState
    val projectsByDevice: Map<String, List<SidebarProjectInput>> get() = graph.sidebar.projectsByDevice
    val mergedSessions: List<MergedSessionSummary> get() = graph.sidebar.mergedSessions
    val visibleMergedSessions: List<MergedSessionSummary> get() = graph.sidebar.visibleMergedSessions

    fun sidebarSections(deviceIds: List<String>, filterDeviceId: String = "all", filterAgentId: String = "all"): SidebarSections =
        graph.sidebar.sidebarSections(deviceIds, filterDeviceId, filterAgentId)
    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems = graph.sidebar.hiddenItemsForDevice(deviceId)
    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) = graph.sidebar.hideProject(deviceId, projectId, cwd, name)
    fun restoreProject(deviceId: String, projectId: String, restorePinned: Boolean = false, lifecycle: ProjectDeviceLifecycleToken? = null) =
        graph.sidebar.restoreProject(deviceId, projectId, restorePinned, lifecycle)
    fun hideSession(deviceId: String, sessionId: String) = graph.sidebar.hideSession(deviceId, sessionId)
    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) =
        graph.sidebar.restoreSession(deviceId, sessionId, restorePinned)
    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) = graph.sidebar.togglePinSession(deviceId, sessionId, pinned)
    fun renameSession(deviceId: String, sessionId: String, newTitle: String) = graph.sidebar.renameSession(deviceId, sessionId, newTitle)
    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) =
        graph.sidebar.togglePinProject(deviceId, projectId, cwd, name, pinned)
    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) =
        graph.sidebar.renameProject(deviceId, projectId, cwd, currentName, newName)
    fun createProject(deviceId: String, cwd: String, name: String? = null) = graph.sidebar.createProject(deviceId, cwd, name)
    fun markAllSessionsRead() = graph.sidebar.markAllSessionsRead()

    // ── Active Conversation, Composer & Device FS Facade ──
    val activeSession: AapSession? get() = graph.conversationStream.activeSession
    val activeLoadState: AapLoadState? get() = graph.conversationStream.activeLoadState
    val activeInteractions: List<AapInteraction> get() = graph.conversationStream.activeInteractions
    val activeQueued: List<AapQueuedMessage> get() = graph.conversationStream.activeQueued
    val activeSlots: List<AapSlotSummary> get() = graph.conversationStream.activeSlots
    val activeSnapshotRaw: JsonElement? get() = graph.conversationStream.activeSnapshotRaw
    val activeToolItems: Map<String, JsonElement> get() = graph.conversationStream.activeToolItems
    val activeTodoEntries: List<AapChecklistEntry>? get() = graph.conversationStream.activeTodoEntries
    val activeTodoLoading: Boolean get() = graph.conversationStream.activeTodoLoading
    val activeTodoError: String? get() = graph.conversationStream.activeTodoError
    val activeConversationStale: Boolean get() = graph.conversationStream.activeConversationStale
    val activeConversationSyncPhase: ConversationSyncPhase get() = graph.conversationStream.activeConversationSyncPhase
    val debugSyncPhaseOverride: ConversationSyncPhase? get() = graph.conversationStream.debugSyncPhaseOverride
    val isSendingMessage: Boolean get() = graph.conversationActions.isSendingMessage
    val isUploadingAttachment: Boolean get() = graph.conversationActions.isUploadingAttachment
    val isContinuingWithProvider: Boolean get() = graph.conversationActions.isContinuingWithProvider
    val primaryChecklistSlot: AapSlotSummary? get() = graph.conversationStream.primaryChecklistSlot
    val checklistProgress: AapChecklistProgress? get() = graph.conversationStream.checklistProgress
    val showsTodoPill: Boolean get() = graph.conversationStream.showsTodoPill
    var activeConversationErrorBanner: String?
        get() = graph.conversationStream.activeConversationErrorBanner
        set(value) { graph.conversationStream.activeConversationErrorBanner = value }
    var pendingRecalledDraft: RecalledQueuedDraft?
        get() = graph.conversationActions.pendingRecalledDraft
        set(value) { graph.conversationActions.pendingRecalledDraft = value }
    var pendingRestoredDraft: PendingRestoredDraft?
        get() = graph.conversationActions.pendingRestoredDraft
        set(value) { graph.conversationActions.pendingRestoredDraft = value }
    var pendingPickedAttachments: List<LocalDraftAttachment>
        get() = graph.conversationActions.pendingPickedAttachments
        set(value) { graph.conversationActions.pendingPickedAttachments = value }

    fun reconnectActiveConversation(force: Boolean = true) = graph.conversationStream.reconnectActiveConversation(force)
    fun applyDebugSyncPhasePreview(mode: String?) = graph.conversationStream.applyDebugSyncPhasePreview(mode)
    fun startWatchingTodoSlot(slotId: String) = graph.conversationStream.startWatchingTodoSlot(slotId)
    fun stopWatchingTodoSlot() = graph.conversationStream.stopWatchingTodoSlot()
    fun toolContextFor(interaction: AapInteraction): InteractionToolContext = graph.conversationStream.toolContextFor(interaction)
    fun sendMessage(
        text: String,
        attachments: List<LocalDraftAttachment> = emptyList(),
        delivery: String = "auto",
        restoreOnFailure: PendingRestoredDraft? = null,
    ) = graph.conversationActions.sendMessage(text, attachments, delivery, restoreOnFailure)
    fun executeSlashCommand(command: AapCommand, args: String? = null) = graph.conversationActions.executeSlashCommand(command, args)
    fun compactActiveContext() = graph.conversationActions.compactActiveContext()
    fun forkActiveSession() = graph.conversationActions.forkActiveSession()
    fun continueActiveSessionWithProvider(providerId: String, providerName: String) =
        graph.conversationActions.continueActiveSessionWithProvider(providerId, providerName)
    fun reloadActiveSession() = graph.conversationActions.reloadActiveSession()
    fun exportLoadedMessagesJson() = graph.conversationActions.exportLoadedMessagesJson()
    suspend fun exportSessionContext(
        deviceId: String,
        sessionId: String,
        maxTurns: Int?,
        filters: ExportContextFilters,
    ): ExportSessionContextCallResult = graph.conversationActions.exportSessionContext(deviceId, sessionId, maxTurns, filters)
    fun shareExportArtifact(artifact: SessionExportArtifact, mimeType: String = "text/markdown") =
        graph.conversationActions.shareExportArtifact(artifact, mimeType)
    fun handoffContextToNewSession(artifact: SessionExportArtifact) = graph.conversationActions.handoffContextToNewSession(artifact)
    fun uploadFilesToDrive(files: List<LocalDraftAttachment>, folder: String) = graph.conversationActions.uploadFilesToDrive(files, folder)
    fun interruptActiveTurn() = graph.conversationActions.interruptActiveTurn()
    fun respondInteraction(interactionId: String, actionId: String, input: JsonElement? = null) =
        graph.conversationActions.respondInteraction(interactionId, actionId, input)
    fun updateSelection(selectionId: String, update: AapSelectionUpdate) = graph.conversationActions.updateSelection(selectionId, update)
    fun cancelQueued(queueId: String) = graph.conversationActions.cancelQueued(queueId)
    fun promoteQueued(queueId: String, mode: String = "steer") = graph.conversationActions.promoteQueued(queueId, mode)
    fun recallQueuedForEdit(queued: AapQueuedMessage) = graph.conversationActions.recallQueuedForEdit(queued)
    suspend fun searchDeviceFiles(deviceId: String, cwd: String, query: String): List<String> =
        graph.conversationActions.searchDeviceFiles(deviceId, cwd, query)
    suspend fun searchDeviceFileEntries(deviceId: String, cwd: String, query: String, maxResults: Long = 50L): List<FsEntry> =
        graph.conversationActions.searchDeviceFileEntries(deviceId, cwd, query, maxResults)
    suspend fun loadAgentsForDevice(deviceId: String): List<AapAgentDescriptor> = graph.conversationActions.loadAgentsForDevice(deviceId)
    suspend fun inspectContextForDevice(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        draftSelections: Map<String, AapSelectionUpdate>? = null,
    ): AapInspectContextResponse? = graph.conversationActions.inspectContextForDevice(deviceId, agentId, cwd, draftSelections)
    suspend fun listDeviceDirectory(deviceId: String, dirPath: String): FsListResponse = graph.conversationActions.listDeviceDirectory(deviceId, dirPath)
    suspend fun createDeviceDirectory(deviceId: String, dirPath: String, recursive: Boolean = false): FsMkdirResponse =
        graph.conversationActions.createDeviceDirectory(deviceId, dirPath, recursive)
    suspend fun readRemoteDeviceFileBytes(deviceId: String, path: String): ByteArray = graph.conversationActions.readRemoteDeviceFileBytes(deviceId, path)
    suspend fun createConversation(
        deviceId: String,
        agentId: String?,
        cwd: String?,
        initialPrompt: String?,
        attachments: List<LocalDraftAttachment> = emptyList(),
        selections: Map<String, AapSelectionUpdate> = emptyMap(),
    ) = graph.conversationActions.createConversation(deviceId, agentId, cwd, initialPrompt, attachments, selections)

    // ── Navigation, Sheets, Overlays & WebView Bridge Facade ──
    val destination: PrimaryDestination get() = graph.navBridge.destination
    val mainHasActiveTerminals: Boolean get() = graph.navBridge.mainHasActiveTerminals
    val sheetHasActiveTerminals: Boolean get() = graph.navBridge.sheetHasActiveTerminals
    var drawerOpen: Boolean
        get() = graph.navBridge.drawerOpen
        set(value) { graph.navBridge.drawerOpen = value }
    var splitSidebarOpen: Boolean
        get() = graph.navBridge.splitSidebarOpen
        set(value) { graph.navBridge.splitSidebarOpen = value }
    var panelSheet: PanelSheetState?
        get() = graph.navBridge.panelSheet
        set(value) { graph.navBridge.panelSheet = value }
    var complexWebSheet: ComplexWebSheetState?
        get() = graph.navBridge.complexWebSheet
        set(value) { graph.navBridge.complexWebSheet = value }
    var deviceSettingsRequest: DeviceSettingsRequest?
        get() = graph.navBridge.deviceSettingsRequest
        set(value) { graph.navBridge.deviceSettingsRequest = value }
    var settingsOpen: Boolean
        get() = graph.navBridge.settingsOpen
        set(value) { graph.navBridge.settingsOpen = value }
    var pendingSettingsSection: String?
        get() = graph.navBridge.pendingSettingsSection
        set(value) { graph.navBridge.pendingSettingsSection = value }
    var onSettingsWebNav: ((tab: String, path: String?, slotId: String?) -> Boolean)?
        get() = graph.navBridge.onSettingsWebNav
        set(value) { graph.navBridge.onSettingsWebNav = value }
    var onDeviceSettingsWebNav: ((tab: String) -> Boolean)?
        get() = graph.navBridge.onDeviceSettingsWebNav
        set(value) { graph.navBridge.onDeviceSettingsWebNav = value }
    var newConversationOpen: Boolean
        get() = graph.navBridge.newConversationOpen
        set(value) { graph.navBridge.newConversationOpen = value }
    var newSessionPrefill: NewSessionPrefill
        get() = graph.navBridge.newSessionPrefill
        set(value) { graph.navBridge.newSessionPrefill = value }
    var sessionDetailsOpen: Boolean
        get() = graph.navBridge.sessionDetailsOpen
        set(value) { graph.navBridge.sessionDetailsOpen = value }
    var exportContextOpen: Boolean
        get() = graph.navBridge.exportContextOpen
        set(value) { graph.navBridge.exportContextOpen = value }
    var renameSessionPrompt: Triple<String, String, String>?
        get() = graph.navBridge.renameSessionPrompt
        set(value) { graph.navBridge.renameSessionPrompt = value }
    var activeMenu: MenuRequest?
        get() = graph.navBridge.activeMenu
        set(value) { graph.navBridge.activeMenu = value }
    var activeOverlay: ActiveNativeOverlay?
        get() = graph.navBridge.activeOverlay
        set(value) { graph.navBridge.activeOverlay = value }
    var toast: ToastBanner?
        get() = graph.navBridge.toast
        set(value) { graph.navBridge.toast = value }

    fun acquireSheetBridge(): NativeWebViewBridge = graph.navBridge.acquireSheetBridge()
    fun closePanelSheet() = graph.navBridge.closePanelSheet()
    fun closeComplexWebSheet() = graph.navBridge.closeComplexWebSheet()
    fun closeDeviceSettingsSheet() = graph.navBridge.closeDeviceSettingsSheet()
    fun releaseSettingsSheetBridgeIfIdle() = graph.navBridge.releaseSettingsSheetBridgeIfIdle()
    fun devicesJsonForBridge(): JsonElement = graph.navBridge.devicesJsonForBridge()
    fun openConversation(deviceId: String, sessionId: String) = graph.navBridge.openConversation(deviceId, sessionId)
    fun openDevice(deviceId: String, tab: String? = null, closeDrawer: Boolean = true) = graph.navBridge.openDevice(deviceId, tab, closeDrawer)
    fun openDrive(path: String = "/") = graph.navBridge.openDrive(path)
    fun openOrches() = graph.navBridge.openOrches()
    fun openNewConversation(deviceId: String? = null, agentId: String? = null, cwd: String? = null) =
        graph.navBridge.openNewConversation(deviceId, agentId, cwd)
    fun openDeviceSettings(deviceId: String, section: DeviceSettingsSection? = null) = graph.navBridge.openDeviceSettings(deviceId, section)
    fun openPanelSheet(tab: String, path: String? = null, slotId: String? = null, terminalId: String? = null) =
        graph.navBridge.openPanelSheet(tab, path, slotId, terminalId)
    fun panelBridgeRoute(panel: PanelSheetState): BridgeRoute = graph.navBridge.panelBridgeRoute(panel)
    fun openRenameConversationPrompt(deviceId: String, sessionId: String, currentTitle: String) =
        graph.navBridge.openRenameConversationPrompt(deviceId, sessionId, currentTitle)
    fun copyToClipboard(text: String) = graph.navBridge.copyToClipboard(text)
    fun resolveConfirmOverlay(confirmed: Boolean) = graph.navBridge.resolveConfirmOverlay(confirmed)
    fun resolveMenuOverlay(selectedId: String?) = graph.navBridge.resolveMenuOverlay(selectedId)
    fun resolvePromptOverlay(value: String?) = graph.navBridge.resolvePromptOverlay(value)
    fun showToast(message: String, tone: String = "default", actionLabel: String? = null, onAction: (() -> Unit)? = null) =
        graph.navBridge.showToast(message, tone, actionLabel, onAction)

    // ── Notifications, Live Updates & Keep-Alive Facade ──
    val keepAliveServiceActive: Boolean get() = graph.notifications.keepAliveServiceActive
    val keepAliveTimedOut: Boolean get() = graph.notifications.keepAliveTimedOut
    var pushEnabled: Boolean
        get() = graph.notifications.pushEnabled
        set(value) { graph.notifications.pushEnabled = value }
    val liveUpdatesEnabled: Boolean get() = graph.notifications.liveUpdatesEnabled
    val notifyOnApproval: Boolean get() = graph.notifications.notifyOnApproval
    val notifyOnQuestion: Boolean get() = graph.notifications.notifyOnQuestion
    val notifyOnComplete: Boolean get() = graph.notifications.notifyOnComplete
    val notifyOnError: Boolean get() = graph.notifications.notifyOnError
    val notifySound: Boolean get() = graph.notifications.notifySound
    val onlyWhenBackground: Boolean get() = graph.notifications.onlyWhenBackground
    val notifySharedActivity: Boolean get() = graph.notifications.notifySharedActivity
    val notificationPrefsSaving: Boolean get() = graph.notifications.notificationPrefsSaving
    val pushState: PushSyncState get() = graph.notifications.pushState
    var pinnedLiveUpdateKey: String?
        get() = graph.notifications.pinnedLiveUpdateKey
        set(value) { graph.notifications.pinnedLiveUpdateKey = value }

    fun handlePushDestination(dest: PushNotificationDestination) = graph.notifications.handlePushDestination(dest)
    fun currentNotificationPreferences(): NotificationPreferences = graph.notifications.currentNotificationPreferences()
    fun updatePushEnabled(enabled: Boolean) = graph.notifications.updatePushEnabled(enabled)
    fun updateLiveUpdatesEnabled(enabled: Boolean) = graph.notifications.updateLiveUpdatesEnabled(enabled)
    fun updateOnlyWhenBackground(enabled: Boolean) = graph.notifications.updateOnlyWhenBackground(enabled)
    fun updateNotifyOnApproval(enabled: Boolean) = graph.notifications.updateNotifyOnApproval(enabled)
    fun updateNotifyOnQuestion(enabled: Boolean) = graph.notifications.updateNotifyOnQuestion(enabled)
    fun updateNotifyOnComplete(enabled: Boolean) = graph.notifications.updateNotifyOnComplete(enabled)
    fun updateNotifyOnError(enabled: Boolean) = graph.notifications.updateNotifyOnError(enabled)
    fun updateNotifySound(enabled: Boolean) = graph.notifications.updateNotifySound(enabled)
    fun updateNotifySharedActivity(enabled: Boolean) = graph.notifications.updateNotifySharedActivity(enabled)
    fun isDeviceSharedWithMe(deviceId: String): Boolean = graph.notifications.isDeviceSharedWithMe(deviceId)
    fun isSessionSharedActivity(deviceId: String, lastActorRole: String?, lastActorUserId: String?): Boolean =
        graph.notifications.isSessionSharedActivity(deviceId, lastActorRole, lastActorUserId)
    fun isSessionSilencedBySharedPref(deviceId: String, lastActorRole: String?, lastActorUserId: String?): Boolean =
        graph.notifications.isSessionSilencedBySharedPref(deviceId, lastActorRole, lastActorUserId)
    fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean = graph.notifications.isSessionUnreadVisible(session)
    fun syncPushPreferencesFromServer(force: Boolean = false) = graph.notifications.syncPushPreferencesFromServer(force)
    fun isLiveUpdatePinned(deviceId: String, sessionId: String): Boolean = graph.notifications.isLiveUpdatePinned(deviceId, sessionId)
    fun togglePinLiveUpdate(deviceId: String, sessionId: String) = graph.notifications.togglePinLiveUpdate(deviceId, sessionId)

    // ── Settings, Preferences & App Updates Facade ──
    val sharedDeviceColors: Map<String, String> get() = graph.settings.sharedDeviceColors
    val backgroundKeepAliveEnabled: Boolean get() = graph.settings.backgroundKeepAliveEnabled
    val onboardingCompleted: Boolean get() = graph.settings.onboardingCompleted
    val chatFontScaleMultiplier: Float get() = graph.settings.chatFontScaleMultiplier
    var sortMode: String
        get() = graph.settings.sortMode
        set(value) { graph.settings.sortMode = value }
    var appearance: String
        get() = graph.settings.appearance
        set(value) { graph.settings.appearance = value }
    var chatFontSize: String
        get() = graph.settings.chatFontSize
        set(value) { graph.settings.chatFontSize = value }
    var chatDetail: String
        get() = graph.settings.chatDetail
        set(value) { graph.settings.chatDetail = value }
    var subagentDetail: String
        get() = graph.settings.subagentDetail
        set(value) { graph.settings.subagentDetail = value }
    var composerPlacement: String
        get() = graph.settings.composerPlacement
        set(value) { graph.settings.composerPlacement = value }
    var sendWhileRunning: String
        get() = graph.settings.sendWhileRunning
        set(value) { graph.settings.sendWhileRunning = value }
    var privacyConsented: Boolean
        get() = graph.settings.privacyConsented
        set(value) { graph.settings.privacyConsented = value }
    var panelSheetPrefersLarge: Boolean
        get() = graph.settings.panelSheetPrefersLarge
        set(value) { graph.settings.panelSheetPrefersLarge = value }

    fun setLocalSharedDeviceColor(deviceId: String, color: String?) = graph.settings.setLocalSharedDeviceColor(deviceId, color)
    fun updateSortMode(mode: String) = graph.settings.updateSortMode(mode)
    fun updateAppearance(mode: String) = graph.settings.updateAppearance(mode)
    fun updateChatFontSize(value: String) = graph.settings.updateChatFontSize(value)
    fun chromePrefsPayload(): Map<String, JsonElement> = graph.settings.chromePrefsPayload()
    fun broadcastChromePrefs() = graph.settings.broadcastChromePrefs()
    fun updateChatDetail(value: String) = graph.settings.updateChatDetail(value)
    fun updateSubagentDetail(value: String) = graph.settings.updateSubagentDetail(value)
    fun updateComposerPlacement(mode: String) = graph.settings.updateComposerPlacement(mode)
    fun updateSendWhileRunning(mode: String) = graph.settings.updateSendWhileRunning(mode)
    fun updatePanelSheetPrefersLarge(large: Boolean) = graph.settings.updatePanelSheetPrefersLarge(large)
    fun updateBackgroundKeepAliveEnabled(enabled: Boolean) = graph.settings.updateBackgroundKeepAliveEnabled(enabled)
    fun completeOnboarding() = graph.settings.completeOnboarding()
    fun grantPrivacyConsent() = graph.settings.grantPrivacyConsent()
    fun clearOfflineCache() = graph.settings.clearOfflineCache()
    suspend fun fetchDriveQuota(): DriveQuotaResponse = graph.settings.fetchDriveQuota()
    suspend fun listMcpGrants(): List<McpGrantItem> = graph.settings.listMcpGrants()
    suspend fun revokeMcpGrant(grantId: String) = graph.settings.revokeMcpGrant(grantId)

    val appUpdateState: AppUpdateState get() = graph.appUpdate.appUpdateState
    var updateSheetOpen: Boolean
        get() = graph.appUpdate.updateSheetOpen
        set(value) { graph.appUpdate.updateSheetOpen = value }

    fun checkForAppUpdates(manual: Boolean = true) = graph.appUpdate.checkForAppUpdates(manual)
    fun downloadAppUpdate() = graph.appUpdate.downloadAppUpdate()
    fun cancelAppUpdateDownload() = graph.appUpdate.cancelAppUpdateDownload()
    fun installAppUpdate(activityContext: Context) = graph.appUpdate.installAppUpdate(activityContext)
    fun openStoreUpdatePage(activityContext: Context) = graph.appUpdate.openStoreUpdatePage(activityContext)
    fun ignoreAppUpdate() = graph.appUpdate.ignoreAppUpdate()
    fun updateAllowPrerelease(allow: Boolean) = graph.appUpdate.updateAllowPrerelease(allow)
    fun updateAutoDownload(enabled: Boolean) = graph.appUpdate.updateAutoDownload(enabled)

    // ── Debug-only Visual Demo Seeder Facade ──
    val debugDemoActive: Boolean get() = graph.debugDemo.debugDemoActive
    val debugForceScrollToBottom: Boolean get() = graph.debugDemo.debugForceScrollToBottom
    val debugTodoExpanded: Boolean get() = graph.debugDemo.debugTodoExpanded
    val debugSettingsInitialAbout: Boolean get() = graph.debugDemo.debugSettingsInitialAbout
    val debugSettingsInitialPage: String? get() = graph.debugDemo.debugSettingsInitialPage

    fun applyDebugDemoScreen(screen: String?) = graph.debugDemo.applyDebugDemoScreen(screen)
    fun applyDebugUpdatePreview(mode: String?, demoScreen: String? = null) = graph.debugDemo.applyDebugUpdatePreview(mode, demoScreen)

    companion object {
        const val NORMAL_DOWNGRADE_BLOCKED_MSG = "此设备已切换为标准保护，但本机仍要求端到端加密连接。"
    }
}
