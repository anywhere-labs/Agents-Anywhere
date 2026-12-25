package dev.agentsanywhere.v3.topology

import dev.agentsanywhere.v3.ComplexWebSheetState
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.PanelSheetState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.generated.LanListPeersResponse
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.anywherelabs.uikit.MenuRequest

/**
 * Host contract between [LanTopologyController] and `AppState`.
 * Keeps LAN direct/1-hop-relay topology and per-peer `Scope` orchestration decoupled from
 * Android Framework / `Application` so deterministic JVM unit tests can exercise every transition.
 */
internal interface LanTopologyHost {
    fun accountScope(): Scope
    val debugDemoActive: Boolean
    val isSignedInCloud: Boolean
    val canEnterWorkspace: Boolean
    val lanOnlyCacheScopeKey: String
    var activeAccountScopeKey: String?

    var lanOnlyMode: Boolean
    var cloudDevices: List<ListDevicesResponseDeviceRecord>
    var lanDirectPeers: List<LanPeerRecord>
    var lanRuntimeById: Map<String, LanPeerRuntimeState>
    var lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>
    var cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>
    var lanRelayedPeers: List<LanRelayedPeerEntry>
    var devices: List<ListDevicesResponseDeviceRecord>
    var devicesLoaded: Boolean
    var deviceInfoById: Map<String, CachedDeviceInfoState>
    var encryptedConnectionErrorByDevice: Map<String, String>
    var mergeState: SessionMergeState
    var destination: PrimaryDestination

    var activeMenu: MenuRequest?
    var drawerOpen: Boolean
    var settingsOpen: Boolean
    var deviceSettingsRequest: DeviceSettingsRequest?
    var panelSheet: PanelSheetState?
    var complexWebSheet: ComplexWebSheetState?
    var addLanDeviceSheetOpen: Boolean
    var addLanFromSignIn: Boolean
    var pendingLanPairingUri: String?
    var debugLanConnectInitialMode: String?

    fun persistLanOnlyMode(enabled: Boolean)
    fun completeOnboarding()
    fun activateLanOnlyWorkspaceScope()
    fun resetAccountScope(scopeKey: String): Scope

    fun allStoredLanPeers(): List<LanPeerRecord>
    fun getStoredLanPeer(deviceId: String): LanPeerRecord?
    fun upsertStoredLanPeer(record: LanPeerRecord): LanPeerRecord
    fun removeStoredLanPeer(deviceId: String)
    fun clearStoredLanPeers()
    fun updateStoredLanConnectionSuccess(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        remoteEndpoints: List<LanEndpoint>,
        hello: LanHelloPayload,
    )

    fun cancelAllDeviceWatchers()
    fun stopConversationWatch(clearState: Boolean)
    fun cleanupRemovedDevice(deviceId: String)
    fun syncDeviceWatchers(forceRebuild: Boolean)
    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean
    fun resolveDeviceName(deviceId: String): String
    fun openDevice(deviceId: String)
    fun reconnectActiveConversation(force: Boolean)
    fun showToast(message: String, tone: String = "default")
    fun updateTunnelDeviceHints(unifiedDevices: List<ListDevicesResponseDeviceRecord>)
    fun reconcileDeviceTopologyDomain() {}
    fun pushDevicesToActiveWebViews()
    fun publishPushRuntimeSnapshot()
    fun refreshLiveUpdatesForDeviceChange()
    fun logDebug(message: String)

    suspend fun openPeerTunnel(peerDeviceId: String, forceRefresh: Boolean)
    suspend fun fetchLanJumpPeers(hostDeviceId: String): LanListPeersResponse
    suspend fun refreshDeviceProjects(deviceId: String)
}
