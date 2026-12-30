package dev.agentsanywhere.v3.topology

import dev.agentsanywhere.v3.i18n.l10n

import dev.agentsanywhere.v3.AppShellAssembly
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.topology.LanDirectConnectEvent
import dev.agentsanywhere.v3.core.topology.LanTopologySnapshot
import kotlinx.coroutines.CoroutineScope

/**
 * Pure UI-only LAN sheet, navigation, and toast actions for Android [AppShellAssembly].
 * All topology state, per-peer `Scope`s, probing, 1-hop relay discovery, and route tables
 * live strictly in pure Core `AppKernel.lanTopology` (`LanTopologyEngine`).
 */
internal class LanUiActions(
    private val assembly: AppShellAssembly,
) {
    fun attach(appScope: Scope) {
        assembly.kernel.lanTopology.setDisplayNameResolver { id -> assembly.deviceTopology.resolveDeviceName(id) }
        assembly.kernel.lanTopology.setSuspendedProvider { assembly.workspace.debugDemoActive }
        assembly.kernel.lanTopology.watchDirectEvents(appScope) { event ->
            handleDirectLanEvent(event)
        }
    }

    fun applySnapshot(next: LanTopologySnapshot) {
        assembly.workspace.applyLanSnapshot(next)
    }

    fun recomputeUnifiedDevices(notifyWebViews: Boolean) {
        val prev = assembly.workspace.devices
        val next = assembly.kernel.lanTopology.recomputeUnifiedDevices()
        applySnapshot(next)
        if (assembly.workspace.lanOnlyMode && !assembly.workspace.isSignedInCloud) {
            assembly.kernel.workspaceSyncEngine.setDevicesLoaded(true, null)
        }
        val changed = next.unifiedDevices != prev
        if (notifyWebViews && changed) {
            assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
            assembly.settings.publishPushRuntimeSnapshot()
            assembly.settings.refreshLiveUpdatesForDeviceChange()
        } else if (changed) {
            assembly.settings.publishPushRuntimeSnapshot()
        }
    }

    suspend fun refreshLanJumpPeers(hostDeviceId: String) {
        val result = assembly.kernel.lanTopology.refreshLanJumpPeers(hostDeviceId)
        for (removedId in result.removedDeviceIds) assembly.deviceTopology.cleanupRemovedDevice(removedId)
        if (result.devicesChanged) {
            assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
            assembly.settings.refreshLiveUpdatesForDeviceChange()
        }
        assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
        val bound = assembly.kernel.accountScope
        for (peerId in result.newlyOnlineRelayedIds) {
            launchOn(bound) { assembly.workspace.refreshDeviceProjects(peerId) }
        }
    }

    suspend fun refreshCloudRelayedPeers(hostDeviceId: String? = null) {
        val result = assembly.kernel.lanTopology.refreshCloudRelayedPeers(hostDeviceId)
        for (removedId in result.removedDeviceIds) assembly.deviceTopology.cleanupRemovedDevice(removedId)
        if (result.devicesChanged) {
            assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
            assembly.settings.refreshLiveUpdatesForDeviceChange()
        }
        if (result.devicesChanged || result.newlyOnlineRelayedIds.isNotEmpty()) {
            assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
        }
        val bound = assembly.kernel.accountScope
        for (peerId in result.newlyOnlineRelayedIds) {
            launchOn(bound) { assembly.workspace.refreshDeviceProjects(peerId) }
        }
    }

    fun openAddLanDeviceSheet(initialUri: String? = null, fromSignIn: Boolean = false) {
        if (assembly.workspace.isSignedInCloud) return
        assembly.navigation.activeMenu = null
        assembly.navigation.drawerOpen = false
        assembly.navigation.pendingLanPairingUri = initialUri?.trim()?.takeIf { it.isNotEmpty() }
        assembly.navigation.addLanFromSignIn = fromSignIn
        assembly.navigation.addLanDeviceSheetOpen = true
    }

    fun closeAddLanDeviceSheet() {
        assembly.navigation.addLanDeviceSheetOpen = false
        assembly.navigation.addLanFromSignIn = false
        assembly.navigation.pendingLanPairingUri = null
        assembly.navigation.debugLanConnectInitialMode = null
    }

    fun enterLanOnlyMode(openAddIfEmpty: Boolean = true) {
        if (assembly.workspace.isSignedInCloud) return
        val alreadyEmpty = assembly.kernel.lanStore.all().isEmpty()
        if (!assembly.workspace.lanOnlyMode) {
            assembly.kernel.accountLifecycle.enterLanMode()
        }
        if (openAddIfEmpty && alreadyEmpty) {
            openAddLanDeviceSheet(fromSignIn = true)
        }
    }

    fun disconnectLanAndReturnToSignIn() {
        if (assembly.workspace.isSignedInCloud) return
        assembly.settings.completeOnboarding()
        assembly.navigation.settingsOpen = false
        assembly.navigation.deviceSettingsRequest = null
        assembly.navigation.panelSheet = null
        assembly.navigation.complexWebSheet = null
        assembly.navigation.drawerOpen = false
        closeAddLanDeviceSheet()
        val cleared = assembly.kernel.lanTopology.clearAllDirectPeers()
        assembly.kernel.accountLifecycle.exitLanMode()
        for (id in cleared.removedDeviceIds) {
            assembly.deviceTopology.cleanupRemovedDevice(id)
        }
        assembly.kernel.workspaceSyncEngine.clearMergeState()
        assembly.navigation.destination = PrimaryDestination.NewSession()
    }

    suspend fun completeLanPeerPaired(
        record: LanPeerRecord,
        endpoint: LanEndpoint,
        hello: LanHelloPayload,
        activateImmediately: Boolean = false,
    ): String? {
        if (assembly.workspace.isSignedInCloud) return l10n("当前已登录云端账号")
        val existingOtherHosts = assembly.kernel.lanStore.all().any { it.peerDeviceId != record.peerDeviceId }
        if (existingOtherHosts) {
            assembly.kernel.workspaceSyncEngine.cancelAllDeviceWatchers()
            assembly.conversationRuntime.stopWatch(clearState = true)
        }
        val result = assembly.kernel.lanTopology.upsertPairedPeer(
            record = record,
            endpoint = endpoint,
            hello = hello,
            verifyTunnel = !activateImmediately,
        )
        for (removedId in result.removedDeviceIds) {
            assembly.deviceTopology.cleanupRemovedDevice(removedId)
        }
        if (activateImmediately) {
            if (!assembly.workspace.lanOnlyMode) {
                assembly.kernel.accountLifecycle.enterLanMode()
            }
            closeAddLanDeviceSheet()
            assembly.navigation.showToast(l10n("已连接「{0}」", record.name), "success")
            assembly.kernel.lanTopology.connectDirectPeer(record.peerDeviceId, forceRefresh = true)
            assembly.navigation.openDevice(record.peerDeviceId)
            return null
        }
        return result.errorMessage
    }

    fun enterPairedLanWorkspace(deviceId: String? = null) {
        if (assembly.workspace.isSignedInCloud) return
        val targetId = deviceId ?: assembly.workspace.primaryLanHost?.peerDeviceId
        val alreadyLanOnly = assembly.workspace.lanOnlyMode
        closeAddLanDeviceSheet()
        if (!alreadyLanOnly) {
            assembly.kernel.accountLifecycle.enterLanMode()
        } else {
            recomputeUnifiedDevices(notifyWebViews = true)
            if (targetId != null) {
                assembly.kernel.lanTopology.connectDirectPeer(targetId, forceRefresh = false)
            }
        }
        assembly.navigation.destination = PrimaryDestination.NewSession(targetId)
    }

    fun removeLanPeer(deviceId: String) {
        val removed = assembly.kernel.lanStore.get(deviceId) ?: return
        if (!assembly.workspace.isSignedInCloud && assembly.workspace.lanOnlyMode) {
            disconnectLanAndReturnToSignIn()
            assembly.navigation.showToast(l10n("已断开「{0}」的连接", removed.name))
            return
        }
        val res = assembly.kernel.lanTopology.removeDirectPeer(deviceId)
        for (id in res.removedDeviceIds) {
            assembly.deviceTopology.cleanupRemovedDevice(id)
        }
        assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
        assembly.navigation.showToast(l10n("已移除内网设备「{0}」", removed.name))
    }

    fun handleDirectLanEvent(event: LanDirectConnectEvent) {
        when (event) {
            is LanDirectConnectEvent.Connected -> {
                val peerId = event.peerDeviceId
                assembly.kernel.workspaceSyncEngine.setEncryptedConnectionError(peerId, null)
                assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
                val targetScope = assembly.kernel.accountScope
                launchOn(targetScope) { assembly.workspace.refreshDeviceProjects(peerId) }
                launchOn(targetScope) { refreshLanJumpPeers(peerId) }
                val conv = assembly.navigation.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == peerId) {
                    assembly.conversationRuntime.reconnectActiveConversation(force = false)
                }
            }
            is LanDirectConnectEvent.Failed -> {
                assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
                if (event.revoked) {
                    val name = assembly.deviceTopology.resolveDeviceName(event.peerDeviceId)
                    assembly.navigation.showToast(l10n("「{0}」已移除本机内网配对权限，请重新配对。", name), "warning")
                }
            }
        }
    }

    private fun launchOn(scope: Scope, block: suspend CoroutineScope.() -> Unit) {
        if (scope.isDisposed) return
        try {
            scope.launch(block)
        } catch (_: ScopeDisposedException) {
            // Scope disposed concurrently; ignore safely.
        }
    }
}
