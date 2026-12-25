package dev.agentsanywhere.v3.topology

import android.util.Log
import dev.agentsanywhere.v3.AppState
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

/** Production [LanTopologyHost] adapter backed by [AppState]. */
internal class AppStateLanTopologyHost(
    private val state: AppState,
) : LanTopologyHost {
    override fun accountScope(): Scope = state.accountScope
    override val debugDemoActive: Boolean get() = state.debugDemoActive
    override val isSignedInCloud: Boolean get() = state.isSignedInCloud
    override val canEnterWorkspace: Boolean get() = state.canEnterWorkspace
    override val lanOnlyCacheScopeKey: String get() = AppState.LAN_ONLY_CACHE_SCOPE

    override var activeAccountScopeKey: String?
        get() = state.activeAccountScopeKey
        set(value) { state.activeAccountScopeKey = value }

    override var lanOnlyMode: Boolean
        get() = state.lanOnlyMode
        set(value) { state.lanOnlyMode = value }
    override var cloudDevices: List<ListDevicesResponseDeviceRecord>
        get() = state.cloudDevices
        set(value) { state.cloudDevices = value }
    override var lanDirectPeers: List<LanPeerRecord>
        get() = state.lanDirectPeers
        set(value) { state.lanDirectPeers = value }
    override var lanRuntimeById: Map<String, LanPeerRuntimeState>
        get() = state.lanRuntimeById
        set(value) { state.lanRuntimeById = value }
    override var lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>
        get() = state.lanRelayedByHost
        set(value) { state.lanRelayedByHost = value }
    override var cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>
        get() = state.cloudRelayedByHost
        set(value) { state.cloudRelayedByHost = value }
    override var lanRelayedPeers: List<LanRelayedPeerEntry>
        get() = state.lanRelayedPeers
        set(value) { state.lanRelayedPeers = value }
    override var devices: List<ListDevicesResponseDeviceRecord>
        get() = state.devices
        set(value) { state.devices = value }
    override var devicesLoaded: Boolean
        get() = state.devicesLoaded
        set(value) { state.devicesLoaded = value }
    override var deviceInfoById: Map<String, CachedDeviceInfoState>
        get() = state.deviceInfoById
        set(value) { state.deviceInfoById = value }
    override var encryptedConnectionErrorByDevice: Map<String, String>
        get() = state.encryptedConnectionErrorByDevice
        set(value) { state.encryptedConnectionErrorByDevice = value }
    override var mergeState: SessionMergeState
        get() = state.mergeState
        set(value) { state.mergeState = value }
    override var destination: PrimaryDestination
        get() = state.destination
        set(value) { state.destination = value }

    override var activeMenu: MenuRequest?
        get() = state.activeMenu
        set(value) { state.activeMenu = value }
    override var drawerOpen: Boolean
        get() = state.drawerOpen
        set(value) { state.drawerOpen = value }
    override var settingsOpen: Boolean
        get() = state.settingsOpen
        set(value) { state.settingsOpen = value }
    override var deviceSettingsRequest: DeviceSettingsRequest?
        get() = state.deviceSettingsRequest
        set(value) { state.deviceSettingsRequest = value }
    override var panelSheet: PanelSheetState?
        get() = state.panelSheet
        set(value) { state.panelSheet = value }
    override var complexWebSheet: ComplexWebSheetState?
        get() = state.complexWebSheet
        set(value) { state.complexWebSheet = value }
    override var addLanDeviceSheetOpen: Boolean
        get() = state.addLanDeviceSheetOpen
        set(value) { state.addLanDeviceSheetOpen = value }
    override var addLanFromSignIn: Boolean
        get() = state.addLanFromSignIn
        set(value) { state.addLanFromSignIn = value }
    override var pendingLanPairingUri: String?
        get() = state.pendingLanPairingUri
        set(value) { state.pendingLanPairingUri = value }
    override var debugLanConnectInitialMode: String?
        get() = state.debugLanConnectInitialMode
        set(value) { state.debugLanConnectInitialMode = value }

    override fun persistLanOnlyMode(enabled: Boolean) {
        state.prefs.edit().putBoolean(AppState.PREF_LAN_ONLY_MODE, enabled).apply()
    }

    override fun completeOnboarding() = state.completeOnboarding()
    override fun activateLanOnlyWorkspaceScope() = state.activateLanOnlyWorkspaceScope()
    override fun resetAccountScope(scopeKey: String): Scope = state.resetAccountScope(scopeKey)

    override fun allStoredLanPeers(): List<LanPeerRecord> = state.lanPeerStore.all()
    override fun getStoredLanPeer(deviceId: String): LanPeerRecord? = state.lanPeerStore.get(deviceId)
    override fun upsertStoredLanPeer(record: LanPeerRecord): LanPeerRecord = state.lanPeerStore.upsert(record)
    override fun removeStoredLanPeer(deviceId: String) {
        state.lanPeerStore.remove(deviceId)
    }

    override fun clearStoredLanPeers() = state.lanPeerStore.clear()
    override fun updateStoredLanConnectionSuccess(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        remoteEndpoints: List<LanEndpoint>,
        hello: LanHelloPayload,
    ) {
        state.lanPeerStore.updateConnectionSuccess(
            peerDeviceId = peerDeviceId,
            winningEndpoint = winningEndpoint,
            remoteEndpoints = remoteEndpoints,
            hello = hello,
        )
    }

    override fun cancelAllDeviceWatchers() = state.cancelAllDeviceWatchers()
    override fun stopConversationWatch(clearState: Boolean) = state.stopConversationWatch(clearState)
    override fun cleanupRemovedDevice(deviceId: String) = state.cleanupRemovedDevice(deviceId)
    override fun syncDeviceWatchers(forceRebuild: Boolean) = state.syncDeviceWatchers(forceRebuild)
    override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = state.isDeviceAccessible(device)
    override fun resolveDeviceName(deviceId: String): String = state.resolveDeviceName(deviceId)
    override fun openDevice(deviceId: String) = state.openDevice(deviceId)
    override fun reconnectActiveConversation(force: Boolean) = state.reconnectActiveConversation(force)
    override fun showToast(message: String, tone: String) = state.showToast(message, tone)
    override fun updateTunnelDeviceHints(unifiedDevices: List<ListDevicesResponseDeviceRecord>) {
        state.tunnelPool.updateDeviceHints(unifiedDevices)
    }

    override fun reconcileDeviceTopologyDomain() = state.reconcileDeviceTopologyDomain()

    override fun pushDevicesToActiveWebViews() = state.pushDevicesToActiveWebViews()
    override fun publishPushRuntimeSnapshot() = state.publishPushRuntimeSnapshot()
    override fun refreshLiveUpdatesForDeviceChange() = state.refreshLiveUpdatesForDeviceChange()
    override fun logDebug(message: String) {
        Log.d(TAG, message)
    }

    override suspend fun openPeerTunnel(peerDeviceId: String, forceRefresh: Boolean) {
        state.tunnelPool.tunnel(peerDeviceId, forceRefresh = forceRefresh)
    }

    override suspend fun fetchLanJumpPeers(hostDeviceId: String): LanListPeersResponse =
        state.tunnelPool.withDeviceClient(hostDeviceId) { it.lanListPeers() }

    override suspend fun refreshDeviceProjects(deviceId: String) = state.refreshDeviceProjects(deviceId)

    companion object {
        private const val TAG = "AAv3LanTopology"
    }
}
