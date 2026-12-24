package dev.agentsanywhere.v3.state

import android.app.Application
import android.content.SharedPreferences
import android.os.Build
import android.util.Log
import dev.agentsanywhere.v3.ActiveNativeOverlay
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.bridge.NativeWebViewBridge
import dev.agentsanywhere.v3.bridge.WebViewPool
import dev.agentsanywhere.v3.core.aap.AapChecklistEntry
import dev.agentsanywhere.v3.core.aap.AapInteraction
import dev.agentsanywhere.v3.core.aap.AapQueuedMessage
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.aap.AapSlotSummary
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.bridge.WebToNativeMessage
import dev.agentsanywhere.v3.core.cache.CacheStore
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.composer.AapChecklistProgress
import dev.agentsanywhere.v3.core.composer.RecalledQueuedDraft
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanDeviceMeta
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.WatchApplyResult
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.push.PushNotificationDestination
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.ProjectRefreshToken
import dev.agentsanywhere.v3.core.sync.ProjectWatchToken
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.update.AppUpdateState
import dev.agentsanywhere.v3.data.FileCacheStore
import dev.agentsanywhere.v3.data.KeystoreSecureStore
import dev.agentsanywhere.v3.platform.AndroidTelemetryHost
import dev.agentsanywhere.v3.push.LiveUpdateManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

/**
 * Dependency-injection graph & narrow `Host` adapter assembly for all domain coordinators
 * owned by [dev.agentsanywhere.v3.AppState].
 *
 * Isolates cross-coordinator wiring and account-scoped runtime service rebinding
 * (`trustStore`, `cache`, `tunnelPool`, `sasCoordinator`, `attachmentTransfer`, `subscriptionUsageStore`)
 * so `AppState.kt` remains a crisp lifecycle & public-API facade.
 */
internal class AppStateGraph(
    private val app: Application,
    private val webPool: WebViewPool,
    private val prefs: SharedPreferences,
    private val scope: CoroutineScope,
    private val ioScope: CoroutineScope,
    private val bridgeScope: CoroutineScope,
    private val detachedUsageScope: CoroutineScope,
    val secureStore: KeystoreSecureStore,
    val identityStore: ClientIdentityStore,
    val auth: AuthSession,
    val liveUpdates: LiveUpdateManager,
    val control: ControlPlaneClient,
    private val lifecycleHost: LifecycleHost,
) {
    interface LifecycleHost {
        val isAppForegrounded: Boolean
        val activeAccountScopeKey: String?
        fun onAuthStateChanged(next: AuthState)
        fun onActivateLanOnlyWorkspaceScope()
        fun onNavigateToPushDestination(dest: PushNotificationDestination)
        suspend fun onCloseBackgroundSocketsNow()
    }

    val telemetry = AndroidTelemetryHost(
        app = app,
        serverUrlProvider = { if (debugDemo.debugDemoActive) null else auth.serverUrl },
        prefs = prefs,
    )

    private var accountCacheStore = FileCacheStore(app, auth.accountScopeKey())
    var trustStore: TrustStore = TrustStore(secureStore, auth.accountScopeKey())
        private set
    var cache: LocalCache = LocalCache(accountCacheStore)
        private set
    private var tunnelRevokedUnsub: (() -> Unit)? = null

    val deviceLabel: String
        get() = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" }

    val canEnterWorkspace: Boolean
        get() = authCoordinator.isSignedInCloud || lan.lanOnlyMode

    val lan: LanModeCoordinator = LanModeCoordinator(
        prefs = prefs,
        secureStore = secureStore,
        identityStore = identityStore,
        scope = scope,
        host = object : LanModeCoordinator.Host {
            override val isSignedInCloud: Boolean get() = authCoordinator.isSignedInCloud
            override val canEnterWorkspace: Boolean get() = this@AppStateGraph.canEnterWorkspace
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val activeAccountScopeKey: String? get() = lifecycleHost.activeAccountScopeKey
            override val cloudDevices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.cloudDevices
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = deviceRegistry.isDeviceAccessible(device)
            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun onRecomputeUnifiedDevices(notifyWebViews: Boolean) = deviceRegistry.recomputeUnifiedDevices(notifyWebViews)
            override fun onActivateLanOnlyWorkspaceScope() = lifecycleHost.onActivateLanOnlyWorkspaceScope()
            override fun onCleanupRemovedDevice(deviceId: String) = deviceRegistry.cleanupRemovedDevice(deviceId)
            override fun onCancelAllDeviceWatchers() = deviceWatch.cancelAllDeviceWatchers()
            override fun onStopConversationWatch(clearState: Boolean) = conversationStream.stopConversationWatch(clearState)
            override fun onSyncDeviceWatchers(forceRebuild: Boolean) = deviceWatch.syncDeviceWatchers(forceRebuild)
            override suspend fun onRefreshDeviceProjects(deviceId: String) = deviceWatch.refreshDeviceProjects(deviceId)
            override fun onReconnectActiveConversation(deviceId: String) = conversationStream.reconnectIfViewingDevice(deviceId, force = false)
            override fun onOpenDevice(deviceId: String) = navBridge.openDevice(deviceId)
            override fun onResetDestinationToNewSession(deviceId: String?) = navBridge.resetDestinationToNewSession(deviceId)
            override fun onClearEncryptedError(deviceId: String) = deviceRegistry.clearEncryptedError(deviceId)
            override fun onResetMergeState() = sidebar.resetMergeState()
            override fun onCloseAllTunnels() { scope.launch { tunnelPool.closeAll() } }
            override fun onClearSheetsAndDrawerForLanExit() = navBridge.clearSheetsAndDrawerForLanExit()
            override fun onClearMenuAndDrawerForAddLan() { navBridge.activeMenu = null; navBridge.drawerOpen = false }
            override fun completeOnboarding() = settings.completeOnboarding()
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
        },
    )

    var tunnelPool: DeviceTunnelPool = createDeviceTunnelPool(trustStore)
        private set
    var sasCoordinator: SasPairingCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
        private set
    var attachmentTransfer: AttachmentTransferService = createAttachmentTransfer(tunnelPool)
        private set
    var subscriptionUsageStore: SubscriptionUsageStore = createSubscriptionUsageStore(accountCacheStore)
        private set

    val settings: SettingsPreferencesStore = SettingsPreferencesStore(
        prefs = prefs,
        auth = auth,
        host = object : SettingsPreferencesStore.Host {
            override fun currentAccountScopeKey(): String = lifecycleHost.activeAccountScopeKey ?: auth.accountScopeKey()
            override fun onBroadcastChromePrefs(payload: Map<String, JsonElement>) = navBridge.broadcastChromePrefs(payload)
            override fun onBackgroundKeepAliveChanged(enabled: Boolean) = notifications.onBackgroundKeepAliveToggleChanged(enabled)
            override fun onPrivacyConsented() = notifications.syncPush()
            override fun onClearOfflineCache() { val targetCache = cache; ioScope.launch { targetCache.clear() } }
            override fun onSharedDeviceColorsChanged() {
                navBridge.pushDevicesToActiveWebViews()
                notifications.refreshLiveUpdatesForDeviceChange()
            }
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
        },
    )

    val appUpdate: AppUpdateCoordinator = AppUpdateCoordinator(
        app = app,
        prefs = prefs,
        scope = scope,
        host = object : AppUpdateCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val isAppForegrounded: Boolean get() = lifecycleHost.isAppForegrounded
            override fun showToast(message: String, tone: String, actionLabel: String?, onAction: (() -> Unit)?) =
                navBridge.showToast(message, tone, actionLabel, onAction)
            override fun copyToClipboard(text: String) = navBridge.copyToClipboard(text)
        },
    )

    val authCoordinator: AuthAndAccountCoordinator = AuthAndAccountCoordinator(
        auth = auth,
        scope = scope,
        host = object : AuthAndAccountCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override fun onAuthStateChanged(next: AuthState) = lifecycleHost.onAuthStateChanged(next)
            override fun onOpenAddLanDeviceSheet(initialUri: String) = lan.openAddLanDeviceSheet(initialUri = initialUri)
            override fun onBeforeSignOut() {
                debugDemo.clearDebugDemoActive()
                navBridge.drawerOpen = false
                notifications.clearPendingPushDestinations()
            }
            override suspend fun onUnregisterPushBeforeSignOut(clientId: String) = notifications.unregisterPush(clientId)
            override fun onApplyDeviceUpsert(device: ListDevicesResponseDeviceRecord) = deviceRegistry.applyDeviceUpsert(device)
            override fun onApplyDeviceRemoved(deviceId: String) = deviceRegistry.applyDeviceRemoved(deviceId)
            override suspend fun onRemoveLocalDeviceTrust(deviceId: String) = trust.removeLocalDeviceTrust(deviceId)
            override fun onClearDeviceSettingsRequest() { navBridge.deviceSettingsRequest = null }
            override fun completeOnboarding() = settings.completeOnboarding()
            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
            override fun recordFeatureUsed(feature: String) = telemetry.recordFeatureUsed(feature)
        },
    )

    val notifications: NotificationAndKeepAliveCoordinator = NotificationAndKeepAliveCoordinator(
        app = app,
        prefs = prefs,
        auth = auth,
        liveUpdates = liveUpdates,
        scope = scope,
        host = object : NotificationAndKeepAliveCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val canEnterWorkspace: Boolean get() = this@AppStateGraph.canEnterWorkspace
            override val isSignedInCloud: Boolean get() = authCoordinator.isSignedInCloud
            override val isAppForegrounded: Boolean get() = lifecycleHost.isAppForegrounded
            override val privacyConsented: Boolean get() = settings.privacyConsented
            override val backgroundKeepAliveEnabled: Boolean get() = settings.backgroundKeepAliveEnabled
            override val mainHasActiveTerminals: Boolean get() = navBridge.mainHasActiveTerminals
            override val sheetHasActiveTerminals: Boolean get() = navBridge.sheetHasActiveTerminals
            override val activeAccountScopeKey: String? get() = lifecycleHost.activeAccountScopeKey
            override val destination: PrimaryDestination get() = navBridge.destination
            override val activeSession: AapSession? get() = conversationStream.activeSession
            override val activeInteractions: List<AapInteraction> get() = conversationStream.activeInteractions
            override val checklistProgress: AapChecklistProgress? get() = conversationStream.checklistProgress
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override val mergedSessions: List<MergedSessionSummary> get() = sidebar.mergedSessions
            override val visibleMergedSessions: List<MergedSessionSummary> get() = sidebar.visibleMergedSessions
            override fun requiresCloudE2eeRedaction(deviceId: String): Boolean = lan.requiresCloudE2eeRedaction(deviceId)
            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun resolveDeviceColor(deviceId: String): String? = deviceRegistry.resolveDeviceColor(deviceId)
            override fun onNavigateToPushDestination(dest: PushNotificationDestination) = lifecycleHost.onNavigateToPushDestination(dest)
            override suspend fun onCloseBackgroundSocketsNow() = lifecycleHost.onCloseBackgroundSocketsNow()
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
            override fun recordFeatureUsed(feature: String) = telemetry.recordFeatureUsed(feature)
        },
    )

    val trust: DeviceTrustAndPairingCoordinator = DeviceTrustAndPairingCoordinator(
        identityStore = identityStore,
        scope = scope,
        host = object : DeviceTrustAndPairingCoordinator.Host {
            override val trustStore: TrustStore get() = this@AppStateGraph.trustStore
            override val sasCoordinator: SasPairingCoordinator get() = this@AppStateGraph.sasCoordinator
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override val deviceLabel: String get() = this@AppStateGraph.deviceLabel
            override val destination: PrimaryDestination get() = navBridge.destination
            override val lanRuntimeById: Map<String, LanPeerRuntimeState> get() = lan.lanRuntimeById
            override fun isLanDirectDevice(deviceId: String): Boolean = lan.isLanDirectDevice(deviceId)
            override fun isLanRelayedDevice(deviceId: String): Boolean = lan.isLanRelayedDevice(deviceId)
            override fun isLanDevice(deviceId: String): Boolean = lan.isLanDevice(deviceId)
            override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = deviceRegistry.isDeviceAccessible(device)
            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun onHandleDirectLanRevoked(deviceId: String, err: PairingException) =
                lan.handleDirectLanFailed(deviceId, err, revoked = true)
            override fun onMarkEncryptedDeviceActivated(deviceId: String) = deviceRegistry.markEncryptedDeviceActivated(deviceId)
            override fun onRemoveEncryptedDeviceActivated(deviceId: String) = deviceRegistry.removeEncryptedDeviceActivated(deviceId)
            override fun onClearEncryptedError(deviceId: String) = deviceRegistry.clearEncryptedError(deviceId)
            override fun onSetEncryptedError(deviceId: String, message: String) = deviceRegistry.setEncryptedError(deviceId, message)
            override fun onClearDeviceInfoError(deviceId: String) = deviceInfo.clearDeviceInfoError(deviceId)
            override fun onCleanupLocalTrustDeviceState(deviceId: String) = deviceRegistry.cleanupLocalTrustDeviceState(deviceId)
            override fun onSyncDeviceWatchers(forceRebuild: Boolean) = deviceWatch.syncDeviceWatchers(forceRebuild)
            override fun onRestartWatchersForDevice(deviceId: String) = deviceWatch.restartWatchersForDevice(deviceId)
            override suspend fun onRefreshAllSessions() = deviceRegistry.refreshAllSessions()
            override suspend fun onRefreshDeviceProjects(deviceId: String) = deviceWatch.refreshDeviceProjects(deviceId)
            override fun onPushDevicesToActiveWebViews() = navBridge.pushDevicesToActiveWebViews()
            override fun onRefreshLiveUpdatesForDeviceChange() = notifications.refreshLiveUpdatesForDeviceChange()
            override fun onReplayCurrentRouteToMain() = navBridge.replayCurrentRouteToMain()
            override fun onReconnectActiveConversation(force: Boolean) = conversationStream.reconnectActiveConversation(force)
            override fun onClearActiveConversationErrorBanner() { conversationStream.activeConversationErrorBanner = null }
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
        },
    )

    val sidebar: SidebarSessionStore = SidebarSessionStore(
        scope = scope,
        ioScope = ioScope,
        host = object : SidebarSessionStore.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val cache: LocalCache get() = this@AppStateGraph.cache
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override val sortMode: String get() = settings.sortMode
            override val sortModeByDevice: Map<String, SessionSortMode> get() = deviceInfo.sortModeByDevice
            override val destination: PrimaryDestination get() = navBridge.destination
            override val activeSession: AapSession? get() = conversationStream.activeSession
            override fun setActiveSession(next: AapSession?) = conversationStream.updateActiveSession(next)
            override fun currentAccountScope(): String =
                lifecycleHost.activeAccountScopeKey
                    ?: if (lan.lanOnlyMode) LanModeCoordinator.LAN_ONLY_CACHE_SCOPE else DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE
            override fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean = notifications.isSessionUnreadVisible(session)
            override fun onCloseHiddenActiveConversation() {
                navBridge.resetDestinationToNewSession(null)
                conversationStream.clearActiveConversation()
            }
            override fun showToast(message: String, tone: String, actionLabel: String?, onAction: (() -> Unit)?) =
                navBridge.showToast(message, tone, actionLabel, onAction)
        },
    )

    val deviceWatch: DeviceWatchCoordinator = DeviceWatchCoordinator(
        scope = scope,
        host = object : DeviceWatchCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val isSignedInCloud: Boolean get() = authCoordinator.isSignedInCloud
            override val canEnterWorkspace: Boolean get() = this@AppStateGraph.canEnterWorkspace
            override val isAppForegrounded: Boolean get() = lifecycleHost.isAppForegrounded
            override val shouldKeepSessionWatchersAlive: Boolean get() = notifications.shouldKeepSessionWatchersAlive
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = deviceRegistry.isDeviceAccessible(device)
            override fun isLanDirectDevice(deviceId: String): Boolean = lan.isLanDirectDevice(deviceId)
            override fun isLanDevice(deviceId: String): Boolean = lan.isLanDevice(deviceId)
            override fun isSharedDevice(deviceId: String): Boolean = deviceRegistry.isSharedDevice(deviceId)
            override fun onMarkEncryptedDeviceActivated(deviceId: String) = deviceRegistry.markEncryptedDeviceActivated(deviceId)
            override fun onClearEncryptedError(deviceId: String) = deviceRegistry.clearEncryptedError(deviceId)
            override fun onSetEncryptedError(deviceId: String, message: String) = deviceRegistry.setEncryptedError(deviceId, message)
            override fun onSetDeviceInfoError(deviceId: String, code: String, message: String) =
                deviceInfo.setDeviceInfoError(deviceId, code, message)
            override fun onBumpPairedClientsRevision(deviceId: String) = deviceInfo.bumpPairedClientsRevision(deviceId)
            override fun onApplyLiveDeviceInfo(deviceId: String, info: DeviceWatchEventDeviceInfo) =
                deviceInfo.applyLiveDeviceInfo(deviceId, info)
            override fun onApplyRefreshedDeviceInfo(deviceId: String, info: DeviceInfo) =
                deviceInfo.applyRefreshedDeviceInfo(deviceId, info)
            override fun onUpdateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) =
                deviceInfo.updateAgentUsageCapabilities(deviceId, agents)
            override fun onSyncDeviceInfoAgents(deviceId: String, agents: List<AgentsListResponseAgentInfo>) =
                deviceInfo.syncDeviceInfoAgents(deviceId, agents)
            override fun onObserveWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent) =
                notifications.observeWatchSessionNotification(deviceId, ev)
            override fun onApplyWatchSessionsEvent(deviceId: String, ev: AapSessionsWatchEvent): WatchApplyResult =
                sidebar.applySessionsWatchEvent(deviceId, ev)
            override fun onScheduleSlicePersist(deviceId: String) = sidebar.scheduleSlicePersist(deviceId)
            override fun onSyncLiveUpdateFromMerged() = notifications.syncLiveUpdateFromMerged()
            override fun onBeginProjectWatchStream(deviceId: String): ProjectWatchToken = sidebar.beginProjectWatchStream(deviceId)
            override fun onIsCurrentProjectWatchLifecycle(token: ProjectWatchToken): Boolean = sidebar.isCurrentProjectDeviceLifecycle(token)
            override fun onApplyProjectWatchSnapshot(token: ProjectWatchToken, mapped: List<SidebarProjectInput>) =
                sidebar.applyProjectWatchSnapshot(token, mapped)
            override fun onApplyProjectWatchProjectsUpdated(token: ProjectWatchToken, mapped: List<SidebarProjectInput>) =
                sidebar.applyProjectWatchProjectsUpdated(token, mapped)
            override fun onBeginProjectRefresh(deviceId: String): ProjectRefreshToken = sidebar.beginProjectRefresh(deviceId)
            override fun onCommitProjectRefresh(token: ProjectRefreshToken, mapped: List<SidebarProjectInput>) =
                sidebar.commitProjectRefresh(token, mapped)
            override fun onIsCurrentProjectRefreshLifecycle(token: ProjectRefreshToken): Boolean =
                sidebar.isCurrentProjectDeviceLifecycle(token)
            override suspend fun onRefreshLanJumpPeers(hostDeviceId: String) = lan.refreshLanJumpPeers(hostDeviceId)
            override suspend fun onRefreshCloudRelayedPeers(hostDeviceId: String) = lan.refreshCloudRelayedPeers(hostDeviceId)
        },
    )

    val deviceInfo: DeviceInfoAndUsageStore = DeviceInfoAndUsageStore(
        control = control,
        scope = scope,
        host = object : DeviceInfoAndUsageStore.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val subscriptionUsageStore: SubscriptionUsageStore get() = this@AppStateGraph.subscriptionUsageStore
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = deviceRegistry.isDeviceAccessible(device)
            override fun isLanDevice(deviceId: String): Boolean = lan.isLanDevice(deviceId)
            override fun onPatchLanDeviceInfoFromWatch(
                deviceId: String,
                info: DeviceWatchEventDeviceInfo,
                nextName: String?,
                nextColor: String?,
            ): Boolean = lan.patchLanDeviceInfoFromWatch(deviceId, info, nextName, nextColor)
            override fun onPatchLanAppearanceOptimistic(
                deviceId: String,
                trimmedName: String?,
                hasColor: Boolean,
                normalizedColor: String?,
            ): Boolean = lan.patchLanAppearanceOptimistic(deviceId, trimmedName, hasColor, normalizedColor)
            override fun onPatchCloudDeviceAppearance(
                deviceId: String,
                name: String?,
                hasColor: Boolean,
                color: String?,
            ): Boolean = deviceRegistry.patchCloudDeviceAppearance(deviceId, name, hasColor, color)
            override fun onApplyModeFlipFromWatch(deviceId: String, reportedMode: String) =
                deviceRegistry.applyModeFlipFromWatch(deviceId, reportedMode)
            override fun onUpdateTrustNameHintAsync(deviceId: String, name: String?) = trust.updateTrustNameHintAsync(deviceId, name)
            override fun onPushDevicesToActiveWebViews() = navBridge.pushDevicesToActiveWebViews()
            override fun onRefreshLiveUpdatesForDeviceChange() = notifications.refreshLiveUpdatesForDeviceChange()
        },
    )

    val deviceRegistry: DeviceRegistryCoordinator = DeviceRegistryCoordinator(
        auth = auth,
        control = control,
        scope = scope,
        host = object : DeviceRegistryCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val isSignedInCloud: Boolean get() = authCoordinator.isSignedInCloud
            override val lanOnlyMode: Boolean get() = lan.lanOnlyMode
            override val cache: LocalCache get() = this@AppStateGraph.cache
            override val trustStore: TrustStore get() = this@AppStateGraph.trustStore
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val destination: PrimaryDestination get() = navBridge.destination
            override val sharedDeviceColors: Map<String, String> get() = settings.sharedDeviceColors
            override val deviceInfoById: Map<String, dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState> get() = deviceInfo.deviceInfoById
            override val lanDirectPeers: List<LanPeerRecord> get() = lan.lanDirectPeers
            override val lanRuntimeById: Map<String, LanPeerRuntimeState> get() = lan.lanRuntimeById
            override val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = lan.lanRelayedByHost
            override val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = lan.cloudRelayedByHost

            override fun isLanDirectDevice(deviceId: String): Boolean = lan.isLanDirectDevice(deviceId)
            override fun isLanDevice(deviceId: String): Boolean = lan.isLanDevice(deviceId)
            override fun onUpdateLanReconciledSnapshot(relayedPeers: List<LanRelayedPeerEntry>, routeSnapshot: Map<String, LanDeviceRoute>) =
                lan.updateReconciledSnapshot(relayedPeers, routeSnapshot)
            override fun onPruneStaleCloudRelayedHosts(nextCloudIds: Set<String>): List<String> = lan.pruneStaleCloudRelayedHosts(nextCloudIds)
            override fun onRemoveCloudRelayedHost(deviceId: String): List<String> = lan.removeCloudRelayedHost(deviceId)
            override fun onClearCloudLanListUnsupported(deviceId: String?) = lan.clearCloudLanListUnsupported(deviceId)
            override suspend fun onRefreshCloudRelayedPeers(hostDeviceId: String?) = lan.refreshCloudRelayedPeers(hostDeviceId)
            override fun onConnectAllLanDirectPeers(forceRefresh: Boolean) = lan.connectAllLanDirectPeers(forceRefresh)
            override fun onRecoverLanPeers(prunedDeviceIds: Set<String>) = lan.recoverLanPeersOnReconnect(prunedDeviceIds)
            override fun onRemoveLanPeer(deviceId: String) = lan.removeLanPeer(deviceId)

            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun onSyncInfoAppearanceFromDevices(list: List<ListDevicesResponseDeviceRecord>) =
                deviceInfo.syncAppearanceFromDeviceRecords(list)
            override fun onRetainDeviceInfo(retainedIds: Set<String>) = deviceInfo.retainDevices(retainedIds)
            override fun onRemoveDeviceInfo(deviceId: String, invalidateUsageCache: Boolean) =
                deviceInfo.removeDevice(deviceId, invalidateUsageCache)
            override fun onResetDeviceInfo() = deviceInfo.resetAll()
            override fun onClearDeviceInfoError(deviceId: String) = deviceInfo.clearDeviceInfoError(deviceId)
            override fun onSetDeviceInfoError(deviceId: String, code: String, message: String) =
                deviceInfo.setDeviceInfoError(deviceId, code, message)

            override fun isDevicePaired(deviceId: String): Boolean = trust.isDevicePaired(deviceId)
            override fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean = trust.isDeviceNormalDowngraded(device)
            override fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean = trust.isDeviceDowngraded(device)
            override fun onUpdateTrustNameHintAsync(deviceId: String, name: String?) = trust.updateTrustNameHintAsync(deviceId, name)
            override fun onRemoveTrustRecordAsyncIfPresent(deviceId: String) = trust.removeTrustRecordAsyncIfPresent(deviceId)
            override fun onOpenSasPairingReady(deviceId: String, deviceName: String) {
                trust.sasPairingSheet = SasPairingUiState.Ready(deviceId, deviceName)
            }
            override fun onClearDismissedNormalFallback(deviceId: String) = trust.clearDismissedNormalFallback(deviceId)

            override fun onCancelAllDeviceWatchers() = deviceWatch.cancelAllDeviceWatchers()
            override fun onStopWatchersForDevice(deviceId: String, forgetUnsupported: Boolean) =
                deviceWatch.stopWatchersForDevice(deviceId, forgetUnsupported)
            override fun onClearUnsupportedWatch(deviceId: String?) = deviceWatch.clearUnsupportedWatch(deviceId)
            override fun onRestartWatchersForDevice(deviceId: String) = deviceWatch.restartWatchersForDevice(deviceId)
            override fun onSyncDeviceWatchers(forceRebuild: Boolean) = deviceWatch.syncDeviceWatchers(forceRebuild)
            override fun onRefreshAllDeviceProjects() = deviceWatch.refreshAllDeviceProjects()
            override suspend fun onRefreshDeviceProjects(deviceId: String) = deviceWatch.refreshDeviceProjects(deviceId)

            override fun onRetainSidebarDevices(retainedIds: Set<String>) = sidebar.retainDevices(retainedIds)
            override fun onSidebarDeviceRemoved(deviceId: String) = sidebar.onDeviceRemoved(deviceId)
            override fun onSidebarDeviceDisconnected(deviceId: String, markOffline: Boolean) =
                sidebar.onDeviceDisconnected(deviceId, markOffline)
            override fun onHasLiveTunnelSlice(deviceId: String): Boolean = sidebar.hasLiveTunnelSlice(deviceId)
            override fun onApplyControlPlaneSessionResult(result: MergeDeviceResult, localE2eeIds: Set<String>) =
                sidebar.applyControlPlaneResult(result, localE2eeIds)
            override fun onScheduleSlicePersist(deviceId: String) = sidebar.scheduleSlicePersist(deviceId)
            override fun onSyncLiveUpdateFromMerged() = notifications.syncLiveUpdateFromMerged()
            override fun onRefreshLiveUpdatesForDeviceChange() = notifications.refreshLiveUpdatesForDeviceChange()
            override fun onPushDevicesToActiveWebViews() = navBridge.pushDevicesToActiveWebViews()
            override fun onPublishPushRuntimeSnapshot() = notifications.publishPushRuntimeSnapshot()
            override fun onReplayCurrentRouteToMain() = navBridge.replayCurrentRouteToMain()
            override fun onStopConversationWatch(clearState: Boolean) = conversationStream.stopConversationWatch(clearState)
            override fun onMarkActiveConversationOffline(deviceId: String) = conversationStream.markOfflineStaleIfWatching(deviceId)
            override fun onSetActiveConversationErrorBanner(message: String?) { conversationStream.activeConversationErrorBanner = message }
            override fun onReconnectActiveConversation(deviceId: String, force: Boolean) =
                conversationStream.reconnectIfViewingDevice(deviceId, force)
            override fun onHandleConversationConnectivityRecovery(deviceId: String, sessionId: String, deviceTunnelPruned: Boolean, awayDurationMs: Long) =
                conversationStream.handleConnectivityRecovery(deviceId, sessionId, deviceTunnelPruned, awayDurationMs)
            override fun onCloseDeviceSettingsIfMatching(deviceId: String) {
                if (navBridge.deviceSettingsRequest?.deviceId == deviceId) navBridge.closeDeviceSettingsSheet()
            }
            override fun onCloseDeviceSettingsSheet() = navBridge.closeDeviceSettingsSheet()
            override fun onResetDestinationIfMatchingDevice(deviceId: String) {
                val conv = navBridge.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == deviceId) {
                    conversationStream.stopConversationWatch(clearState = true)
                    navBridge.resetDestinationToNewSession(null)
                } else if ((navBridge.destination as? PrimaryDestination.Device)?.deviceId == deviceId ||
                    (navBridge.destination as? PrimaryDestination.NewSession)?.deviceId == deviceId
                ) {
                    navBridge.resetDestinationToNewSession(null)
                }
            }
            override fun onRemoveSharedDeviceColor(deviceId: String) = settings.removeSharedDeviceColor(deviceId)
            override fun onEvaluateBackgroundKeepAlive() = notifications.evaluateBackgroundKeepAlive()
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
        },
    )

    val conversationStream: ConversationStreamCoordinator = ConversationStreamCoordinator(
        webPool = webPool,
        scope = scope,
        host = object : ConversationStreamCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val destination: PrimaryDestination get() = navBridge.destination
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun onRecordActiveSessionWatchUpdate(deviceId: String, previous: AapSession?, next: AapSession, isSnapshot: Boolean) =
                sidebar.recordActiveSessionWatchUpdate(deviceId, previous, next, isSnapshot)
            override fun onSeedWatchReplayInteractions(deviceId: String, sessionId: String, ids: List<String>) =
                notifications.seedWatchReplayInteractions(deviceId, sessionId, ids)
            override fun onSyncLiveUpdateFromActive(deviceId: String, sessionId: String) =
                notifications.syncLiveUpdateFromActive(deviceId, sessionId)
            override fun onOpenSasPairingReady(deviceId: String, deviceName: String) {
                trust.sasPairingSheet = SasPairingUiState.Ready(deviceId, deviceName)
            }
            override fun onActiveConversationCleared() = conversationActions.bumpSelectionSequenceOnConversationCleared()
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
        },
    )

    val conversationActions: ConversationActionsCoordinator = ConversationActionsCoordinator(
        app = app,
        webPool = webPool,
        scope = scope,
        host = object : ConversationActionsCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val attachmentTransfer: AttachmentTransferService get() = this@AppStateGraph.attachmentTransfer
            override val destination: PrimaryDestination get() = navBridge.destination
            override val activeSession: AapSession? get() = conversationStream.activeSession
            override val activeSnapshotRaw: JsonElement? get() = conversationStream.activeSnapshotRaw
            override fun setActiveSession(next: AapSession?) = conversationStream.updateActiveSession(next)
            override fun updateActiveInteractionsForDebug(transform: (List<AapInteraction>) -> List<AapInteraction>) =
                conversationStream.updateActiveInteractionsForDebug(transform)
            override fun updateActiveQueuedForDebug(transform: (List<AapQueuedMessage>) -> List<AapQueuedMessage>) =
                conversationStream.updateActiveQueuedForDebug(transform)
            override fun isLanDevice(deviceId: String): Boolean = lan.isLanDevice(deviceId)
            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun onOpenConversation(deviceId: String, sessionId: String) = navBridge.openConversation(deviceId, sessionId)
            override fun onOpenNewConversation(deviceId: String?, agentId: String?, cwd: String?) =
                navBridge.openNewConversation(deviceId, agentId, cwd)
            override fun onCloseNewConversationSheet() { navBridge.newConversationOpen = false }
            override fun onPrependMergedSession(summary: MergedSessionSummary, previewTitle: String?) =
                sidebar.prependSession(summary, previewTitle)
            override fun onScheduleSlicePersist(deviceId: String) = sidebar.scheduleSlicePersist(deviceId)
            override fun onMarkManuallyInterrupted(deviceId: String, sessionId: String) =
                notifications.markManuallyInterrupted(deviceId, sessionId)
            override fun onClearManualInterrupt(deviceId: String, sessionId: String) =
                notifications.clearManualInterrupt(deviceId, sessionId)
            override fun onRecordFeatureUsed(feature: String) = telemetry.recordFeatureUsed(feature)
            override fun showToast(message: String, tone: String) = navBridge.showToast(message, tone)
        },
    )

    val navBridge: NavigationAndBridgeCoordinator = NavigationAndBridgeCoordinator(
        app = app,
        webPool = webPool,
        auth = auth,
        scope = scope,
        bridgeScope = bridgeScope,
        host = object : NavigationAndBridgeCoordinator.Host {
            override val isDebugDemoActive: Boolean get() = debugDemo.debugDemoActive
            override val isSignedInCloud: Boolean get() = authCoordinator.isSignedInCloud
            override val tunnelPool: DeviceTunnelPool get() = this@AppStateGraph.tunnelPool
            override val subscriptionUsageStore: SubscriptionUsageStore get() = this@AppStateGraph.subscriptionUsageStore
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override val activeSession: AapSession? get() = conversationStream.activeSession
            override val activeSnapshotRaw: JsonElement? get() = conversationStream.activeSnapshotRaw
            override val mergeState: SessionMergeState get() = sidebar.mergeState
            override fun lanDeviceMeta(deviceId: String): LanDeviceMeta? = lan.lanDeviceMeta(deviceId)
            override fun resolveDeviceColor(deviceId: String): String? = deviceRegistry.resolveDeviceColor(deviceId)
            override fun resolveDeviceName(deviceId: String): String = deviceInfo.resolveDeviceName(deviceId)
            override fun isDevicePaired(deviceId: String): Boolean = trust.isDevicePaired(deviceId)
            override fun resolveHelpCenterUrl(slug: String?): String = authCoordinator.resolveHelpCenterUrl(slug)
            override fun onActivateEncryptedDevice(deviceId: String) = deviceRegistry.activateEncryptedDevice(deviceId)
            override fun onRecordSessionOpened(deviceId: String, sessionId: String) =
                notifications.recordSessionOpened(deviceId, sessionId)
            override fun onMarkSessionReadOnOpen(deviceId: String, sessionId: String) =
                sidebar.markSessionReadOnOpen(deviceId, sessionId)
            override fun onOpenOrReconnectConversationWatch(deviceId: String, sessionId: String) =
                conversationStream.openOrReconnectWatch(deviceId, sessionId)
            override fun onStopConversationWatch(clearState: Boolean) = conversationStream.stopConversationWatch(clearState)
            override fun onPublishPushRuntimeSnapshot() = notifications.publishPushRuntimeSnapshot()
            override fun onSyncLiveUpdateFromMerged() = notifications.syncLiveUpdateFromMerged()
            override fun onEvaluateBackgroundKeepAlive() = notifications.evaluateBackgroundKeepAlive()
            override suspend fun onRefreshDeviceProjects(deviceId: String) = deviceWatch.refreshDeviceProjects(deviceId)
            override fun onLoadOlderTimeline(bridge: NativeWebViewBridge, msg: WebToNativeMessage.AapLoadOlder) =
                conversationStream.loadOlderTimeline(bridge, msg)
            override fun onRespondInteraction(interactionId: String, actionId: String, input: JsonElement?) =
                conversationActions.respondInteraction(interactionId, actionId, input)
            override fun onOpenSasPairingReady(deviceId: String, deviceName: String) {
                trust.sasPairingSheet = SasPairingUiState.Ready(deviceId, deviceName)
            }
            override fun onRecordFeatureUsed(feature: String) = telemetry.recordFeatureUsed(feature)
        },
    )

    val debugDemo: DebugDemoCoordinator = DebugDemoCoordinator(
        app = app,
        host = object : DebugDemoCoordinator.Host {
            override val authState: AuthState get() = authCoordinator.authState
            override val devices: List<ListDevicesResponseDeviceRecord> get() = deviceRegistry.devices
            override fun stopAllLiveWatchersForDebug() {
                deviceRegistry.stopControlWatch()
                deviceWatch.cancelAllDeviceWatchers()
                lan.cancelAllLanConnectJobs()
            }
            override fun setAuthStateForDebug(next: AuthState) = authCoordinator.setDebugDemoAuthState(next)
            override fun resetNavigationAndSheetsForDebug() {
                navBridge.activeMenu = null
                navBridge.drawerOpen = false
                navBridge.settingsOpen = false
                appUpdate.updateSheetOpen = false
                navBridge.deviceSettingsRequest = null
                trust.sasPairingSheet = null
                navBridge.newConversationOpen = false
            }
            override fun setDrawerOpen(open: Boolean) { navBridge.drawerOpen = open }
            override fun setSplitSidebarOpen(open: Boolean) { navBridge.splitSidebarOpen = open }
            override fun setSettingsOpen(open: Boolean) { navBridge.settingsOpen = open }
            override fun setDeviceSettingsRequest(request: DeviceSettingsRequest?) { navBridge.deviceSettingsRequest = request }
            override fun setDestination(destination: PrimaryDestination) = navBridge.setDestinationDirect(destination)
            override fun setActiveOverlay(overlay: ActiveNativeOverlay?) { navBridge.activeOverlay = overlay }
            override fun setSasPairingSheet(state: SasPairingUiState?) { trust.sasPairingSheet = state }
            override fun applyDebugLanState(
                lanOnlyMode: Boolean?,
                lanDirectPeers: List<LanPeerRecord>?,
                lanRuntimeById: Map<String, LanPeerRuntimeState>?,
                lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>?,
                cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>?,
                lanRelayedPeers: List<LanRelayedPeerEntry>?,
                addLanDeviceSheetOpen: Boolean?,
                addLanFromSignIn: Boolean?,
                clearPendingLanPairingUri: Boolean,
                debugLanConnectInitialMode: String?,
                clearDebugLanConnectInitialMode: Boolean,
            ) = lan.applyDebugLanState(
                lanOnlyMode = lanOnlyMode,
                lanDirectPeers = lanDirectPeers,
                lanRuntimeById = lanRuntimeById,
                lanRelayedByHost = lanRelayedByHost,
                cloudRelayedByHost = cloudRelayedByHost,
                lanRelayedPeers = lanRelayedPeers,
                addLanDeviceSheetOpen = addLanDeviceSheetOpen,
                addLanFromSignIn = addLanFromSignIn,
                clearPendingLanPairingUri = clearPendingLanPairingUri,
                debugLanConnectInitialMode = debugLanConnectInitialMode,
                clearDebugLanConnectInitialMode = clearDebugLanConnectInitialMode,
            )
            override fun applyDebugDevices(
                cloudDevices: List<ListDevicesResponseDeviceRecord>,
                unifiedDevices: List<ListDevicesResponseDeviceRecord>?,
            ) = deviceRegistry.applyDebugDemoDevices(cloudDevices, unifiedDevices)
            override fun replaceDevicesForDebug(next: List<ListDevicesResponseDeviceRecord>) =
                deviceRegistry.replaceDevicesForDebugDemo(next)
            override fun recomputeUnifiedDevices(notifyWebViews: Boolean) = deviceRegistry.recomputeUnifiedDevices(notifyWebViews)
            override fun replaceSidebarForDebug(projects: Map<String, List<SidebarProjectInput>>, mergeState: SessionMergeState) =
                sidebar.replaceForDebugDemo(projects, mergeState)
            override fun applyDebugConversationState(
                session: AapSession?,
                interactions: List<AapInteraction>?,
                queued: List<AapQueuedMessage>?,
                slots: List<AapSlotSummary>?,
                todoEntries: List<AapChecklistEntry>?,
                clearTodoEntries: Boolean,
                snapshotRaw: JsonElement?,
                toolItems: Map<String, JsonElement>?,
                recalledDraft: RecalledQueuedDraft?,
                clearRecalledDraft: Boolean,
            ) {
                conversationStream.applyDebugStreamState(
                    session = session ?: conversationStream.activeSession,
                    interactions = interactions ?: conversationStream.activeInteractions,
                    queued = queued ?: conversationStream.activeQueued,
                    slots = slots ?: conversationStream.activeSlots,
                    todoEntries = if (clearTodoEntries) null else (todoEntries ?: conversationStream.activeTodoEntries),
                    snapshotRaw = snapshotRaw ?: conversationStream.activeSnapshotRaw,
                    toolItems = toolItems ?: conversationStream.activeToolItems,
                )
                if (clearRecalledDraft) {
                    conversationActions.pendingRecalledDraft = null
                } else if (recalledDraft != null) {
                    conversationActions.pendingRecalledDraft = recalledDraft
                }
            }
            override fun replaceDebugTrustStore(trustStore: TrustStore) { this@AppStateGraph.trustStore = trustStore }
            override fun bumpTrustStoreRevision() = trust.bumpTrustStoreRevision()
            override fun resetDowngradeDialogsForDebug() = trust.resetDowngradeDialogsForDebug()
            override fun setDebugUnpairConfirm(deviceId: String?) = trust.setDebugUnpairConfirm(deviceId)
            override fun replayCurrentRouteToMain() = navBridge.replayCurrentRouteToMain()
            override fun resetAppUpdateForDebugPreview(previewState: AppUpdateState, openSheet: Boolean) =
                appUpdate.resetForDebugPreview(previewState, openSheet)
        },
    )

    fun startAll() {
        deviceInfo.observeSubscriptionUsageStore()
        wireTunnelPoolRevocation()
        navBridge.wireDeviceFileReader()
        navBridge.wireMainBridge()
        notifications.start()
        webPool.setOnRenderProcessCrash {
            if (!debugDemo.debugDemoActive) telemetry.recordClientError("webview", "webview_crash")
        }
        telemetry.start()
        appUpdate.start()
        authCoordinator.start()
    }

    fun rebindAccountServices(scopeKey: String, purgeLegacyImmediately: Boolean) {
        accountCacheStore = FileCacheStore(app, scopeKey)
        trustStore = TrustStore(secureStore, scopeKey)
        cache = LocalCache(accountCacheStore).also { if (purgeLegacyImmediately) it.purgeLegacySnapshots() }
        tunnelPool = createDeviceTunnelPool(trustStore)
        wireTunnelPoolRevocation()
        sasCoordinator = SasPairingCoordinator(control, identityStore, trustStore)
        attachmentTransfer = createAttachmentTransfer(tunnelPool)
        subscriptionUsageStore = createSubscriptionUsageStore(accountCacheStore)
        deviceInfo.observeSubscriptionUsageStore()
    }

    private fun currentUserDisplayName(): String? =
        auth.currentUser?.displayName?.trim()?.takeIf { it.isNotEmpty() } ?: auth.currentUser?.label

    private fun createDeviceTunnelPool(targetTrustStore: TrustStore): DeviceTunnelPool = DeviceTunnelPool(
        issuer = control,
        trustStore = targetTrustStore,
        identityStore = identityStore,
        userDisplayNameProvider = ::currentUserDisplayName,
        lanRouteResolver = lan.lanRouteResolver,
        lanHttpClient = lan.lanHttpClient,
        lanProber = lan.lanProber,
        lanMeshHttpClient = lan.lanMeshHttpClient,
        onConnectionResult = { conn, outcome, latencyMs, err ->
            if (!debugDemo.debugDemoActive) {
                telemetry.recordConnectionResult(conn, outcome, latencyMs, err)
            }
        },
    )

    private fun createAttachmentTransfer(pool: DeviceTunnelPool): AttachmentTransferService = AttachmentTransferService(
        auth = auth,
        tunnels = pool,
        onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
    )

    private fun createSubscriptionUsageStore(store: CacheStore): SubscriptionUsageStore = SubscriptionUsageStore(
        scope = detachedUsageScope,
        cacheStore = store,
        fetcher = { deviceId, agentId, refresh ->
            val res = deviceInfo.fetchSubscriptionUsage(deviceId, agentId, refresh)
            scope.launch { deviceInfo.recordAgentUsageSupport(deviceId, agentId, res.supported) }
            res
        },
    )

    private fun wireTunnelPoolRevocation() {
        tunnelRevokedUnsub?.invoke()
        tunnelRevokedUnsub = tunnelPool.addClientRevokedListener { revokedDeviceId ->
            scope.launch { trust.onClientRevokedFromTunnel(revokedDeviceId) }
        }
    }

    companion object {
        private const val TAG = "AAv3Graph"
    }
}
