package dev.agentsanywhere.v3.sync

import android.util.Log
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.generated.AgentsEvent
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.ListSessionsOnceResponseDeviceSessionResult
import dev.agentsanywhere.v3.core.generated.ProjectsListResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.services.WorkspaceSyncDomain
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.ProjectRefreshToken
import dev.agentsanywhere.v3.core.sync.ProjectWatchToken
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.push.LiveKeepAliveService
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject

/** Production [WorkspaceSyncHost] adapter backed by [AppState]. */
internal class AppStateWorkspaceSyncHost(
    private val state: AppState,
    private val ioDispatcher: CoroutineDispatcher,
) : WorkspaceSyncHost {
    override fun accountScope(): Scope = state.accountScope
    override val deviceTopologyService: DeviceTopologyService get() = state.deviceTopologyService
    override val workspaceSyncService: WorkspaceSyncDomain
        get() = state.appScope.get(DomainKeys.workspaceSync) ?: state.workspaceSyncService
    override val debugDemoActive: Boolean get() = state.debugDemoActive
    override val isSignedIn: Boolean get() = state.auth.isSignedIn
    override val isSignedInCloud: Boolean get() = state.isSignedInCloud
    override val canEnterWorkspace: Boolean get() = state.canEnterWorkspace
    override val isAppForegrounded: Boolean get() = state.isAppForegrounded
    override val shouldKeepSessionWatchersAlive: Boolean
        get() = state.isAppForegrounded || LiveKeepAliveService.isActive

    override var lastError: String?
        get() = state.lastError
        set(value) { state.lastError = value }
    override var devicesError: String?
        get() = state.devicesError
        set(value) { state.devicesError = value }
    override var devicesLoaded: Boolean
        get() = state.devicesLoaded
        set(value) { state.devicesLoaded = value }
    override val cloudDevices: List<ListDevicesResponseDeviceRecord> get() = state.cloudDevices
    override val devices: List<ListDevicesResponseDeviceRecord> get() = state.devices
    override val lanDirectPeers: List<LanPeerRecord> get() = state.lanDirectPeers
    override val lanRuntimeById: Map<String, LanPeerRuntimeState> get() = state.lanRuntimeById
    override val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = state.lanRelayedByHost
    override val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>> get() = state.cloudRelayedByHost
    override var deviceInfoById: Map<String, CachedDeviceInfoState>
        get() = state.deviceInfoById
        set(value) { state.deviceInfoById = value }
    override var sortModeByDevice: Map<String, SessionSortMode>
        get() = state.sortModeByDevice
        set(value) { state.sortModeByDevice = value }
    override var encryptedConnectionErrorByDevice: Map<String, String>
        get() = state.encryptedConnectionErrorByDevice
        set(value) { state.encryptedConnectionErrorByDevice = value }
    override var mergeState: SessionMergeState
        get() = state.mergeState
        set(value) { state.mergeState = value }
    override var projectsByDevice: Map<String, List<SidebarProjectInput>>
        get() = state.projectsByDevice
        set(value) { state.projectsByDevice = value }

    override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = state.isDeviceAccessible(device)
    override fun isLanDevice(deviceId: String): Boolean = state.isLanDevice(deviceId)
    override fun isLanDirectDevice(deviceId: String): Boolean = state.isLanDirectDevice(deviceId)
    override fun isLanRelayedDevice(deviceId: String): Boolean = state.isLanRelayedDevice(deviceId)
    override fun isSharedDevice(deviceId: String): Boolean = state.isSharedDevice(deviceId)
    override fun localE2eeDeviceIds(): Set<String> = state.trustStore.localE2eeDeviceIds()

    override fun markEncryptedDeviceActivated(deviceId: String) {
        state.activatedEncryptedDevices.add(deviceId)
    }

    override fun clearCloudLanListUnsupported() = state.clearCloudLanListUnsupported()
    override fun recomputeUnifiedDevices(notifyWebViews: Boolean) = state.recomputeUnifiedDevices(notifyWebViews)
    override fun connectAllLanDirectPeers(forceRefresh: Boolean) = state.connectAllLanDirectPeers(forceRefresh)
    override fun applyDeviceEvent(ev: WatchDevicesEvent) = state.applyDeviceEvent(ev)
    override fun applyDevicesSnapshot(list: List<ListDevicesResponseDeviceRecord>) = state.applyDevicesSnapshot(list)
    override fun applyDeviceUpsert(device: ListDevicesResponseDeviceRecord) = state.applyDeviceUpsert(device)

    override fun observeWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent) =
        state.observeWatchSessionNotification(deviceId, ev)

    override fun applySessionsWatchEvent(deviceId: String, ev: AapSessionsWatchEvent): Boolean =
        state.sessionMetaMutations.applySessionsWatchEvent(deviceId, ev).changed

    override fun syncLiveUpdateFromMerged() = state.syncLiveUpdateFromMerged()

    override fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>) =
        state.updateAgentUsageCapabilities(deviceId, agents)

    override fun updateLanDirectPeerAppearance(
        peerDeviceId: String,
        name: String?,
        hasColorPatch: Boolean,
        color: String?,
        endpoints: List<LanEndpoint>?,
        relayEnabled: Boolean?,
    ): Boolean = state.kernel.lanTopology.updateDirectPeerAppearance(
        peerDeviceId = peerDeviceId,
        name = name,
        hasColorPatch = hasColorPatch,
        color = color,
        endpoints = endpoints,
        relayEnabled = relayEnabled,
    )

    override fun patchRelayedPeerAppearance(
        peerDeviceId: String,
        name: String?,
        hasColorPatch: Boolean,
        color: String?,
    ): Boolean {
        val before = state.kernel.lanTopology.snapshot.revision
        val after = state.kernel.lanTopology.patchRelayedPeerAppearance(peerDeviceId, name, hasColorPatch, color).revision
        return after != before
    }

    override fun patchCloudDeviceAppearance(
        deviceId: String,
        name: String?,
        hasColorPatch: Boolean,
        color: String?,
    ): Boolean {
        val before = state.kernel.lanTopology.snapshot.revision
        val after = state.kernel.lanTopology.patchCloudDeviceAppearance(deviceId, name, hasColorPatch, color).revision
        return after != before
    }

    override fun updateTrustNameHintAsync(deviceId: String, name: String?) =
        state.updateTrustNameHintAsync(deviceId, name)

    override fun pushDevicesToActiveWebViews() = state.pushDevicesToActiveWebViews()
    override fun refreshLiveUpdatesForDeviceChange() = state.refreshLiveUpdatesForDeviceChange()

    override fun beginProjectsWatchStream(deviceId: String): ProjectWatchToken =
        state.projectsStore.beginWatchStream(state.currentProjectAccountScope(), deviceId)

    override fun isProjectsWatchCurrent(token: ProjectWatchToken): Boolean =
        state.projectsStore.isCurrentDeviceLifecycle(token)

    override fun applyProjectsWatchSnapshot(
        token: ProjectWatchToken,
        list: List<SidebarProjectInput>,
    ): Boolean = state.projectsStore.applyWatchSnapshot(token, list)

    override fun applyProjectsWatchUpdated(
        token: ProjectWatchToken,
        list: List<SidebarProjectInput>,
    ): Boolean = state.projectsStore.applyWatchProjectsUpdated(token, list)

    override fun beginProjectsRefresh(deviceId: String): ProjectRefreshToken =
        state.projectsStore.beginRefresh(state.currentProjectAccountScope(), deviceId)

    override fun commitProjectsRefresh(token: ProjectRefreshToken, list: List<SidebarProjectInput>): Boolean =
        state.projectsStore.commitRefresh(token, list)

    override fun isProjectsRefreshCurrent(token: ProjectRefreshToken): Boolean =
        state.projectsStore.isCurrentDeviceLifecycle(token)

    override fun snapshotProjectsByDevice(): Map<String, List<SidebarProjectInput>> =
        state.projectsStore.snapshotMap()

    override fun logInfo(message: String) {
        Log.i(TAG, message)
    }

    override fun logWarn(message: String) {
        Log.w(TAG, message)
    }

    override fun watchControlDevices(): Flow<WatchDevicesEvent> = state.control.watchDevices()
    override suspend fun listControlDevices(): List<ListDevicesResponseDeviceRecord> = state.control.listDevices()
    override suspend fun listControlSessionsOnce(): List<ListSessionsOnceResponseDeviceSessionResult> =
        state.control.listSessionsOnce()

    override suspend fun renameControlDevice(deviceId: String, name: String) {
        state.control.renameDevice(deviceId, name)
    }

    override suspend fun setControlDeviceColor(deviceId: String, color: String?) {
        state.control.setDeviceColor(deviceId, color)
    }

    override suspend fun openAapSessionsWatchStream(deviceId: String): Pair<String, Flow<AapSessionsWatchEvent>> =
        state.tunnelPool.openAapSessionsWatchStream(deviceId, summaryOnly = true)

    override suspend fun openDeviceWatchStream(deviceId: String): Pair<String?, Flow<DeviceWatchEvent>> =
        null to state.scopedDeviceClient(deviceId).watch()

    override suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>> =
        state.tunnelPool.openAgentsWatchStream(deviceId)

    override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {
        val targetPool = state.tunnelPool
        withContext(ioDispatcher) { targetPool.invalidate(deviceId, ifMatching = ifMatching) }
    }

    override suspend fun invokeDeviceUpdateSettings(deviceId: String, payload: JsonObject) {
        state.tunnelPool.invokeWhitelistedUnary(deviceId, "aa.v3.Device", "update_settings", payload)
    }

    override suspend fun fetchDeviceInfo(deviceId: String): DeviceInfo =
        state.scopedDeviceClient(deviceId).info()

    override suspend fun updateDeviceTelemetrySetting(deviceId: String, enabled: Boolean): DeviceSettings =
        state.scopedDeviceClient(deviceId).updateSettings(telemetryEnabled = enabled)

    override suspend fun listDeviceProjects(deviceId: String): ProjectsListResponse =
        state.scopedDeviceClient(deviceId).listProjects(includeArchived = true)

    override suspend fun refreshCloudRelayedPeers(hostDeviceId: String) =
        state.refreshCloudRelayedPeers(hostDeviceId)

    override suspend fun refreshLanJumpPeers(hostDeviceId: String) =
        state.refreshLanJumpPeers(hostDeviceId)

    override suspend fun saveCachedDevices(snapshot: List<ListDevicesResponseDeviceRecord>) {
        val targetCache = state.cache
        withContext(ioDispatcher) { targetCache.saveDevices(snapshot) }
    }

    override suspend fun saveCachedSessionSlice(deviceId: String, payload: DeviceSessionSlicePayload) {
        val targetCache = state.cache
        withContext(ioDispatcher) { targetCache.saveSessionSlice(deviceId, payload) }
    }

    companion object {
        private const val TAG = "AAv3Sync"
    }
}
