package dev.agentsanywhere.v3.security

import dev.agentsanywhere.v3.AppState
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
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.SasPairingPollResult
import dev.agentsanywhere.v3.core.security.SasPairingSession
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState

/** Production [DeviceTrustHost] adapter backed by [AppState]. */
internal class AppStateDeviceTrustHost(
    private val state: AppState,
) : DeviceTrustHost {
    override fun accountScope(): Scope = state.accountScope
    override val debugDemoActive: Boolean get() = state.debugDemoActive
    override val deviceLabel: String get() = state.deviceLabel
    override val devices: List<ListDevicesResponseDeviceRecord> get() = state.devices
    override val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord> get() = state.normalModeDowngradeDevices
    override val destination: PrimaryDestination get() = state.destination

    override var sasPairingSheet: SasPairingUiState?
        get() = state.sasPairingSheet
        set(value) { state.sasPairingSheet = value }
    override var trustStoreRevision: Int
        get() = state.trustStoreRevision
        set(value) { state.trustStoreRevision = value }
    override var encryptedConnectionErrorByDevice: Map<String, String>
        get() = state.encryptedConnectionErrorByDevice
        set(value) { state.encryptedConnectionErrorByDevice = value }
    override var deviceInfoById: Map<String, CachedDeviceInfoState>
        get() = state.deviceInfoById
        set(value) { state.deviceInfoById = value }
    override var dismissedNormalFallbackIds: Set<String>
        get() = state.dismissedNormalFallbackIds
        set(value) { state.dismissedNormalFallbackIds = value }
    override var manualNormalFallbackDeviceId: String?
        get() = state.manualNormalFallbackDeviceId
        set(value) { state.manualNormalFallbackDeviceId = value }
    override var confirmingNormalFallback: Boolean
        get() = state.confirmingNormalFallback
        set(value) { state.confirmingNormalFallback = value }
    override var unpairConfirmDeviceId: String?
        get() = state.unpairConfirmDeviceId
        set(value) { state.unpairConfirmDeviceId = value }
    override var unpairingDevice: Boolean
        get() = state.unpairingDevice
        set(value) { state.unpairingDevice = value }
    override var activeConversationErrorBanner: String?
        get() = state.activeConversationErrorBanner
        set(value) { state.activeConversationErrorBanner = value }
    override var deviceSettingsRequest: DeviceSettingsRequest?
        get() = state.deviceSettingsRequest
        set(value) { state.deviceSettingsRequest = value }

    override fun isLanDirectDevice(deviceId: String): Boolean = state.isLanDirectDevice(deviceId)
    override fun isLanRelayedDevice(deviceId: String): Boolean = state.isLanRelayedDevice(deviceId)
    override fun isDevicePaired(deviceId: String): Boolean = state.isDevicePaired(deviceId)
    override fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean = state.isDeviceAccessible(device)
    override fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean =
        state.isDeviceNormalDowngraded(device)

    override fun resolveDeviceName(deviceId: String): String = state.resolveDeviceName(deviceId)
    override fun markEncryptedDeviceActivated(deviceId: String) {
        state.activatedEncryptedDevices.add(deviceId)
    }

    override fun recordFeatureUsed(feature: String) {
        if (!state.debugDemoActive) state.telemetry.recordFeatureUsed(feature)
    }

    override fun showToast(message: String, tone: String) = state.showToast(message, tone)

    override fun addClientRevokedListener(listener: (String) -> Unit): () -> Unit =
        state.tunnelPool.addClientRevokedListener(listener)

    override fun handleDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean, expectedScope: Scope?) {
        state.handleDirectLanFailedFromTrust(peerDeviceId, err, revoked, expectedScope)
    }

    override fun cancelWatchersAndSlicePersistForDevice(deviceId: String) {
        state.deviceSessionWatchers.remove(deviceId)?.cancel()
        state.deviceWatchers.remove(deviceId)?.cancel()
        state.deviceWatchUnsupported.remove(deviceId)
        state.slicePersistJobs.remove(deviceId)?.cancel()
    }

    override fun purgeDeviceLocalStateAfterTrustRemoval(deviceId: String) {
        state.activatedEncryptedDevices.remove(deviceId)
        state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice - deviceId
        state.deviceInfoById = state.deviceInfoById - deviceId
        state.deviceUsageSupportedAgents = state.deviceUsageSupportedAgents - deviceId
        state.deviceAgentMetadataLoaded = state.deviceAgentMetadataLoaded - deviceId
        state.projectsStore.removeDevice(state.currentProjectAccountScope(), deviceId)
        state.projectsByDevice = state.projectsStore.snapshotMap()
        state.sessionMetaMutations.onDeviceRemoved(deviceId)
        state.sortModeByDevice = state.sortModeByDevice - deviceId
        state.subscriptionUsageStore.invalidateDevice(deviceId)
        state.mergeState = SessionMerge.removeDevice(state.mergeState, deviceId)
        state.removeSessionSliceAsync(deviceId)
    }

    override fun stopConversationWatch(clearState: Boolean) = state.stopConversationWatch(clearState)
    override fun syncDeviceWatchers(forceRebuild: Boolean) = state.syncDeviceWatchers(forceRebuild)
    override fun restartWatchersForDevice(deviceId: String) = state.restartWatchersForDevice(deviceId)
    override fun pushDevicesToActiveWebViews() = state.pushDevicesToActiveWebViews()
    override fun refreshLiveUpdatesForDeviceChange() = state.refreshLiveUpdatesForDeviceChange()
    override fun replayCurrentRouteToMain() = state.replayCurrentRouteToMain()
    override fun reconnectActiveConversation(force: Boolean) = state.reconnectActiveConversation(force)
    override fun removeLanPeer(deviceId: String) = state.removeLanPeer(deviceId)
    override fun applyDeviceUpsert(device: ListDevicesResponseDeviceRecord) = state.applyDeviceUpsert(device)
    override fun applyDeviceRemoved(deviceId: String) = state.applyDeviceRemoved(deviceId)
    override fun closeDeviceSettingsSheet() = state.closeDeviceSettingsSheet()

    override suspend fun startSasSession(deviceId: String, clientLabel: String): SasPairingSession =
        state.sasCoordinator.start(deviceId, clientLabel)

    override suspend fun pollSasSession(deviceId: String, pairingId: String): SasPairingPollResult =
        state.sasCoordinator.poll(deviceId, pairingId)

    override suspend fun awaitSasHostApproval(
        deviceId: String,
        pairingId: String,
        initialStatus: String,
        pollIntervalMs: Long,
        maxAttempts: Int,
        onStatus: (String) -> Unit,
    ) {
        state.sasCoordinator.awaitHostApproval(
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
        state.sasCoordinator.confirmAndVerify(
            deviceId = deviceId,
            devicePub = devicePub,
            deviceNameHint = deviceNameHint,
            verifyConnection = verifyConnection,
        )
    }

    override fun cancelSasSession(pairingId: String) = state.sasCoordinator.cancel(pairingId)

    override suspend fun verifyPairedConnection(deviceId: String) {
        state.tunnelPool.verifyPairedConnection(deviceId)
    }

    override suspend fun invalidateTunnel(deviceId: String) {
        state.tunnelPool.invalidate(deviceId)
    }

    override suspend fun removeTrustRecord(deviceId: String) {
        state.trustStore.remove(deviceId)
    }

    override suspend fun revokeRemotePairedClientBestEffort(deviceId: String) {
        val dev = state.devices.firstOrNull { it.id == deviceId } ?: return
        if (!state.isDeviceAccessible(dev)) return
        runCatching {
            val myPub = state.identityStore.publicKey()
            state.tunnelPool.withDeviceClient(deviceId) { it.revokePairedClient(clientPubKey = myPub) }
        }
    }

    override suspend fun refreshDeviceProjects(deviceId: String) = state.refreshDeviceProjects(deviceId)
    override suspend fun refreshAllSessions() = state.refreshAllSessions()
    override suspend fun openEncryptedTunnel(deviceId: String, forceRefresh: Boolean) {
        state.tunnelPool.tunnel(deviceId, forceRefresh = forceRefresh)
    }

    override suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse =
        state.auth.listDeviceShares(deviceId)

    override suspend fun createDeviceShareInvite(
        deviceId: String,
        req: CreateShareInviteRequest,
    ): CreateShareInviteResponse = state.auth.createDeviceShareInvite(deviceId = deviceId, req = req)

    override suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse =
        state.auth.revokeDeviceShare(deviceId, shareId)

    override suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean =
        state.auth.revokeDeviceShareInvite(deviceId, inviteId).ok

    override suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse =
        state.auth.previewShareInvite(token)

    override suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse =
        state.auth.acceptShareInvite(token)

    override suspend fun leaveSharedDevice(deviceId: String) {
        state.auth.leaveSharedDevice(deviceId)
    }
    override suspend fun deleteControlDevice(deviceId: String): Boolean = state.control.deleteDevice(deviceId)
}
