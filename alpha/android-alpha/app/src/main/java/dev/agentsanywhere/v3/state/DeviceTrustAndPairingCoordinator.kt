package dev.agentsanywhere.v3.state

import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns Commit-Reveal 8-digit SAS pairing, local E2EE trust pin management,
 * remote client revocation handling, unpair confirmation flow, and
 * `encrypted -> normal` anti-downgrade fallback confirmation.
 */
@Stable
class DeviceTrustAndPairingCoordinator(
    private val identityStore: ClientIdentityStore,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val trustStore: TrustStore
        val sasCoordinator: SasPairingCoordinator
        val tunnelPool: DeviceTunnelPool
        val devices: List<ListDevicesResponseDeviceRecord>
        val deviceLabel: String
        val destination: PrimaryDestination
        val lanRuntimeById: Map<String, LanPeerRuntimeState>
        fun isLanDirectDevice(deviceId: String): Boolean
        fun isLanRelayedDevice(deviceId: String): Boolean
        fun isLanDevice(deviceId: String): Boolean
        fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean
        fun resolveDeviceName(deviceId: String): String
        fun onHandleDirectLanRevoked(deviceId: String, err: PairingException)
        fun onMarkEncryptedDeviceActivated(deviceId: String)
        fun onRemoveEncryptedDeviceActivated(deviceId: String)
        fun onClearEncryptedError(deviceId: String)
        fun onSetEncryptedError(deviceId: String, message: String)
        fun onClearDeviceInfoError(deviceId: String)
        fun onCleanupLocalTrustDeviceState(deviceId: String)
        fun onSyncDeviceWatchers(forceRebuild: Boolean)
        fun onRestartWatchersForDevice(deviceId: String)
        suspend fun onRefreshAllSessions()
        suspend fun onRefreshDeviceProjects(deviceId: String)
        fun onPushDevicesToActiveWebViews()
        fun onRefreshLiveUpdatesForDeviceChange()
        fun onReplayCurrentRouteToMain()
        fun onReconnectActiveConversation(force: Boolean)
        fun onClearActiveConversationErrorBanner()
        fun showToast(message: String, tone: String = "default")
    }

    var trustStoreRevision by mutableIntStateOf(0)
        private set
    var sasPairingSheet by mutableStateOf<SasPairingUiState?>(null)
    var dismissedNormalFallbackIds by mutableStateOf<Set<String>>(emptySet())
        private set
    var manualNormalFallbackDeviceId by mutableStateOf<String?>(null)
        private set
    var confirmingNormalFallback by mutableStateOf(false)
        private set
    var unpairConfirmDeviceId by mutableStateOf<String?>(null)
        private set
    var unpairingDevice by mutableStateOf(false)
        private set

    private var sasPollJob: Job? = null
    private val revokingDeviceIds = ConcurrentHashMap.newKeySet<String>()

    /** Remote devices currently reporting `"normal"` mode while a local E2EE pin is still stored. */
    val normalModeDowngradeDevices: List<ListDevicesResponseDeviceRecord> by derivedStateOf {
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        DeviceSync.normalModeDowngradeDevices(host.devices, host.trustStore.localE2eeDeviceIds())
    }

    /** Active device awaiting user confirmation for `encrypted -> normal` downgrade protection. */
    val activeNormalFallbackDevice: ListDevicesResponseDeviceRecord? by derivedStateOf {
        val list = normalModeDowngradeDevices
        val manual = manualNormalFallbackDeviceId
        if (manual != null) {
            list.firstOrNull { it.id == manual }
        } else {
            list.firstOrNull { it.id !in dismissedNormalFallbackIds }
        }
    }

    fun isDevicePaired(deviceId: String): Boolean {
        if (host.isLanDirectDevice(deviceId)) {
            return host.lanRuntimeById[deviceId]?.status != LanPeerConnectionStatus.REVOKED
        }
        if (host.isLanRelayedDevice(deviceId)) {
            return true
        }
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        return host.trustStore.record(deviceId) != null
    }

    /** True when the remote device is treated as cloud E2EE-protected in UI (LAN devices have their own Wi-Fi identity). */
    fun isRemoteEncryptedDevice(device: ListDevicesResponseDeviceRecord): Boolean =
        !host.isLanDevice(device.id) && DeviceSync.isRemoteEncryptedDevice(device, hasTrust = isDevicePaired(device.id))

    /** True when the device stays isolated under "Work Devices" (shared OR cloud remote E2EE) and drills into Pane 2. */
    fun isIsolatedSidebarDevice(device: ListDevicesResponseDeviceRecord): Boolean =
        !host.isLanDevice(device.id) && DeviceSync.isIsolatedSidebarDevice(device, hasTrust = isDevicePaired(device.id))

    /** True when a locally pinned E2EE device now reports `mode_hint == "normal"` (Scenario 2 anti-downgrade block). */
    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        if (host.isLanDevice(device.id)) return false
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        val rec = host.trustStore.record(device.id) ?: return false
        return rec.requireE2ee && device.modeHint == "normal"
    }

    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        if (host.isLanDevice(device.id)) return false
        @Suppress("UNUSED_VARIABLE")
        val rev = trustStoreRevision
        val rec = host.trustStore.record(device.id) ?: return false
        if (rec.requireE2ee && device.modeHint != "encrypted") return true
        val hint = device.e2ePublicKeyHint
        return !hint.isNullOrBlank() && hint != rec.devicePub
    }

    fun bumpTrustStoreRevision() {
        trustStoreRevision += 1
    }

    fun clearDismissedNormalFallback(deviceId: String) {
        dismissedNormalFallbackIds = dismissedNormalFallbackIds - deviceId
    }

    fun cancelSasPoll() {
        sasPollJob?.cancel()
    }

    fun resetForAccountChange() {
        sasPollJob?.cancel()
        dismissedNormalFallbackIds = emptySet()
        manualNormalFallbackDeviceId = null
        unpairConfirmDeviceId = null
        revokingDeviceIds.clear()
        trustStoreRevision += 1
    }

    fun updateTrustNameHintAsync(deviceId: String, name: String?) {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val targetTrust = host.trustStore
        val existing = targetTrust.record(deviceId) ?: return
        if (existing.deviceNameHint == trimmed) return
        scope.launch {
            val updated = withContext(Dispatchers.IO) { targetTrust.updateNameHint(deviceId, trimmed) }
            if (updated && host.trustStore === targetTrust) {
                trustStoreRevision += 1
            }
        }
    }

    fun removeTrustRecordAsyncIfPresent(deviceId: String) {
        val targetTrust = host.trustStore
        if (targetTrust.record(deviceId) == null) return
        scope.launch {
            withContext(Dispatchers.IO) { targetTrust.remove(deviceId) }
            if (host.trustStore === targetTrust) trustStoreRevision += 1
        }
    }

    // ── Commit-Reveal 8-Digit SAS Pairing ──

    fun startSasPairing(deviceId: String, deviceName: String) {
        sasPollJob?.cancel()
        sasPairingSheet = SasPairingUiState.WaitingAllow(deviceId, deviceName, pairingId = "")
        sasPollJob = scope.launch {
            try {
                val started = host.sasCoordinator.start(deviceId, host.deviceLabel)
                sasPairingSheet = SasPairingUiState.WaitingAllow(deviceId, deviceName, started.pairingId)
                while (isActive) {
                    delay(1_000L)
                    val poll = host.sasCoordinator.poll(deviceId, started.pairingId)
                    val challenge = poll.challenge
                    if (challenge != null) {
                        sasPairingSheet = SasPairingUiState.ConfirmCode(
                            deviceId = deviceId,
                            deviceName = deviceName,
                            challenge = challenge,
                            remoteStatus = poll.status,
                        )
                    } else {
                        val current = sasPairingSheet
                        if (current is SasPairingUiState.ConfirmCode) {
                            sasPairingSheet = current.copy(remoteStatus = poll.status)
                        }
                    }
                    if (poll.status == "approved" && sasPairingSheet is SasPairingUiState.ConfirmCode) {
                        // Host has already confirmed; stop polling and wait for local human confirmation.
                        return@launch
                    }
                    if (poll.status in setOf("rejected", "expired", "invalidated")) {
                        sasPairingSheet = SasPairingUiState.Failed(
                            deviceId = deviceId,
                            deviceName = deviceName,
                            message = when (poll.status) {
                                "rejected" -> "对方拒绝了本次配对请求"
                                "expired" -> "配对已超时，请重新发起"
                                else -> "配对校验失败，请重新发起"
                            },
                        )
                        return@launch
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                sasPairingSheet = SasPairingUiState.Failed(
                    deviceId = deviceId,
                    deviceName = deviceName,
                    message = err.message ?: "发起配对失败",
                )
            }
        }
    }

    fun confirmSasCodeMatch() {
        val current = sasPairingSheet as? SasPairingUiState.ConfirmCode ?: return
        if (current.confirming) return
        sasPairingSheet = current.copy(confirming = true)
        sasPollJob?.cancel()
        sasPollJob = scope.launch {
            try {
                // Wait for the host device to reach `"approved"` BEFORE attempting Noise_IK verification
                // (mirrors Web `pair-device-dialog.tsx` & iOS `SASPairingView.swift`), so clicking Confirm
                // on Android before clicking Confirm on the computer never fails prematurely.
                host.sasCoordinator.awaitHostApproval(
                    deviceId = current.deviceId,
                    pairingId = current.challenge.pairingId,
                    initialStatus = current.remoteStatus,
                    pollIntervalMs = 1_000L,
                    maxAttempts = 120,
                    onStatus = { status ->
                        val active = sasPairingSheet
                        if (active is SasPairingUiState.ConfirmCode && active.deviceId == current.deviceId) {
                            sasPairingSheet = active.copy(remoteStatus = status)
                        }
                    },
                )
                host.sasCoordinator.confirmAndVerify(
                    deviceId = current.deviceId,
                    devicePub = current.challenge.devicePub,
                    deviceNameHint = host.resolveDeviceName(current.deviceId),
                ) {
                    try {
                        host.tunnelPool.verifyPairedConnection(current.deviceId)
                    } catch (firstErr: PairingException) {
                        if (firstErr.code != PairingErrorCode.E2E_HANDSHAKE_FAILED) throw firstErr
                        // Brief propagation grace retry right after host writes paired_clients.
                        delay(400L)
                        host.tunnelPool.verifyPairedConnection(current.deviceId)
                    }
                }
                host.onMarkEncryptedDeviceActivated(current.deviceId)
                host.onClearEncryptedError(current.deviceId)
                trustStoreRevision += 1
                sasPairingSheet = SasPairingUiState.Paired(current.deviceId, host.resolveDeviceName(current.deviceId))
                host.onSyncDeviceWatchers(true)
                host.onRefreshDeviceProjects(current.deviceId)
                host.onPushDevicesToActiveWebViews()
                if ((host.destination as? PrimaryDestination.Device)?.deviceId == current.deviceId) {
                    host.onReplayCurrentRouteToMain()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                sasPairingSheet = SasPairingUiState.Failed(
                    deviceId = current.deviceId,
                    deviceName = current.deviceName,
                    message = err.message ?: "加密握手验证失败",
                )
            }
        }
    }

    fun dismissSasPairing() {
        sasPollJob?.cancel()
        when (val current = sasPairingSheet) {
            is SasPairingUiState.WaitingAllow -> if (current.pairingId.isNotEmpty()) host.sasCoordinator.cancel(current.pairingId)
            is SasPairingUiState.ConfirmCode -> if (current.challenge.pairingId.isNotEmpty()) host.sasCoordinator.cancel(current.challenge.pairingId)
            else -> Unit
        }
        sasPairingSheet = null
    }

    /**
     * Scenario 1 Path 1 — Remote revocation (`client_revoked`, `client_not_paired`, or server
     * `e2e_handshake_failed` with unchanged `device_pub`).
     * Strictly guarded against `mode_hint == "normal"` (Scenario 2 downgrade protection).
     */
    suspend fun onClientRevokedFromTunnel(deviceId: String) {
        if (!revokingDeviceIds.add(deviceId)) return
        try {
            if (host.isLanDirectDevice(deviceId)) {
                host.onHandleDirectLanRevoked(
                    deviceId,
                    PairingException(PairingErrorCode.TUNNEL_REVOKED, "这台电脑已移除本机的内网配对权限，请重新配对。"),
                )
                return
            }
            if (host.isLanRelayedDevice(deviceId)) return
            if (!isDevicePaired(deviceId)) return
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev != null && dev.modeHint == "normal") return
            val deviceName = host.resolveDeviceName(deviceId)
            removeLocalDeviceTrust(deviceId)
            val notice = "「$deviceName」已移除本端访问权限，请重新配对后再连接。"
            host.showToast(notice, "warning")
            if (dev == null || dev.presence == "online") {
                val currentPairing = sasPairingSheet
                val alreadyShowingForDevice = when (currentPairing) {
                    is SasPairingUiState.Ready -> currentPairing.deviceId == deviceId
                    is SasPairingUiState.WaitingAllow -> currentPairing.deviceId == deviceId
                    is SasPairingUiState.ConfirmCode -> currentPairing.deviceId == deviceId
                    else -> false
                }
                if (!alreadyShowingForDevice) {
                    sasPairingSheet = SasPairingUiState.Ready(
                        deviceId = deviceId,
                        deviceName = deviceName,
                        notice = notice,
                    )
                }
            }
        } finally {
            revokingDeviceIds.remove(deviceId)
        }
    }

    /**
     * Unified local trust cleanup mirroring Web v3 `removeLocalDeviceTrust(deviceId)`:
     * closes the device tunnel & background watchers, clears E2EE pin, purges local session/device/project
     * caches, resets UI error state, and refreshes active WebViews.
     */
    suspend fun removeLocalDeviceTrust(deviceId: String) {
        host.tunnelPool.invalidate(deviceId)
        val targetTrust = host.trustStore
        withContext(Dispatchers.IO) { targetTrust.remove(deviceId) }
        trustStoreRevision += 1
        host.onRemoveEncryptedDeviceActivated(deviceId)
        host.onClearEncryptedError(deviceId)
        host.onCleanupLocalTrustDeviceState(deviceId)
        host.onPushDevicesToActiveWebViews()
        host.onRefreshLiveUpdatesForDeviceChange()
        if ((host.destination as? PrimaryDestination.Device)?.deviceId == deviceId) {
            host.onReplayCurrentRouteToMain()
        }
    }

    /** Opens the native two-step confirmation dialog before unpairing [deviceId]. */
    fun requestUnpairDeviceConfirm(deviceId: String) {
        if (!isDevicePaired(deviceId)) return
        unpairConfirmDeviceId = deviceId
    }

    fun dismissUnpairDeviceConfirm() {
        if (!unpairingDevice) {
            unpairConfirmDeviceId = null
        }
    }

    /**
     * Confirms local unpair for [deviceId] after secondary user confirmation.
     * Optionally attempts best-effort remote `aa.v3.Device/revoke_paired_client` when [revokeRemote] is true.
     */
    fun confirmUnpairDevice(deviceId: String, revokeRemote: Boolean = false) {
        if (unpairingDevice) return
        unpairingDevice = true
        scope.launch {
            try {
                val deviceName = host.resolveDeviceName(deviceId)
                if (revokeRemote) {
                    val dev = host.devices.firstOrNull { it.id == deviceId }
                    if (dev != null && host.isDeviceAccessible(dev)) {
                        runCatching {
                            val myPub = identityStore.publicKey()
                            host.tunnelPool.withDeviceClient(deviceId) { it.revokePairedClient(clientPubKey = myPub) }
                        }
                    }
                }
                removeLocalDeviceTrust(deviceId)
                unpairConfirmDeviceId = null
                host.showToast("已取消与「$deviceName」的配对")
            } finally {
                unpairingDevice = false
            }
        }
    }

    fun removeDeviceTrust(deviceId: String) {
        scope.launch {
            val deviceName = host.resolveDeviceName(deviceId)
            removeLocalDeviceTrust(deviceId)
            host.showToast("已移除「$deviceName」的加密配对记录")
        }
    }

    /** Scenario 2: Re-opens the explicit downgrade confirmation dialog even if previously dismissed this session. */
    fun requestNormalFallbackConfirm(deviceId: String) {
        if (normalModeDowngradeDevices.any { it.id == deviceId }) {
            manualNormalFallbackDeviceId = deviceId
        }
    }

    fun dismissNormalFallbackConfirm(deviceId: String) {
        if (confirmingNormalFallback) return
        if (manualNormalFallbackDeviceId == deviceId) {
            manualNormalFallbackDeviceId = null
        }
        dismissedNormalFallbackIds = dismissedNormalFallbackIds + deviceId
    }

    /**
     * Scenario 2 (`confirmNormalModeFallback`): ONLY called after explicit destructive user confirmation.
     * Clears the old E2EE pin & encrypted caches, then reconnects in Standard Protection and refreshes
     * sessions, projects, watchers, and active conversation/device view.
     */
    fun confirmNormalModeFallback(deviceId: String) {
        if (confirmingNormalFallback) return
        confirmingNormalFallback = true
        scope.launch {
            try {
                val deviceName = host.resolveDeviceName(deviceId)
                removeLocalDeviceTrust(deviceId)
                dismissedNormalFallbackIds = dismissedNormalFallbackIds - deviceId
                if (manualNormalFallbackDeviceId == deviceId) {
                    manualNormalFallbackDeviceId = null
                }
                host.onSyncDeviceWatchers(true)
                host.onRefreshAllSessions()
                host.onRefreshDeviceProjects(deviceId)
                val conv = host.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == deviceId) {
                    host.onClearActiveConversationErrorBanner()
                    host.onReconnectActiveConversation(true)
                } else if ((host.destination as? PrimaryDestination.Device)?.deviceId == deviceId) {
                    host.onReplayCurrentRouteToMain()
                }
                host.showToast("已更新「$deviceName」的信任状态，并以标准保护重新连接。", "success")
            } finally {
                confirmingNormalFallback = false
            }
        }
    }

    /** Retries establishing an E2EE tunnel for a paired encrypted device after a transient handshake/network error. */
    fun retryEncryptedDevice(deviceId: String) {
        val dev = host.devices.firstOrNull { it.id == deviceId } ?: return
        if (dev.presence != "online" || !isDevicePaired(deviceId)) return
        if (isDeviceNormalDowngraded(dev)) {
            requestNormalFallbackConfirm(deviceId)
            return
        }
        scope.launch {
            host.onClearEncryptedError(deviceId)
            host.onClearDeviceInfoError(deviceId)
            try {
                host.tunnelPool.tunnel(deviceId, forceRefresh = true)
                host.onMarkEncryptedDeviceActivated(deviceId)
                host.onRefreshDeviceProjects(deviceId)
                host.onRestartWatchersForDevice(deviceId)
            } catch (e: CancellationException) {
                throw e
            } catch (err: PairingException) {
                if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                    host.onSetEncryptedError(deviceId, err.message)
                }
            } catch (err: Throwable) {
                host.onSetEncryptedError(deviceId, err.message ?: "重连加密设备失败")
            }
        }
    }

    internal fun resetDowngradeDialogsForDebug() {
        dismissedNormalFallbackIds = emptySet()
        manualNormalFallbackDeviceId = null
        trustStoreRevision += 1
    }

    internal fun setDebugUnpairConfirm(deviceId: String?) {
        unpairConfirmDeviceId = deviceId
        trustStoreRevision += 1
    }
}
