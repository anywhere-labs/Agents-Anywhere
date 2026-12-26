package dev.agentsanywhere.v3.security

import dev.agentsanywhere.v3.AppShellAssembly
import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.CreateShareInviteRequest
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.SasPairingPollResult
import dev.agentsanywhere.v3.core.security.SasPairingSession
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.topology.DeviceTopologyCoordinator

/** Production [DeviceTrustHost] adapter backed by [AppShellAssembly]. */
internal class ShellDeviceTrustHost(
    private val assembly: AppShellAssembly,
) : DeviceTrustHost {
    override fun accountScope(): Scope = assembly.kernel.accountScope
    override val debugDemoActive: Boolean get() = assembly.workspace.debugDemoActive
    override val deviceLabel: String get() = DeviceTopologyCoordinator.deviceLabel()
    override val devices: List<ListDevicesResponseDeviceRecord> get() = assembly.workspace.devices
    override val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord>
        get() = assembly.workspace.normalModeDowngradeDevices
    override val destination: PrimaryDestination get() = assembly.navigation.destination

    override var sasPairingSheet: SasPairingUiState?
        get() = assembly.navigation.sasPairingSheet
        set(value) { assembly.navigation.sasPairingSheet = value }
    override var trustStoreRevision: Int
        get() = assembly.workspace.trustStoreRevision
        set(value) {
            assembly.workspace.trustStoreRevision = value
            if (assembly.workspace.devices.isNotEmpty()) {
                assembly.kernel.lanTopology.recomputeUnifiedDevices()
            }
        }
    override var encryptedConnectionErrorByDevice: Map<String, String>
        get() = assembly.workspace.encryptedConnectionErrorByDevice
        set(value) { assembly.kernel.workspaceSyncEngine.replaceEncryptedConnectionErrors(value) }
    override var deviceInfoById: Map<String, CachedDeviceInfoState>
        get() = assembly.workspace.deviceInfoById
        set(value) { assembly.kernel.workspaceSyncEngine.replaceDeviceInfoMap(value) }
    override var dismissedNormalFallbackIds: Set<String>
        get() = assembly.navigation.dismissedNormalFallbackIds
        set(value) { assembly.navigation.dismissedNormalFallbackIds = value }
    override var manualNormalFallbackDeviceId: String?
        get() = assembly.navigation.manualNormalFallbackDeviceId
        set(value) { assembly.navigation.manualNormalFallbackDeviceId = value }
    override var confirmingNormalFallback: Boolean
        get() = assembly.navigation.confirmingNormalFallback
        set(value) { assembly.navigation.confirmingNormalFallback = value }
    override var unpairConfirmDeviceId: String?
        get() = assembly.navigation.unpairConfirmDeviceId
        set(value) { assembly.navigation.unpairConfirmDeviceId = value }
    override var unpairingDevice: Boolean
        get() = assembly.navigation.unpairingDevice
        set(value) { assembly.navigation.unpairingDevice = value }
    override var activeConversationErrorBanner: String?
        get() = assembly.conversation.activeConversationErrorBanner
        set(value) { assembly.conversation.activeConversationErrorBanner = value }
    override var deviceSettingsRequest: DeviceSettingsRequest?
        get() = assembly.navigation.deviceSettingsRequest
        set(value) { assembly.navigation.deviceSettingsRequest = value }

    override fun isLanDirectDevice(deviceId: String): Boolean = assembly.workspace.isLanDirectDevice(deviceId)
    override fun isLanRelayedDevice(deviceId: String): Boolean = assembly.workspace.isLanRelayedDevice(deviceId)
    override fun isDevicePaired(deviceId: String): Boolean = assembly.deviceTopology.isDevicePaired(deviceId)
    override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean =
        assembly.deviceTopology.isDeviceAccessible(device)
    override fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean =
        assembly.deviceTopology.isDeviceNormalDowngraded(device)

    override fun resolveDeviceName(deviceId: String): String = assembly.deviceTopology.resolveDeviceName(deviceId)
    override fun markEncryptedDeviceActivated(deviceId: String) {
        assembly.workspace.activatedEncryptedDevices.add(deviceId)
    }

    override fun recordFeatureUsed(feature: String) {
        if (!assembly.workspace.debugDemoActive) assembly.telemetry.recordFeatureUsed(feature)
    }

    override fun showToast(message: String, tone: String) = assembly.navigation.showToast(message, tone)

    override fun addClientRevokedListener(listener: (String) -> Unit): () -> Unit =
        assembly.kernel.tunnels.addClientRevokedListener(listener)

    override fun handleDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean, expectedScope: Scope?) {
        assembly.kernel.lanTopology.handleDirectLanFailed(peerDeviceId, err, revoked, expectedScope)
    }

    override fun cancelWatchersAndSlicePersistForDevice(deviceId: String) {
        assembly.kernel.workspaceSyncEngine.disposeDeviceScope(deviceId, clearUnsupported = true)
    }

    override fun purgeDeviceLocalStateAfterTrustRemoval(deviceId: String) {
        assembly.workspace.activatedEncryptedDevices.remove(deviceId)
        assembly.kernel.subscriptionUsageStore.invalidateDevice(deviceId)
        assembly.kernel.workspaceSyncEngine.clearDeviceState(deviceId)
    }

    override fun stopConversationWatch(clearState: Boolean) = assembly.conversationRuntime.stopWatch(clearState)
    override fun syncDeviceWatchers(forceRebuild: Boolean) = assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild)
    override fun restartWatchersForDevice(deviceId: String) = assembly.kernel.workspaceSyncEngine.restartWatchersForDevice(deviceId)
    override fun pushDevicesToActiveWebViews() = assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
    override fun refreshLiveUpdatesForDeviceChange() = assembly.settings.refreshLiveUpdatesForDeviceChange()
    override fun replayCurrentRouteToMain() = assembly.bridgeCoordinator.replayCurrentRouteToMain()
    override fun reconnectActiveConversation(force: Boolean) = assembly.conversationRuntime.reconnectActiveConversation(force)
    override fun removeLanPeer(deviceId: String) = assembly.lanUiActions.removeLanPeer(deviceId)
    override fun applyDeviceUpsert(device: ListDevicesResponseDeviceRecord) = assembly.deviceTopology.applyDeviceUpsert(device)
    override fun applyDeviceRemoved(deviceId: String) = assembly.deviceTopology.applyDeviceRemoved(deviceId)
    override fun closeDeviceSettingsSheet() = assembly.bridgeCoordinator.closeDeviceSettingsSheet()

    override suspend fun startSasSession(deviceId: String, clientLabel: String): SasPairingSession =
        assembly.kernel.sasPairing.start(deviceId, clientLabel)

    override suspend fun pollSasSession(deviceId: String, pairingId: String): SasPairingPollResult =
        assembly.kernel.sasPairing.poll(deviceId, pairingId)

    override suspend fun awaitSasHostApproval(
        deviceId: String,
        pairingId: String,
        initialStatus: String,
        pollIntervalMs: Long,
        maxAttempts: Int,
        onStatus: (String) -> Unit,
    ) {
        assembly.kernel.sasPairing.awaitHostApproval(
            deviceId = deviceId,
            pairingId = pairingId,
            initialStatus = initialStatus,
            pollIntervalMs = pollIntervalMs,
            maxAttempts = maxAttempts,
            onStatus = onStatus,
        )
    }

    override suspend fun confirmAndVerifySas(
        deviceId: String,
        devicePub: String,
        deviceNameHint: String?,
        verifyConnection: suspend () -> Unit,
    ) {
        assembly.kernel.sasPairing.confirmAndVerify(
            deviceId = deviceId,
            devicePub = devicePub,
            deviceNameHint = deviceNameHint,
            verifyConnection = verifyConnection,
        )
    }

    override fun cancelSasSession(pairingId: String) = assembly.kernel.sasPairing.cancel(pairingId)

    override suspend fun verifyPairedConnection(deviceId: String) {
        assembly.kernel.tunnels.verifyPairedConnection(deviceId)
    }

    override suspend fun invalidateTunnel(deviceId: String) {
        assembly.kernel.tunnels.invalidate(deviceId)
    }

    override suspend fun removeTrustRecord(deviceId: String) {
        assembly.kernel.trustStore.remove(deviceId)
    }

    override suspend fun revokeRemotePairedClientBestEffort(deviceId: String) {
        val dev = assembly.workspace.devices.firstOrNull { it.id == deviceId } ?: return
        if (!assembly.deviceTopology.isDeviceAccessible(dev)) return
        runCatching {
            val myPub = assembly.kernel.identityStore.publicKey()
            assembly.kernel.tunnels.withDeviceClient(deviceId) { it.revokePairedClient(clientPubKey = myPub) }
        }
    }

    override suspend fun refreshDeviceProjects(deviceId: String) = assembly.workspace.refreshDeviceProjects(deviceId)
    override suspend fun refreshAllSessions() = assembly.workspace.refreshAllSessions()
    override suspend fun openEncryptedTunnel(deviceId: String, forceRefresh: Boolean) {
        assembly.kernel.tunnels.tunnel(deviceId, forceRefresh = forceRefresh)
    }

    override suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse =
        assembly.kernel.auth.listDeviceShares(deviceId)

    override suspend fun createDeviceShareInvite(
        deviceId: String,
        req: CreateShareInviteRequest,
    ): CreateShareInviteResponse = assembly.kernel.auth.createDeviceShareInvite(deviceId = deviceId, req = req)

    override suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse =
        assembly.kernel.auth.revokeDeviceShare(deviceId, shareId)

    override suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean =
        assembly.kernel.auth.revokeDeviceShareInvite(deviceId, inviteId).ok

    override suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse =
        assembly.kernel.auth.previewShareInvite(token)

    override suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse =
        assembly.kernel.auth.acceptShareInvite(token)

    override suspend fun leaveSharedDevice(deviceId: String) {
        assembly.kernel.auth.leaveSharedDevice(deviceId)
    }

    override suspend fun deleteControlDevice(deviceId: String): Boolean = assembly.kernel.control.deleteDevice(deviceId)
}
