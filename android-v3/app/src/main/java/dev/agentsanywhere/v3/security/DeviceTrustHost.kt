package dev.agentsanywhere.v3.security

import dev.agentsanywhere.v3.DeviceSettingsRequest
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.auth.AcceptShareInviteResponse
import dev.agentsanywhere.v3.core.auth.CreateShareInviteRequest
import dev.agentsanywhere.v3.core.auth.CreateShareInviteResponse
import dev.agentsanywhere.v3.core.auth.DeviceShareInviteView
import dev.agentsanywhere.v3.core.auth.DeviceShareMemberView
import dev.agentsanywhere.v3.core.auth.DeviceSharesListResponse
import dev.agentsanywhere.v3.core.auth.RevokeShareResponse
import dev.agentsanywhere.v3.core.auth.ShareInvitePreviewResponse
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.SasPairingPollResult
import dev.agentsanywhere.v3.core.security.SasPairingSession
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState

/**
 * Host contract between [DeviceTrustAndShareController] and [dev.agentsanywhere.v3.AppShellAssembly].
 * Keeps SAS pairing, tunnel revocation, E2EE trust cleanup, sharing REST APIs, and
 * normal-mode fallback decoupled from Android Framework for deterministic JVM unit testing.
 */
internal interface DeviceTrustHost {
    fun accountScope(): Scope
    val debugDemoActive: Boolean
    val deviceLabel: String
    val devices: List<ListDevicesResponseDeviceRecord>
    val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord>
    val destination: PrimaryDestination

    var sasPairingSheet: SasPairingUiState?
    var trustStoreRevision: Int
    var encryptedConnectionErrorByDevice: Map<String, String>
    var deviceInfoById: Map<String, CachedDeviceInfoState>
    var dismissedNormalFallbackIds: Set<String>
    var manualNormalFallbackDeviceId: String?
    var confirmingNormalFallback: Boolean
    var unpairConfirmDeviceId: String?
    var unpairingDevice: Boolean
    var activeConversationErrorBanner: String?
    var deviceSettingsRequest: DeviceSettingsRequest?

    fun isLanDirectDevice(deviceId: String): Boolean
    fun isLanRelayedDevice(deviceId: String): Boolean
    fun isDevicePaired(deviceId: String): Boolean
    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean
    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean
    fun resolveDeviceName(deviceId: String): String
    fun markEncryptedDeviceActivated(deviceId: String)
    fun recordFeatureUsed(feature: String)
    fun showToast(message: String, tone: String = "default")

    fun addClientRevokedListener(listener: (String) -> Unit): () -> Unit
    fun handleDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean, expectedScope: Scope?)
    fun cancelWatchersAndSlicePersistForDevice(deviceId: String)
    fun purgeDeviceLocalStateAfterTrustRemoval(deviceId: String)
    fun stopConversationWatch(clearState: Boolean)
    fun syncDeviceWatchers(forceRebuild: Boolean)
    fun restartWatchersForDevice(deviceId: String)
    fun pushDevicesToActiveWebViews()
    fun refreshLiveUpdatesForDeviceChange()
    fun replayCurrentRouteToMain()
    fun reconnectActiveConversation(force: Boolean)
    fun removeLanPeer(deviceId: String)
    fun applyDeviceUpsert(device: ListDevicesResponseDeviceRecord)
    fun applyDeviceRemoved(deviceId: String)
    fun closeDeviceSettingsSheet()

    suspend fun startSasSession(deviceId: String, clientLabel: String): SasPairingSession
    suspend fun pollSasSession(deviceId: String, pairingId: String): SasPairingPollResult
    suspend fun awaitSasHostApproval(
        deviceId: String,
        pairingId: String,
        initialStatus: String,
        pollIntervalMs: Long,
        maxAttempts: Int,
        onStatus: (String) -> Unit,
    )

    suspend fun confirmAndVerifySas(
        deviceId: String,
        devicePub: String,
        deviceNameHint: String?,
        verifyConnection: suspend () -> Unit,
    )

    fun cancelSasSession(pairingId: String)
    suspend fun verifyPairedConnection(deviceId: String)
    suspend fun invalidateTunnel(deviceId: String)
    suspend fun removeTrustRecord(deviceId: String)
    suspend fun revokeRemotePairedClientBestEffort(deviceId: String)
    suspend fun refreshDeviceProjects(deviceId: String)
    suspend fun refreshAllSessions()
    suspend fun openEncryptedTunnel(deviceId: String, forceRefresh: Boolean)

    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse
    suspend fun createDeviceShareInvite(deviceId: String, req: CreateShareInviteRequest): CreateShareInviteResponse
    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse
    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean
    suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse
    suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse
    suspend fun leaveSharedDevice(deviceId: String)
    suspend fun deleteControlDevice(deviceId: String): Boolean
}
