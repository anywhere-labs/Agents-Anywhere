package dev.agentsanywhere.v3.topology

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.config.ClientConfigKeys
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.mesh.ScopedMeshCallRpc
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.security.DeviceTrustConnectionKind
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.DeviceTrustDomain
import dev.agentsanywhere.v3.core.services.DomainKeys
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.DeviceUpsertTransition
import dev.agentsanywhere.v3.core.sync.refreshAllDeviceProjects
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.withContext

/**
 * Owns cloud device topology transitions (`WatchDevicesEvent` snapshot/upsert/remove, E2EE
 * upgrade/downgrade transition guards, removed-device cleanup) and unified device metadata queries
 * (pairing/accessibility/downgrade checks, display name fallback, collaborator local colors).
 *
 * Ensures tunnel invalidations and trust-record removals execute on [ioDispatcher] (never Main)
 * and device reconnect follow-ups bind to the active `accountScope`.
 */
internal class DeviceTopologyCoordinator(
    private val state: AppState,
    private val ioDispatcher: CoroutineDispatcher,
) {
    private val deviceTrust: DeviceTrustDomain
        get() = state.appScope.get(DomainKeys.deviceTrust) ?: state.deviceTrustService

    private fun connectionKindFor(deviceId: String): DeviceTrustConnectionKind = when {
        state.isLanDirectDevice(deviceId) -> DeviceTrustConnectionKind.LanDirect
        state.isLanRelayedDevice(deviceId) -> DeviceTrustConnectionKind.LanRelayed
        else -> DeviceTrustConnectionKind.Cloud
    }

    private fun isLanDirectRevoked(deviceId: String): Boolean =
        state.lanRuntimeById[deviceId]?.status == LanPeerConnectionStatus.REVOKED

    private fun isLanRelayHostAccessible(deviceId: String): Boolean {
        val entry = state.lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId } ?: return true
        return entry.relayHostOnline
    }

    fun isDevicePaired(deviceId: String): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = state.trustStoreRevision
        return deviceTrust.isPaired(
            deviceId = deviceId,
            connectionKind = connectionKindFor(deviceId),
            lanDirectRevoked = isLanDirectRevoked(deviceId),
        )
    }

    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean =
        DeviceSync.isSharedDevice(device)

    fun isSharedDevice(deviceId: String): Boolean =
        DeviceSync.isSharedDevice(state.devices.firstOrNull { it.id == deviceId })

    fun isRemoteEncryptedDevice(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = state.trustStoreRevision
        return deviceTrust.evaluate(
            device = device,
            connectionKind = connectionKindFor(device.id),
        ).isolatedSidebar
    }

    fun isIsolatedSidebarDevice(device: ListDevicesResponseDeviceRecord): Boolean {
        if (state.isLanDevice(device.id)) return false
        return isSharedDevice(device) || isRemoteEncryptedDevice(device)
    }

    fun resolveDeviceColor(deviceId: String): String? {
        val dev = state.devices.firstOrNull { it.id == deviceId }
        return DeviceSync.resolveEffectiveDeviceColor(
            deviceId = deviceId,
            serverColor = dev?.color,
            isShared = DeviceSync.isSharedDevice(dev),
            localOverrides = state.sharedDeviceColors,
        )
    }

    fun setLocalSharedDeviceColor(deviceId: String, color: String?) {
        val normalized = DeviceSync.normalizeDeviceColor(color)
        val next = if (normalized == null) {
            state.sharedDeviceColors - deviceId
        } else {
            state.sharedDeviceColors + (deviceId to normalized)
        }
        state.sharedDeviceColors = next
        state.currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, next)
        state.bridgeCoordinator.pushDevicesToActiveWebViews()
        state.settings.refreshLiveUpdatesForDeviceChange()
    }

    fun loadSharedDeviceColors(): Map<String, String> =
        state.currentAccountConfig.get(ClientConfigKeys.workspaceSharedDeviceColors)

    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = state.trustStoreRevision
        return deviceTrust.isNormalDowngraded(
            device = device,
            connectionKind = connectionKindFor(device.id),
        )
    }

    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = state.trustStoreRevision
        return deviceTrust.isAccessible(
            device = device,
            connectionKind = connectionKindFor(device.id),
            lanDirectRevoked = isLanDirectRevoked(device.id),
            lanRelayHostAccessible = isLanRelayHostAccessible(device.id),
        )
    }

    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = state.trustStoreRevision
        return deviceTrust.isDowngraded(
            device = device,
            connectionKind = connectionKindFor(device.id),
        )
    }

    fun resolveDeviceName(deviceId: String): String {
        val dev = state.devices.firstOrNull { it.id == deviceId }
        val info = state.deviceInfoById[deviceId]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName = info?.settings?.deviceName,
            deviceName = dev?.name,
            statusName = info?.status?.deviceName,
            hostname = info?.status?.hostname,
            deviceId = deviceId,
        )
    }

    /**
     * Resolves the mounted Cordis-Lite [DeviceClient] from [AppState.deviceTopologyService],
     * falling back to a [ScopedMeshCallRpc]-wrapped `TunnelDeviceRpc` bound to [AppState.accountScope].
     */
    fun scopedDeviceClient(deviceId: String): DeviceClient =
        state.deviceTopologyService.deviceClient(deviceId)
            ?: DeviceClient(ScopedMeshCallRpc(state.tunnelPool.deviceRpc(deviceId), state.accountScope), deviceId)

    fun applyDeviceEvent(ev: WatchDevicesEvent) {
        when (ev.type) {
            "snapshot" -> applyDevicesSnapshot(ev.devices.orEmpty())
            "upsert" -> {
                val nextDev = ev.device ?: return
                applyDeviceUpsert(nextDev)
            }
            "remove" -> {
                val id = ev.deviceId ?: return
                applyDeviceRemoved(id)
            }
            else -> return
        }
    }

    fun applyDevicesSnapshot(nextList: List<ListDevicesResponseDeviceRecord>) {
        val prevById = state.cloudDevices.associateBy { it.id }
        val nextCloudIds = nextList.map { it.id }.toSet()

        // Clean up any cloud device that disappeared from the authoritative snapshot (never touch LAN peers).
        for (oldId in prevById.keys) {
            if (oldId !in nextCloudIds && !state.isLanDevice(oldId)) {
                cleanupRemovedDevice(oldId)
            }
        }
        val mutation = state.kernel.lanTopology.setCloudDevices(nextList)
        for (pid in mutation.removedDeviceIds) {
            cleanupRemovedDevice(pid)
        }
        state.kernel.workspaceSyncEngine.scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(nextList)

        if (prevById.isNotEmpty()) {
            for (dev in nextList) {
                applyDeviceTransition(prevById[dev.id], dev, skipNormalRefresh = true)
            }
        }
        val retainedIds = state.devices.map { it.id }.toSet()
        // Record blocked downgrade state on cold snapshot so inline error banners stay aligned with modal dialog.
        val downgradedErrors = buildMap<String, String> {
            for (dev in nextList) {
                if (isDeviceNormalDowngraded(dev)) {
                    put(dev.id, AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
                }
            }
        }
        state.kernel.workspaceSyncEngine.retainDevices(retainedIds, downgradedErrors)

        state.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
        state.kernel.workspaceSyncEngine.refreshAllDeviceProjects()
        launchOn(state.accountScope) { state.refreshCloudRelayedPeers() }
        state.bridgeCoordinator.pushDevicesToActiveWebViews()
        state.settings.refreshLiveUpdatesForDeviceChange()
    }

    fun applyDeviceUpsert(nextDev: ListDevicesResponseDeviceRecord) {
        val prevDev = state.cloudDevices.firstOrNull { it.id == nextDev.id }
        val snap = state.kernel.lanTopology.upsertCloudDevice(nextDev)
        state.kernel.workspaceSyncEngine.scheduleDevicesPersist(snap.cloudDevices)
        syncTrustHintsAndAppearance(listOf(nextDev))

        val transition = applyDeviceTransition(prevDev, nextDev, skipNormalRefresh = false)
        if (!DeviceSync.isSharedDevice(nextDev) && nextDev.presence == "online" && isDeviceAccessible(nextDev)) {
            if (prevDev == null || prevDev.presence != "online" || transition.shouldAutoReconnectEncrypted || transition.shouldRefreshNormalOnline) {
                state.kernel.lanTopology.clearCloudLanListUnsupported(nextDev.id)
                launchOn(state.accountScope) { state.refreshCloudRelayedPeers(nextDev.id) }
            }
        }
        state.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
        if (transition.appearanceChanged ||
            prevDev == null ||
            prevDev.presence != nextDev.presence ||
            prevDev.modeHint != nextDev.modeHint ||
            prevDev.ownership != nextDev.ownership ||
            prevDev.ownerDisplayName != nextDev.ownerDisplayName
        ) {
            state.bridgeCoordinator.pushDevicesToActiveWebViews()
            state.settings.refreshLiveUpdatesForDeviceChange()
        }
    }

    fun applyDeviceRemoved(deviceId: String) {
        cleanupRemovedDevice(deviceId)
        val mutation = state.kernel.lanTopology.removeCloudDevice(deviceId)
        state.kernel.workspaceSyncEngine.scheduleDevicesPersist(mutation.snapshot.cloudDevices)
        for (pid in mutation.removedDeviceIds) {
            cleanupRemovedDevice(pid)
        }
        state.bridgeCoordinator.pushDevicesToActiveWebViews()
        state.settings.refreshLiveUpdatesForDeviceChange()
    }

    fun cleanupRemovedDevice(deviceId: String) {
        state.kernel.workspaceSyncEngine.disposeDeviceScope(deviceId, clearUnsupported = true)
        val targetPool = state.tunnelPool
        targetPool.removeDeviceHints(deviceId)
        invalidateTunnelOnIo(targetPool, deviceId)
        if (state.trustStore.record(deviceId) != null) {
            val targetTrust = state.trustStore
            val boundScope = state.accountScope
            launchOn(state.appScope) {
                withContext(ioDispatcher) { targetTrust.remove(deviceId) }
                if (!boundScope.isDisposed && state.trustStore === targetTrust) {
                    state.trustStoreRevision += 1
                }
            }
        }
        if (deviceId in state.sharedDeviceColors) {
            val nextColors = state.sharedDeviceColors - deviceId
            state.sharedDeviceColors = nextColors
            state.currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, nextColors)
        }
        state.localConfigService.scoped("${dev.agentsanywhere.v3.settings.AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}$deviceId", state.appScope).clearScoped()
        state.activatedEncryptedDevices.remove(deviceId)
        state.subscriptionUsageStore.invalidateDevice(deviceId)
        state.kernel.workspaceSyncEngine.clearDeviceState(deviceId)
        if (state.deviceSettingsRequest?.deviceId == deviceId) {
            state.closeDeviceSettingsSheet()
        }
        val conv = state.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            state.conversationRuntime.stopWatch(clearState = true)
            state.destination = PrimaryDestination.NewSession()
        } else if ((state.destination as? PrimaryDestination.Device)?.deviceId == deviceId ||
            (state.destination as? PrimaryDestination.NewSession)?.deviceId == deviceId
        ) {
            state.destination = PrimaryDestination.NewSession()
        }
    }

    fun updateTrustNameHintAsync(deviceId: String, name: String?) {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val targetTrust = state.trustStore
        val existing = targetTrust.record(deviceId) ?: return
        if (existing.deviceNameHint == trimmed) return
        launchOn(state.appScope) {
            val updated = withContext(ioDispatcher) { targetTrust.updateNameHint(deviceId, trimmed) }
            if (updated && state.trustStore === targetTrust) state.workspace.trustStoreRevision += 1
        }
    }

    private fun syncTrustHintsAndAppearance(list: List<ListDevicesResponseDeviceRecord>) {
        for (dev in list) {
            updateTrustNameHintAsync(dev.id, dev.name)
        }
        state.kernel.workspaceSyncEngine.syncDeviceInfoAppearance(list)
    }

    private fun applyDeviceTransition(
        prevDev: ListDevicesResponseDeviceRecord?,
        nextDev: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Boolean,
    ): DeviceUpsertTransition {
        val id = nextDev.id
        val hasTrust = isDevicePaired(id)
        val isActivatedEncrypted = hasTrust && (id in state.activatedEncryptedDevices)
        val transition = DeviceSync.classifyDeviceUpsertTransition(
            prev = prevDev,
            next = nextDev,
            hasTrust = hasTrust,
            isActivatedEncrypted = isActivatedEncrypted,
        )

        if (transition.wentOffline) {
            state.kernel.workspaceSyncEngine.disposeDeviceScope(id)
            invalidateTunnelOnIo(state.tunnelPool, id)
            // Preserve cached sessions read-only while marking slice offline & stale.
            state.kernel.workspaceSyncEngine.markDeviceOffline(id)
            state.conversationRuntime.onDeviceWentOffline(id)
        }

        if (transition.switchedToEncryptedUnpaired) {
            // E2EE zero-plaintext-residue redline: close tunnel and purge all cached plaintext data.
            state.kernel.workspaceSyncEngine.disposeDeviceScope(id)
            invalidateTunnelOnIo(state.tunnelPool, id)
            state.kernel.workspaceSyncEngine.clearDeviceState(id)
            val conv = state.destination as? PrimaryDestination.Conversation
            if (conv?.deviceId == id) {
                state.conversationRuntime.stopWatch(clearState = true)
                state.sasPairingSheet = SasPairingUiState.Ready(id, resolveDeviceName(id))
            }
            val openDev = state.destination as? PrimaryDestination.Device
            if (openDev?.deviceId == id) {
                state.bridgeCoordinator.replayCurrentRouteToMain()
            }
        }

        if (transition.switchedToNormal) {
            state.kernel.workspaceSyncEngine.disposeDeviceScope(id)
            invalidateTunnelOnIo(state.tunnelPool, id)
            state.kernel.workspaceSyncEngine.onDeviceDisconnected(id)
            if (hasTrust) {
                // Anti-downgrade invariant: NEVER silently downgrade a pinned E2EE device to plaintext!
                state.dismissedNormalFallbackIds = state.dismissedNormalFallbackIds - id
                state.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
                state.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing ->
                    (existing ?: CachedDeviceInfoState()).withError(
                        PairingErrorCode.E2E_REQUIRED_LOCALLY.wire,
                        AppState.NORMAL_DOWNGRADE_BLOCKED_MSG,
                    )
                }
                val conv = state.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    state.conversationRuntime.stopWatch(clearState = false)
                    state.activeConversationErrorBanner = AppState.NORMAL_DOWNGRADE_BLOCKED_MSG
                }
                val openDev = state.destination as? PrimaryDestination.Device
                if (openDev?.deviceId == id) {
                    state.bridgeCoordinator.replayCurrentRouteToMain()
                }
            } else {
                state.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, null)
                state.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing -> existing?.clearError() }
            }
        }

        if (transition.shouldAutoReconnectEncrypted) {
            state.kernel.workspaceSyncEngine.clearDeviceWatchUnsupported(id)
            state.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, null)
            state.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing -> existing?.clearError() }
            val accountScope = state.accountScope
            launchOn(accountScope) {
                val ok = try {
                    state.tunnelPool.tunnel(id, forceRefresh = true)
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (!accountScope.isDisposed && err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        state.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, err.message)
                    }
                    false
                } catch (err: Throwable) {
                    if (!accountScope.isDisposed) {
                        state.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, err.message ?: "重连加密设备失败")
                    }
                    false
                }
                if (ok && !accountScope.isDisposed) {
                    state.refreshDeviceProjects(id)
                    state.kernel.workspaceSyncEngine.restartWatchersForDevice(id)
                    val conv = state.destination as? PrimaryDestination.Conversation
                    if (conv?.deviceId == id) {
                        state.reconnectActiveConversation(force = false)
                    }
                }
            }
        }

        if (transition.shouldRefreshNormalOnline && !skipNormalRefresh) {
            state.kernel.workspaceSyncEngine.clearDeviceWatchUnsupported(id)
            state.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, null)
            state.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing -> existing?.clearError() }
            val accountScope = state.accountScope
            launchOn(accountScope) {
                state.refreshDeviceProjects(id)
                if (accountScope.isDisposed) return@launchOn
                state.kernel.workspaceSyncEngine.restartWatchersForDevice(id)
                val conv = state.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    state.reconnectActiveConversation(force = false)
                }
            }
        }

        return transition
    }

    private fun invalidateTunnelOnIo(pool: dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool, deviceId: String) {
        if (state.appScope.isDisposed) return
        try {
            state.appScope.launch(ioDispatcher) { pool.invalidate(deviceId) }
        } catch (_: ScopeDisposedException) {
            // App scope disposed; ignore safely.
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
