package dev.agentsanywhere.v3.topology

import android.os.Looper
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.topology.LanDirectConnectEvent
import dev.agentsanywhere.v3.core.topology.LanTopologySnapshot

/**
 * Pure UI-only LAN sheet, navigation, and toast actions for Android `AppState`.
 * All topology state, per-peer `Scope`s, probing, 1-hop relay discovery, and route tables
 * live strictly in pure Core `AppKernel.lanTopology` (`LanTopologyEngine`).
 */
internal class LanUiActions(
    private val state: AppState,
) {
    fun attach(appScope: Scope) {
        state.kernel.lanTopology.setDisplayNameResolver { id -> state.resolveDeviceName(id) }
        state.kernel.lanTopology.setSuspendedProvider { state.debugDemoActive }
        state.kernel.lanTopology.watch(appScope, emitCurrent = true) { next ->
            applySnapshot(next)
        }
        state.kernel.lanTopology.watchDirectEvents(appScope) { event ->
            handleDirectLanEvent(event)
        }
    }

    fun applySnapshot(next: LanTopologySnapshot) {
        val apply = {
            if (state.lanTopologySnapshot.revision <= next.revision) {
                val prevDevices = state.lanTopologySnapshot.unifiedDevices
                state.lanTopologySnapshot = next
                if (state.lanOnlyMode && !state.isSignedInCloud) state.kernel.workspaceSyncEngine.setDevicesLoaded(true, null)
                if (next.unifiedDevices != prevDevices) {
                    state.publishPushRuntimeSnapshot()
                }
            }
        }
        val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
        if (mainLooper == null || Looper.myLooper() == mainLooper) apply() else state.appScope.launch { apply() }
    }

    fun recomputeUnifiedDevices(notifyWebViews: Boolean) {
        val prev = state.devices
        val next = state.kernel.lanTopology.recomputeUnifiedDevices()
        applySnapshot(next)
        if (state.lanOnlyMode && !state.isSignedInCloud) state.kernel.workspaceSyncEngine.setDevicesLoaded(true, null)
        val changed = next.unifiedDevices != prev
        if (notifyWebViews && changed) {
            state.pushDevicesToActiveWebViews()
            state.publishPushRuntimeSnapshot()
            state.refreshLiveUpdatesForDeviceChange()
        } else if (changed) {
            state.publishPushRuntimeSnapshot()
        }
    }

    suspend fun refreshLanJumpPeers(hostDeviceId: String) {
        val result = state.kernel.lanTopology.refreshLanJumpPeers(hostDeviceId)
        for (removedId in result.removedDeviceIds) state.cleanupRemovedDevice(removedId)
        if (result.devicesChanged) {
            state.pushDevicesToActiveWebViews()
            state.refreshLiveUpdatesForDeviceChange()
        }
        state.syncDeviceWatchers(forceRebuild = false)
        val bound = state.accountScope
        for (peerId in result.newlyOnlineRelayedIds) {
            state.launchInAccountScope(bound) { state.refreshDeviceProjects(peerId) }
        }
    }

    suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null) {
        val result = state.kernel.lanTopology.refreshCloudRelayedPeers(hostDeviceId)
        for (removedId in result.removedDeviceIds) state.cleanupRemovedDevice(removedId)
        if (result.devicesChanged) {
            state.pushDevicesToActiveWebViews()
            state.refreshLiveUpdatesForDeviceChange()
        }
        if (result.devicesChanged || result.newlyOnlineRelayedIds.isNotEmpty()) {
            state.syncDeviceWatchers(forceRebuild = false)
        }
        val bound = state.accountScope
        for (peerId in result.newlyOnlineRelayedIds) {
            state.launchInAccountScope(bound) { state.refreshDeviceProjects(peerId) }
        }
    }

    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) {
        if (state.isSignedInCloud) return
        state.activeMenu = null
        state.drawerOpen = false
        state.pendingLanPairingUri = initialUri?.trim()?.takeIf { it.isNotEmpty() }
        state.addLanFromSignIn = fromSignIn
        state.addLanDeviceSheetOpen = true
    }

    fun closeAddLanDeviceSheet() {
        state.addLanDeviceSheetOpen = false
        state.addLanFromSignIn = false
        state.pendingLanPairingUri = null
        state.debugLanConnectInitialMode = null
    }

    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) {
        if (state.isSignedInCloud) return
        val alreadyEmpty = state.lanPeerStore.all().isEmpty()
        if (!state.lanOnlyMode) {
            state.enterLanLifecycleMode()
        }
        if (openAddIfEmpty && alreadyEmpty) {
            openAddLanDeviceSheet(fromSignIn = true)
        }
    }

    fun disconnectLanAndReturnToSignIn() {
        if (state.isSignedInCloud) return
        state.completeOnboarding()
        state.settingsOpen = false
        state.deviceSettingsRequest = null
        state.panelSheet = null
        state.complexWebSheet = null
        state.drawerOpen = false
        closeAddLanDeviceSheet()
        val cleared = state.kernel.lanTopology.clearAllDirectPeers()
        state.exitLanLifecycleMode()
        for (id in cleared.removedDeviceIds) {
            state.cleanupRemovedDevice(id)
        }
        state.kernel.workspaceSyncEngine.clearMergeState()
        state.destination = PrimaryDestination.NewSession()
    }

    suspend fun completeLanPeerPaired(
        record: LanPeerRecord,
        endpoint: LanEndpoint,
        hello: LanHelloPayload,
        activateImmediately: Boolean = false,
    ): String? {
        if (state.isSignedInCloud) return "当前已登录云端账号"
        val existingOtherHosts = state.lanPeerStore.all().any { it.peerDeviceId != record.peerDeviceId }
        if (existingOtherHosts) {
            state.cancelAllDeviceWatchers()
            state.stopConversationWatch(clearState = true)
        }
        val result = state.kernel.lanTopology.upsertPairedPeer(
            record = record,
            endpoint = endpoint,
            hello = hello,
            verifyTunnel = !activateImmediately,
        )
        for (removedId in result.removedDeviceIds) {
            state.cleanupRemovedDevice(removedId)
        }
        if (activateImmediately) {
            if (!state.lanOnlyMode) {
                state.enterLanLifecycleMode()
            }
            closeAddLanDeviceSheet()
            state.showToast("已连接「${record.name}」", "success")
            state.kernel.lanTopology.connectDirectPeer(record.peerDeviceId, forceRefresh = true)
            state.openDevice(record.peerDeviceId)
            return null
        }
        return result.errorMessage
    }

    fun enterPairedLanWorkspace(deviceId: String? = null) {
        if (state.isSignedInCloud) return
        val targetId = deviceId ?: state.primaryLanHost?.peerDeviceId
        val alreadyLanOnly = state.lanOnlyMode
        closeAddLanDeviceSheet()
        if (!alreadyLanOnly) {
            state.enterLanLifecycleMode()
        } else {
            state.recomputeUnifiedDevices(notifyWebViews = true)
            if (targetId != null) {
                state.kernel.lanTopology.connectDirectPeer(targetId, forceRefresh = false)
            }
        }
        state.destination = PrimaryDestination.NewSession(targetId)
    }

    fun removeLanPeer(deviceId: String) {
        val removed = state.lanPeerStore.get(deviceId) ?: return
        if (!state.isSignedInCloud && state.lanOnlyMode) {
            disconnectLanAndReturnToSignIn()
            state.showToast("已断开「${removed.name}」的连接")
            return
        }
        val res = state.kernel.lanTopology.removeDirectPeer(deviceId)
        for (id in res.removedDeviceIds) {
            state.cleanupRemovedDevice(id)
        }
        state.pushDevicesToActiveWebViews()
        state.showToast("已移除内网设备「${removed.name}」")
    }

    fun handleDirectLanEvent(event: LanDirectConnectEvent) {
        when (event) {
            is LanDirectConnectEvent.Connected -> {
                val peerId = event.peerDeviceId
                state.kernel.workspaceSyncEngine.setEncryptedConnectionError(peerId, null)
                state.syncDeviceWatchers(forceRebuild = false)
                val targetScope = state.accountScope
                state.launchInAccountScope(targetScope) { state.refreshDeviceProjects(peerId) }
                state.launchInAccountScope(targetScope) { state.refreshLanJumpPeers(peerId) }
                val conv = state.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == peerId) {
                    state.reconnectActiveConversation(force = false)
                }
            }
            is LanDirectConnectEvent.Failed -> {
                state.syncDeviceWatchers(forceRebuild = false)
                if (event.revoked) {
                    val name = state.resolveDeviceName(event.peerDeviceId)
                    state.showToast("「$name」已移除本机内网配对权限，请重新配对。", "warning")
                }
            }
        }
    }
}
