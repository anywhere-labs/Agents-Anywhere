package dev.agentsanywhere.v3.security

import dev.agentsanywhere.v3.i18n.l10n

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
import dev.agentsanywhere.v3.core.scope.Disposable
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.sync.DeviceSync
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns Commit-Reveal 8-digit SAS pairing (`sasPairingScope` child of `accountScope`),
 * tunnel revocation handling, E2EE local trust cleanup & unpair flows, device sharing REST
 * actions, and Scenario 2 `encrypted -> normal` downgrade confirmation/retry.
 *
 * Thread & lifecycle invariants:
 * - Every SAS pairing attempt runs inside a dedicated `sasPairingScope = accountScope.fork("sas:$deviceId")`:
 *   restarting, dismissing, confirming, or switching accounts synchronously disposes the prior
 *   scope so stale poll/verification responses can never overwrite the active pairing sheet.
 * - Tunnel invalidation and TrustStore removal always run on [ioDispatcher] (never on Main).
 * - Cross-account `catch` / `finally` blocks check `!scope.isDisposed` before mutating shared UI flags.
 */
internal class DeviceTrustAndShareController(
    private val host: DeviceTrustHost,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val sasPollIntervalMs: Long = 1_000L,
    private val verifyGraceDelayMs: Long = 400L,
) {
    @Volatile
    var sasPairingScope: Scope? = null
        private set

    private val revokingDeviceIds = ConcurrentHashMap.newKeySet<String>()
    private var tunnelRevokedEffectDispose: Disposable? = null

    /**
     * Synchronously resets per-account transient state when `AccountLifecycleEngine` tears
     * down the previous `accountScope`.
     */
    fun onAccountScopeReset() {
        dismissSasPairing()
        tunnelRevokedEffectDispose = null
        revokingDeviceIds.clear()
        host.unpairingDevice = false
        host.confirmingNormalFallback = false
    }

    // ── Commit-Reveal 8-Digit SAS Pairing ──

    fun startSasPairing(deviceId: String, deviceName: String) {
        val previous = sasPairingScope
        sasPairingScope = null
        previous?.disposeAsync()

        val parentAccount = host.accountScope()
        if (parentAccount.isDisposed) return
        val pairingScope = try {
            parentAccount.fork("sas:$deviceId")
        } catch (_: ScopeDisposedException) {
            return
        }
        sasPairingScope = pairingScope
        pairingScope.effect {
            if (sasPairingScope === pairingScope) {
                sasPairingScope = null
            }
        }
        host.sasPairingSheet = SasPairingUiState.WaitingAllow(deviceId, deviceName, pairingId = "")

        launchOn(pairingScope) {
            try {
                val started = host.startSasSession(deviceId, host.deviceLabel)
                if (pairingScope.isDisposed) return@launchOn
                host.sasPairingSheet = SasPairingUiState.WaitingAllow(deviceId, deviceName, started.pairingId)
                while (isActive && !pairingScope.isDisposed) {
                    delay(sasPollIntervalMs)
                    if (pairingScope.isDisposed) return@launchOn
                    val poll = host.pollSasSession(deviceId, started.pairingId)
                    if (pairingScope.isDisposed) return@launchOn
                    val challenge = poll.challenge
                    if (challenge != null) {
                        host.sasPairingSheet = SasPairingUiState.ConfirmCode(
                            deviceId = deviceId,
                            deviceName = deviceName,
                            challenge = challenge,
                            remoteStatus = poll.status,
                        )
                    } else {
                        val current = host.sasPairingSheet
                        if (current is SasPairingUiState.ConfirmCode && current.deviceId == deviceId) {
                            host.sasPairingSheet = current.copy(remoteStatus = poll.status)
                        }
                    }
                    if (poll.status == "approved" && host.sasPairingSheet is SasPairingUiState.ConfirmCode) {
                        // Host has already confirmed; stop polling and wait for local human confirmation.
                        return@launchOn
                    }
                    if (poll.status in setOf("rejected", "expired", "invalidated")) {
                        host.sasPairingSheet = SasPairingUiState.Failed(
                            deviceId = deviceId,
                            deviceName = deviceName,
                            message = when (poll.status) {
                                "rejected" -> l10n("对方拒绝了本次配对请求")
                                "expired" -> l10n("配对已超时，请重新发起")
                                else -> l10n("配对校验失败，请重新发起")
                            },
                        )
                        return@launchOn
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (!pairingScope.isDisposed) {
                    host.sasPairingSheet = SasPairingUiState.Failed(
                        deviceId = deviceId,
                        deviceName = deviceName,
                        message = err.message ?: l10n("发起配对失败"),
                    )
                }
            }
        }
    }

    fun confirmSasCodeMatch() {
        val current = host.sasPairingSheet as? SasPairingUiState.ConfirmCode ?: return
        if (current.confirming) return

        val parentAccount = host.accountScope()
        if (parentAccount.isDisposed) return

        val previous = sasPairingScope
        sasPairingScope = null
        previous?.disposeAsync()

        val confirmScope = try {
            parentAccount.fork("sas:confirm:${current.deviceId}")
        } catch (_: ScopeDisposedException) {
            return
        }
        sasPairingScope = confirmScope
        confirmScope.effect {
            if (sasPairingScope === confirmScope) {
                sasPairingScope = null
            }
        }
        host.sasPairingSheet = current.copy(confirming = true)

        launchOn(confirmScope) {
            try {
                // Wait for the host device to reach `"approved"` BEFORE attempting Noise_IK verification
                // (mirrors Web `pair-device-dialog.tsx` & iOS `SASPairingView.swift`), so clicking Confirm
                // on Android before clicking Confirm on the computer never fails prematurely.
                host.awaitSasHostApproval(
                    deviceId = current.deviceId,
                    pairingId = current.challenge.pairingId,
                    initialStatus = current.remoteStatus,
                    pollIntervalMs = sasPollIntervalMs,
                    maxAttempts = 120,
                    onStatus = { status ->
                        if (confirmScope.isDisposed) return@awaitSasHostApproval
                        val active = host.sasPairingSheet
                        if (active is SasPairingUiState.ConfirmCode && active.deviceId == current.deviceId) {
                            host.sasPairingSheet = active.copy(remoteStatus = status)
                        }
                    },
                )
                if (confirmScope.isDisposed) return@launchOn
                host.confirmAndVerifySas(
                    deviceId = current.deviceId,
                    devicePub = current.challenge.devicePub,
                    deviceNameHint = host.resolveDeviceName(current.deviceId),
                ) {
                    try {
                        host.verifyPairedConnection(current.deviceId)
                    } catch (firstErr: PairingException) {
                        if (firstErr.code != PairingErrorCode.E2E_HANDSHAKE_FAILED) throw firstErr
                        // Brief propagation grace retry right after host writes paired_clients.
                        delay(verifyGraceDelayMs)
                        if (confirmScope.isDisposed) throw CancellationException("SAS pairing scope disposed")
                        host.verifyPairedConnection(current.deviceId)
                    }
                }
                if (confirmScope.isDisposed) return@launchOn
                host.markEncryptedDeviceActivated(current.deviceId)
                host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice - current.deviceId
                host.trustStoreRevision += 1
                host.sasPairingSheet = SasPairingUiState.Paired(current.deviceId, host.resolveDeviceName(current.deviceId))
                host.syncDeviceWatchers(forceRebuild = true)
                host.refreshDeviceProjects(current.deviceId)
                if (confirmScope.isDisposed) return@launchOn
                host.pushDevicesToActiveWebViews()
                if ((host.destination as? PrimaryDestination.Device)?.deviceId == current.deviceId) {
                    host.replayCurrentRouteToMain()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (!confirmScope.isDisposed) {
                    host.sasPairingSheet = SasPairingUiState.Failed(
                        deviceId = current.deviceId,
                        deviceName = current.deviceName,
                        message = err.message ?: l10n("加密握手验证失败"),
                    )
                }
            }
        }
    }

    fun dismissSasPairing() {
        val previous = sasPairingScope
        sasPairingScope = null
        previous?.disposeAsync()
        when (val current = host.sasPairingSheet) {
            is SasPairingUiState.WaitingAllow -> if (current.pairingId.isNotEmpty()) host.cancelSasSession(current.pairingId)
            is SasPairingUiState.ConfirmCode -> if (current.challenge.pairingId.isNotEmpty()) host.cancelSasSession(current.challenge.pairingId)
            else -> Unit
        }
        host.sasPairingSheet = null
    }

    // ── Tunnel Revocation & E2EE Local Trust Cleanup ──

    fun wireTunnelPoolRevocation() {
        tunnelRevokedEffectDispose?.invoke()
        val targetScope = host.accountScope()
        if (targetScope.isDisposed) {
            tunnelRevokedEffectDispose = null
            return
        }
        val unsub = host.addClientRevokedListener { revokedDeviceId ->
            if (targetScope.isDisposed) return@addClientRevokedListener
            launchOn(targetScope) {
                onClientRevokedFromTunnel(revokedDeviceId, boundScope = targetScope)
            }
        }
        tunnelRevokedEffectDispose = targetScope.effect { unsub() }
    }

    /**
     * Scenario 1 Path 1 — Remote revocation (`client_revoked`, `client_not_paired`, or server
     * `e2e_handshake_failed` with unchanged `device_pub`).
     * Strictly guarded against `mode_hint == "normal"` (Scenario 2 downgrade protection) and
     * silently ignored if the originating `accountScope` has already been disposed.
     */
    suspend fun onClientRevokedFromTunnel(deviceId: String, boundScope: Scope = host.accountScope()) {
        if (boundScope.isDisposed) return
        if (!revokingDeviceIds.add(deviceId)) return
        try {
            if (boundScope.isDisposed) return
            if (host.isLanDirectDevice(deviceId)) {
                host.handleDirectLanFailed(
                    peerDeviceId = deviceId,
                    err = PairingException(PairingErrorCode.TUNNEL_REVOKED, l10n("这台电脑已移除本机的内网配对权限，请重新配对。")),
                    revoked = true,
                    expectedScope = boundScope,
                )
                return
            }
            if (host.isLanRelayedDevice(deviceId)) return
            if (!host.isDevicePaired(deviceId)) return
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev != null && dev.modeHint == "normal") return
            val deviceName = host.resolveDeviceName(deviceId)
            removeLocalDeviceTrust(deviceId, boundScope = boundScope)
            if (boundScope.isDisposed) return
            val notice = l10n("「{0}」已移除本端访问权限，请重新配对后再连接。", deviceName)
            host.showToast(notice, "warning")
            if (dev == null || dev.presence == "online") {
                val currentPairing = host.sasPairingSheet
                val alreadyShowingForDevice = when (currentPairing) {
                    is SasPairingUiState.Ready -> currentPairing.deviceId == deviceId
                    is SasPairingUiState.WaitingAllow -> currentPairing.deviceId == deviceId
                    is SasPairingUiState.ConfirmCode -> currentPairing.deviceId == deviceId
                    else -> false
                }
                if (!alreadyShowingForDevice) {
                    host.sasPairingSheet = SasPairingUiState.Ready(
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
     * closes the device tunnel (off Main thread via [ioDispatcher]) & background watchers,
     * clears E2EE pin, purges local session/device/project caches, resets UI error state,
     * and refreshes active WebViews.
     */
    suspend fun removeLocalDeviceTrust(deviceId: String, boundScope: Scope? = null) {
        if (boundScope != null && boundScope.isDisposed) return
        host.cancelWatchersAndSlicePersistForDevice(deviceId)
        withContext(ioDispatcher) {
            host.invalidateTunnel(deviceId)
            host.removeTrustRecord(deviceId)
        }
        if (boundScope != null && boundScope.isDisposed) return
        host.trustStoreRevision += 1
        host.purgeDeviceLocalStateAfterTrustRemoval(deviceId)
        val conv = host.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            host.stopConversationWatch(clearState = true)
            host.activeConversationErrorBanner = null
        }
        host.pushDevicesToActiveWebViews()
        host.refreshLiveUpdatesForDeviceChange()
        if ((host.destination as? PrimaryDestination.Device)?.deviceId == deviceId) {
            host.replayCurrentRouteToMain()
        }
    }

    /** Opens the native two-step confirmation dialog before unpairing [deviceId]. */
    fun requestUnpairDeviceConfirm(deviceId: String) {
        if (!host.isDevicePaired(deviceId)) return
        host.unpairConfirmDeviceId = deviceId
    }

    fun dismissUnpairDeviceConfirm() {
        if (!host.unpairingDevice) {
            host.unpairConfirmDeviceId = null
        }
    }

    /**
     * Confirms local unpair for [deviceId] after secondary user confirmation.
     * Optionally attempts best-effort remote `aa.v3.Device/revoke_paired_client` when [revokeRemote] is true.
     */
    fun confirmUnpairDevice(deviceId: String, revokeRemote: Boolean = false) {
        if (host.unpairingDevice) return
        val accountScope = host.accountScope()
        if (accountScope.isDisposed) return
        host.unpairingDevice = true
        launchOn(accountScope) {
            try {
                val deviceName = host.resolveDeviceName(deviceId)
                if (revokeRemote) {
                    host.revokeRemotePairedClientBestEffort(deviceId)
                    if (accountScope.isDisposed) return@launchOn
                }
                removeLocalDeviceTrust(deviceId, boundScope = accountScope)
                if (accountScope.isDisposed) return@launchOn
                host.unpairConfirmDeviceId = null
                host.showToast(l10n("已取消与「{0}」的配对", deviceName))
            } finally {
                if (!accountScope.isDisposed) {
                    host.unpairingDevice = false
                }
            }
        }
    }

    fun removeDeviceTrust(deviceId: String) {
        val accountScope = host.accountScope()
        launchOn(accountScope) {
            val deviceName = host.resolveDeviceName(deviceId)
            removeLocalDeviceTrust(deviceId, boundScope = accountScope)
            if (!accountScope.isDisposed) {
                host.showToast(l10n("已移除「{0}」的加密配对记录", deviceName))
            }
        }
    }

    // ── Device Sharing REST Actions (`server-v3` PR #1063) ──

    suspend fun listDeviceShares(deviceId: String): DeviceSharesListResponse =
        host.listDeviceShares(deviceId)

    suspend fun createDeviceShareInvite(
        deviceId: String,
        inviteeEmail: String? = null,
        expiresInHours: Int? = 168,
        maxUses: Int? = DeviceSync.REUSABLE_SHARE_INVITE_MAX_USES,
    ): CreateShareInviteResponse {
        host.recordFeatureUsed("device_share")
        return host.createDeviceShareInvite(
            deviceId = deviceId,
            req = CreateShareInviteRequest(
                inviteeEmail = inviteeEmail?.trim()?.takeIf { it.isNotEmpty() },
                expiresInHours = expiresInHours,
                maxUses = maxUses,
            ),
        )
    }

    suspend fun disableAllDeviceSharing(
        deviceId: String,
        shares: List<DeviceShareMemberView>,
        invites: List<DeviceShareInviteView>,
    ): DeviceSync.DisableAllDeviceSharingResult = DeviceSync.disableAllDeviceSharing(
        shares = shares,
        invites = invites,
        revokeShare = { shareId -> host.revokeDeviceShare(deviceId, shareId) },
        revokeInvite = { inviteId -> host.revokeDeviceShareInvite(deviceId, inviteId) },
    )

    suspend fun revokeDeviceShareInvite(deviceId: String, inviteId: String): Boolean =
        host.revokeDeviceShareInvite(deviceId, inviteId)

    suspend fun revokeDeviceShare(deviceId: String, shareId: String): RevokeShareResponse =
        host.revokeDeviceShare(deviceId, shareId)

    suspend fun previewShareInvite(token: String): ShareInvitePreviewResponse =
        host.previewShareInvite(token)

    suspend fun acceptShareInvite(token: String): AcceptShareInviteResponse {
        val resp = host.acceptShareInvite(token)
        host.applyDeviceUpsert(resp.device)
        return resp
    }

    suspend fun leaveSharedDevice(deviceId: String) {
        val boundScope = host.accountScope()
        val name = host.resolveDeviceName(deviceId)
        host.leaveSharedDevice(deviceId)
        if (boundScope.isDisposed) return
        removeLocalDeviceTrust(deviceId, boundScope = boundScope)
        if (boundScope.isDisposed) return
        host.applyDeviceRemoved(deviceId)
        host.deviceSettingsRequest = null
        host.showToast(l10n("已退出「{0}」的共享。", name), "success")
    }

    suspend fun deleteDevice(deviceId: String) {
        if (host.isLanDirectDevice(deviceId)) {
            host.removeLanPeer(deviceId)
            return
        }
        val name = host.resolveDeviceName(deviceId)
        val ok = host.deleteControlDevice(deviceId)
        if (!ok) {
            throw IllegalStateException(l10n("登出设备失败，请稍后重试"))
        }
        host.applyDeviceRemoved(deviceId)
        host.closeDeviceSettingsSheet()
        host.showToast(l10n("已在「{0}」上登出。", name), "success")
    }

    // ── Scenario 2: Normal-Mode Downgrade Confirmation & Encrypted Retry ──

    /** Scenario 2: Re-opens the explicit downgrade confirmation dialog even if previously dismissed this session. */
    fun requestNormalFallbackConfirm(deviceId: String) {
        if (host.normalModeDowngradeDevices.any { it.id == deviceId }) {
            host.manualNormalFallbackDeviceId = deviceId
        }
    }

    fun dismissNormalFallbackConfirm(deviceId: String) {
        if (host.confirmingNormalFallback) return
        if (host.manualNormalFallbackDeviceId == deviceId) {
            host.manualNormalFallbackDeviceId = null
        }
        host.dismissedNormalFallbackIds = host.dismissedNormalFallbackIds + deviceId
    }

    /**
     * Scenario 2 (`confirmNormalModeFallback`): ONLY called after explicit destructive user confirmation.
     * Clears the old E2EE pin & encrypted caches, then reconnects in Standard Protection and refreshes
     * sessions, projects, watchers, and active conversation/device view.
     */
    fun confirmNormalModeFallback(deviceId: String) {
        if (host.confirmingNormalFallback) return
        val accountScope = host.accountScope()
        if (accountScope.isDisposed) return
        host.confirmingNormalFallback = true
        launchOn(accountScope) {
            try {
                val deviceName = host.resolveDeviceName(deviceId)
                removeLocalDeviceTrust(deviceId, boundScope = accountScope)
                if (accountScope.isDisposed) return@launchOn
                host.dismissedNormalFallbackIds = host.dismissedNormalFallbackIds - deviceId
                if (host.manualNormalFallbackDeviceId == deviceId) {
                    host.manualNormalFallbackDeviceId = null
                }
                host.syncDeviceWatchers(forceRebuild = true)
                host.refreshAllSessions()
                host.refreshDeviceProjects(deviceId)
                if (accountScope.isDisposed) return@launchOn
                val conv = host.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == deviceId) {
                    host.activeConversationErrorBanner = null
                    host.reconnectActiveConversation(force = true)
                } else if ((host.destination as? PrimaryDestination.Device)?.deviceId == deviceId) {
                    host.replayCurrentRouteToMain()
                }
                host.showToast(l10n("已更新「{0}」的信任状态，并以标准保护重新连接。", deviceName), "success")
            } finally {
                if (!accountScope.isDisposed) {
                    host.confirmingNormalFallback = false
                }
            }
        }
    }

    /** Retries establishing an E2EE tunnel for a paired encrypted device after a transient handshake/network error. */
    fun retryEncryptedDevice(deviceId: String) {
        val dev = host.devices.firstOrNull { it.id == deviceId } ?: return
        if (dev.presence != "online" || !host.isDevicePaired(deviceId)) return
        if (host.isDeviceNormalDowngraded(dev)) {
            requestNormalFallbackConfirm(deviceId)
            return
        }
        val accountScope = host.accountScope()
        launchOn(accountScope) {
            host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice - deviceId
            host.deviceInfoById[deviceId]?.let { existing ->
                host.deviceInfoById = host.deviceInfoById + (deviceId to existing.clearError())
            }
            try {
                host.openEncryptedTunnel(deviceId, forceRefresh = true)
                if (accountScope.isDisposed) return@launchOn
                host.markEncryptedDeviceActivated(deviceId)
                host.refreshDeviceProjects(deviceId)
                if (accountScope.isDisposed) return@launchOn
                host.restartWatchersForDevice(deviceId)
            } catch (e: CancellationException) {
                throw e
            } catch (err: PairingException) {
                if (!accountScope.isDisposed && err.code != PairingErrorCode.TUNNEL_REVOKED) {
                    host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice + (deviceId to err.message)
                }
            } catch (err: Throwable) {
                if (!accountScope.isDisposed) {
                    host.encryptedConnectionErrorByDevice = host.encryptedConnectionErrorByDevice +
                        (deviceId to (err.message ?: l10n("重连加密设备失败")))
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
