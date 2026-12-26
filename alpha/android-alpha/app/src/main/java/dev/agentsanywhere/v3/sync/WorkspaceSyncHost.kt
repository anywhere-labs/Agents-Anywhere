package dev.agentsanywhere.v3.sync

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
import dev.agentsanywhere.v3.core.services.WorkspaceSyncDomain
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.ProjectRefreshToken
import dev.agentsanywhere.v3.core.sync.ProjectWatchToken
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.json.JsonObject

/**
 * Host contract between [WorkspaceSyncController] and `AppState`.
 * Decouples per-device watcher orchestration, control-plane sync, and debounced persistence from
 * Android Framework while delegating authoritative `device:$deviceId` scope ownership to Layer 4
 * [DeviceTopologyService] & [WorkspaceSyncService].
 */
internal interface WorkspaceSyncHost {
    fun accountScope(): Scope
    val deviceTopologyService: DeviceTopologyService
    val workspaceSyncService: WorkspaceSyncDomain
    val debugDemoActive: Boolean
    val isSignedIn: Boolean
    val isSignedInCloud: Boolean
    val canEnterWorkspace: Boolean
    val isAppForegrounded: Boolean
    val shouldKeepSessionWatchersAlive: Boolean

    var lastError: String?
    var devicesError: String?
    var devicesLoaded: Boolean
    val cloudDevices: List<ListDevicesResponseDeviceRecord>
    val devices: List<ListDevicesResponseDeviceRecord>
    val lanDirectPeers: List<LanPeerRecord>
    val lanRuntimeById: Map<String, LanPeerRuntimeState>
    val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>
    val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>
    var deviceInfoById: Map<String, CachedDeviceInfoState>
    var sortModeByDevice: Map<String, SessionSortMode>
    var encryptedConnectionErrorByDevice: Map<String, String>
    var mergeState: SessionMergeState
    var projectsByDevice: Map<String, List<SidebarProjectInput>>

    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean
    fun isLanDevice(deviceId: String): Boolean
    fun isLanDirectDevice(deviceId: String): Boolean
    fun isLanRelayedDevice(deviceId: String): Boolean
    fun isSharedDevice(deviceId: String): Boolean
    fun localE2eeDeviceIds(): Set<String>
    fun markEncryptedDeviceActivated(deviceId: String)
    fun clearCloudLanListUnsupported()
    fun recomputeUnifiedDevices(notifyWebViews: Boolean)
    fun connectAllLanDirectPeers(forceRefresh: Boolean)
    fun applyDeviceEvent(ev: WatchDevicesEvent)
    fun applyDevicesSnapshot(list: List<ListDevicesResponseDeviceRecord>)
    fun applyDeviceUpsert(device: ListDevicesResponseDeviceRecord)
    fun observeWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent)
    fun applySessionsWatchEvent(deviceId: String, ev: AapSessionsWatchEvent): Boolean
    fun syncLiveUpdateFromMerged()
    fun updateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>)
    fun updateLanDirectPeerAppearance(
        peerDeviceId: String,
        name: String?,
        hasColorPatch: Boolean,
        color: String?,
        endpoints: List<LanEndpoint>? = null,
        relayEnabled: Boolean? = null,
    ): Boolean

    fun patchRelayedPeerAppearance(
        peerDeviceId: String,
        name: String?,
        hasColorPatch: Boolean,
        color: String?,
    ): Boolean = false

    fun patchCloudDeviceAppearance(
        deviceId: String,
        name: String?,
        hasColorPatch: Boolean,
        color: String?,
    ): Boolean = false

    fun updateTrustNameHintAsync(deviceId: String, name: String?)
    fun pushDevicesToActiveWebViews()
    fun refreshLiveUpdatesForDeviceChange()

    fun beginProjectsWatchStream(deviceId: String): ProjectWatchToken
    fun isProjectsWatchCurrent(token: ProjectWatchToken): Boolean
    fun applyProjectsWatchSnapshot(token: ProjectWatchToken, list: List<SidebarProjectInput>): Boolean
    fun applyProjectsWatchUpdated(token: ProjectWatchToken, list: List<SidebarProjectInput>): Boolean
    fun beginProjectsRefresh(deviceId: String): ProjectRefreshToken
    fun commitProjectsRefresh(token: ProjectRefreshToken, list: List<SidebarProjectInput>): Boolean
    fun isProjectsRefreshCurrent(token: ProjectRefreshToken): Boolean
    fun snapshotProjectsByDevice(): Map<String, List<SidebarProjectInput>>

    fun logInfo(message: String)
    fun logWarn(message: String)

    fun watchControlDevices(): Flow<WatchDevicesEvent>
    suspend fun listControlDevices(): List<ListDevicesResponseDeviceRecord>
    suspend fun listControlSessionsOnce(): List<ListSessionsOnceResponseDeviceSessionResult>
    suspend fun renameControlDevice(deviceId: String, name: String)
    suspend fun setControlDeviceColor(deviceId: String, color: String?)

    suspend fun openAapSessionsWatchStream(deviceId: String): Pair<String, Flow<AapSessionsWatchEvent>>
    suspend fun openDeviceWatchStream(deviceId: String): Pair<String?, Flow<DeviceWatchEvent>>
    suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>>
    suspend fun invalidateTunnel(deviceId: String, ifMatching: String?)
    suspend fun invokeDeviceUpdateSettings(deviceId: String, payload: JsonObject)
    suspend fun fetchDeviceInfo(deviceId: String): DeviceInfo
    suspend fun updateDeviceTelemetrySetting(deviceId: String, enabled: Boolean): DeviceSettings
    suspend fun listDeviceProjects(deviceId: String): ProjectsListResponse
    suspend fun refreshCloudRelayedPeers(hostDeviceId: String)
    suspend fun refreshLanJumpPeers(hostDeviceId: String)
    suspend fun saveCachedDevices(snapshot: List<ListDevicesResponseDeviceRecord>)
    suspend fun saveCachedSessionSlice(deviceId: String, payload: DeviceSessionSlicePayload)
}
