package dev.agentsanywhere.v3.auth

import android.os.Looper
import android.util.Log
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.auth.AccountLifecycleSnapshot
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.auth.AuthState
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.mesh.AttachmentTransferService
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.data.FileCacheStore
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import dev.agentsanywhere.v3.push.PushRuntimeBridge
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Production [AccountLifecycleHost] adapter backed by [AppState]. */
internal class AppStateAccountLifecycleHost(
    private val state: AppState,
    private val ioDispatcher: CoroutineDispatcher,
) : AccountLifecycleHost {
    override val appScope: Scope get() = state.appScope
    override val accountSessionService: AccountSessionService get() = state.accountSessionService
    override val auth: AuthSession get() = state.auth

    override var debugDemoActive: Boolean
        get() = state.debugDemoActive
        set(value) { state.debugDemoActive = value }

    override var accountLifecycle: AccountLifecycleSnapshot
        get() = state.accountLifecycle
        set(value) { state.accountLifecycle = value }

    override var signedInProfile: AuthState.SignedIn?
        get() = state.signedInProfile
        set(value) { state.signedInProfile = value }

    override fun isPersistedLanWorkbenchEnabled(): Boolean =
        state.localConfigService.get(ClientConfigKeys.connectionLanOnlyMode)

    override fun persistLanWorkbenchEnabled(enabled: Boolean) {
        state.localConfigService.set(ClientConfigKeys.connectionLanOnlyMode, enabled)
    }

    override fun runOnMain(block: () -> Unit) {
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) {
            block()
        } else {
            state.appScope.launch { block() }
        }
    }

    override fun onResetTransientControllersForScopeRotation() =
        state.resetTransientControllersForScopeRotation()

    override fun onEnterSignedOutWorkspace(accountScope: Scope) {
        state.localConfigService.unbindAccountScope()
        state.probedWebOriginServerUrl = null
        state.serverWebOrigin = null
        state.keepAliveTimedOut = false
        state.mainHasActiveTerminals = false
        state.sheetHasActiveTerminals = false
        LiveKeepAliveService.stop(state.app)
        state.bridgeCoordinator.cancelAllActiveStreams()
        state.cloudDevices = emptyList()
        state.lanDirectPeers = state.lanPeerStore.all()
        state.lanRelayedByHost = emptyMap()
        state.cloudRelayedByHost = emptyMap()
        state.lanRuntimeById = emptyMap()
        state.devicesLoaded = false
        state.devicesError = null
        state.deviceInfoById = emptyMap()
        state.deviceUsageSupportedAgents = emptyMap()
        state.deviceAgentMetadataLoaded = emptySet()
        state.sharedDeviceColors = emptyMap()
        state.projectsStore.switchAccount(DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE)
        state.projectsByDevice = state.projectsStore.snapshotMap()
        state.sessionMetaMutations.resetAll()
        state.sortModeByDevice = emptyMap()
        state.encryptedConnectionErrorByDevice = emptyMap()
        state.dismissedNormalFallbackIds = emptySet()
        state.manualNormalFallbackDeviceId = null
        state.unpairConfirmDeviceId = null
        state.activatedEncryptedDevices.clear()
        state.manualInterrupts.clearAll()
        state.watchNotificationTracker.clearAll()
        state.notifySharedActivity = false
        state.lanTopology.clearCloudLanListUnsupported()
        state.trustStoreRevision += 1
        state.mergeState = SessionMerge.createState()
        state.destination = PrimaryDestination.NewSession()
        state.liveUpdates.dismiss()
        state.publishPushRuntimeSnapshot()
        state.appScope.launch {
            if (!state.auth.isSignedIn) {
                withContext(ioDispatcher) { state.control.close() }
            }
        }
        state.recomputeUnifiedDevices(notifyWebViews = false)
    }

    override fun onEnterCloudPendingWorkspace(accountScope: Scope) {
        state.localConfigService.unbindAccountScope()
        state.bridgeCoordinator.cancelAllActiveStreams()
        state.cloudDevices = emptyList()
        state.lanDirectPeers = emptyList()
        state.lanRelayedByHost = emptyMap()
        state.cloudRelayedByHost = emptyMap()
        state.lanRuntimeById = emptyMap()
        state.devicesLoaded = false
        state.devicesError = null
        state.recomputeUnifiedDevices(notifyWebViews = false)
        state.publishPushRuntimeSnapshot()
    }

    override fun onEnterSignedInWorkspace(accountKey: String, accountScope: Scope) {
        state.localConfigService.bindAccountScope(accountKey, accountScope)
        state.bridgeCoordinator.cancelAllActiveStreams()
        state.accountCacheStore = FileCacheStore(state.app, accountKey)
        state.trustStore = TrustStore(state.secureStore, accountKey)
        state.deviceTrustService.replaceTrustStore(state.trustStore)
        state.cache = LocalCache(state.accountCacheStore)
        val previousPool = state.tunnelPool
        val newTunnelPool = state.createDeviceTunnelPool(state.trustStore, accountScope)
        state.tunnelPool = newTunnelPool
        if (previousPool !== newTunnelPool) {
            state.ioScope.launch { previousPool.closeAll() }
        }
        accountScope.effect { withContext(ioDispatcher) { newTunnelPool.closeAll() } }
        state.wireTunnelPoolRevocation()
        state.sasCoordinator = SasPairingCoordinator(
            state.control,
            state.identityStore,
            state.trustStore,
            state.peripheralServices.clock,
        )
        state.attachmentTransfer = AttachmentTransferService(
            auth = state.auth,
            tunnels = state.tunnelPool,
            httpService = state.peripheralServices.http,
            clock = state.peripheralServices.clock,
            ownerScope = accountScope,
            onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
        )
        state.subscriptionUsageStore = state.createSubscriptionUsageStore(state.accountCacheStore)
        state.observeSubscriptionUsageStore()
        state.deviceInfoById = emptyMap()
        state.deviceUsageSupportedAgents = emptyMap()
        state.deviceAgentMetadataLoaded = emptySet()
        state.sharedDeviceColors = state.loadSharedDeviceColors()
        state.projectsStore.switchAccount(accountKey)
        state.projectsByDevice = state.projectsStore.snapshotMap()
        state.sessionMetaMutations.resetAll()
        state.sortModeByDevice = emptyMap()
        state.encryptedConnectionErrorByDevice = emptyMap()
        state.dismissedNormalFallbackIds = emptySet()
        state.manualNormalFallbackDeviceId = null
        state.unpairConfirmDeviceId = null
        state.activatedEncryptedDevices.clear()
        state.manualInterrupts.clearAll()
        state.watchNotificationTracker.clearAll()
        state.notificationCoordinator.loadLocalNotificationPreferencesForAccount(accountKey)
        state.lanTopology.clearCloudLanListUnsupported()
        state.trustStoreRevision += 1
        state.wireMainBridge()

        state.lanDirectPeers = emptyList()
        state.lanRelayedByHost = emptyMap()
        state.cloudRelayedByHost = emptyMap()
        state.lanRuntimeById = emptyMap()
        val targetScopeKey = accountKey
        val targetCache = state.cache
        val targetTrustStore = state.trustStore
        state.cacheHydrationJob = state.launchInAccountScope(accountScope) {
            val (localE2eeIds, cachedDevices, slices) = withContext(ioDispatcher) {
                targetCache.purgeLegacySnapshots()
                targetTrustStore.warmCache()
                runCatching { state.identityStore.getOrCreateKeyPair() }
                val e2eeIds = targetTrustStore.localE2eeDeviceIds()
                val cached = targetCache.devices()
                val cachedSlices = if (cached.isNotEmpty()) {
                    targetCache.allSessionSlices(cached.map { it.id })
                } else {
                    emptyMap()
                }
                Triple(e2eeIds, cached, cachedSlices)
            }
            if (accountScope.isDisposed || state.activeAccountScopeKey != targetScopeKey) return@launchInAccountScope
            state.activatedEncryptedDevices.addAll(localE2eeIds)
            state.trustStoreRevision += 1
            if (cachedDevices.isNotEmpty() && !state.devicesLoaded && state.cloudDevices.isEmpty()) {
                state.cloudDevices = cachedDevices
                state.recomputeUnifiedDevices(notifyWebViews = false)
                state.mergeState = SessionMerge.createState(slices)
            }
        }

        state.startControlPlaneSync()
        state.syncAccountProfile(force = false)
        state.syncPush()
        state.syncPushPreferencesFromServer(force = true)
        state.publishPushRuntimeSnapshot()
        state.pendingShareInviteToken?.let { token ->
            state.pendingShareInviteToken = null
            state.shareAcceptToken = token
        }
        state.flushPendingPushDestinations()
    }

    override fun onEnterLanWorkspace(accountScope: Scope) {
        state.localConfigService.unbindAccountScope()
        state.projectsStore.switchAccount(AppState.LAN_ONLY_CACHE_SCOPE)
        state.projectsByDevice = state.projectsStore.snapshotMap()
        state.sessionMetaMutations.resetAll()
        state.accountCacheStore = FileCacheStore(state.app, AppState.LAN_ONLY_CACHE_SCOPE)
        state.trustStore = TrustStore(state.secureStore, AppState.LAN_ONLY_CACHE_SCOPE)
        state.deviceTrustService.replaceTrustStore(state.trustStore)
        state.cache = LocalCache(state.accountCacheStore).also { it.purgeLegacySnapshots() }
        val previousPool = state.tunnelPool
        val newTunnelPool = state.createDeviceTunnelPool(state.trustStore, accountScope)
        state.tunnelPool = newTunnelPool
        if (previousPool !== newTunnelPool) {
            state.ioScope.launch { previousPool.closeAll() }
        }
        accountScope.effect { withContext(ioDispatcher) { newTunnelPool.closeAll() } }
        state.wireTunnelPoolRevocation()
        state.sasCoordinator = SasPairingCoordinator(
            state.control,
            state.identityStore,
            state.trustStore,
            state.peripheralServices.clock,
        )
        state.attachmentTransfer = AttachmentTransferService(
            auth = state.auth,
            tunnels = state.tunnelPool,
            httpService = state.peripheralServices.http,
            clock = state.peripheralServices.clock,
            ownerScope = accountScope,
            onProgressError = { err -> Log.d(TAG, "Drive progress report ignored: ${err.message}") },
        )
        state.subscriptionUsageStore = state.createSubscriptionUsageStore(state.accountCacheStore)
        state.observeSubscriptionUsageStore()
        state.wireMainBridge()

        state.lanDirectPeers = state.lanPeerStore.all().take(1)
        state.devicesLoaded = true
        state.devicesError = null
        state.recomputeUnifiedDevices(notifyWebViews = false)
        if (state.devices.isNotEmpty()) {
            val slices = state.cache.allSessionSlices(state.devices.map { it.id })
            state.mergeState = SessionMerge.createState(slices)
        }
        state.connectAllLanDirectPeers(forceRefresh = false)
        state.publishPushRuntimeSnapshot()
        state.flushPendingPushDestinations()
    }

    override fun onBeforeSignOut() {
        state.debugDemoActive = false
        state.drawerOpen = false
        PushRuntimeBridge.pendingDestinations.clear()
        state.completeOnboarding()
    }

    override suspend fun unregisterPushBeforeSignOut() {
        state.auth.clientId?.let { cid ->
            runCatching { state.pushCoordinator.unregister(cid) }
        }
    }

    override fun onCompleteOnboarding() = state.completeOnboarding()

    companion object {
        private const val TAG = "AAv3AccountLifecycle"
    }
}
