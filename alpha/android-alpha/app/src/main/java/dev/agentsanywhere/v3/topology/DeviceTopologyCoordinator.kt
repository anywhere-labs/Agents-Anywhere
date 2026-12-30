package dev.agentsanywhere.v3.topology

import dev.agentsanywhere.v3.i18n.l10n

import android.os.Build
import dev.agentsanywhere.v3.AppShellAssembly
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
import dev.agentsanywhere.v3.settings.AndroidConfigKeys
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
    private val assembly: AppShellAssembly,
    private val ioDispatcher: CoroutineDispatcher,
) {
    private val deviceTrust: DeviceTrustDomain
        get() = assembly.kernel.appScope.get(DomainKeys.deviceTrust) ?: assembly.kernel.deviceTrust

    private fun connectionKindFor(deviceId: String): DeviceTrustConnectionKind = when {
        assembly.workspace.isLanDirectDevice(deviceId) -> DeviceTrustConnectionKind.LanDirect
        assembly.workspace.isLanRelayedDevice(deviceId) -> DeviceTrustConnectionKind.LanRelayed
        else -> DeviceTrustConnectionKind.Cloud
    }

    private fun isLanDirectRevoked(deviceId: String): Boolean =
        assembly.workspace.lanRuntimeById[deviceId]?.status == LanPeerConnectionStatus.REVOKED

    private fun isLanRelayHostAccessible(deviceId: String): Boolean {
        val entry = assembly.workspace.lanRelayedPeers.firstOrNull { it.peerDeviceId == deviceId } ?: return true
        return entry.relayHostOnline
    }

    fun isDevicePaired(deviceId: String): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = assembly.workspace.trustStoreRevision
        return deviceTrust.isPaired(
            deviceId = deviceId,
            connectionKind = connectionKindFor(deviceId),
            lanDirectRevoked = isLanDirectRevoked(deviceId),
        )
    }

    fun activateEncryptedDevice(deviceId: String) {
        if (isDevicePaired(deviceId)) {
            assembly.workspace.activatedEncryptedDevices.add(deviceId)
        }
    }

    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean =
        DeviceSync.isSharedDevice(device)

    fun isSharedDevice(deviceId: String): Boolean =
        DeviceSync.isSharedDevice(assembly.workspace.devices.firstOrNull { it.id == deviceId })

    fun isRemoteEncryptedDevice(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = assembly.workspace.trustStoreRevision
        return deviceTrust.evaluate(
            device = device,
            connectionKind = connectionKindFor(device.id),
        ).isolatedSidebar
    }

    fun isIsolatedSidebarDevice(device: ListDevicesResponseDeviceRecord): Boolean {
        if (assembly.workspace.isLanDevice(device.id)) return false
        return isSharedDevice(device) || isRemoteEncryptedDevice(device)
    }

    fun resolveDeviceColor(deviceId: String): String? {
        val dev = assembly.workspace.devices.firstOrNull { it.id == deviceId }
        return DeviceSync.resolveEffectiveDeviceColor(
            deviceId = deviceId,
            serverColor = dev?.color,
            isShared = DeviceSync.isSharedDevice(dev),
            localOverrides = assembly.workspace.sharedDeviceColors,
        )
    }

    fun setLocalSharedDeviceColor(deviceId: String, color: String?) {
        val normalized = DeviceSync.normalizeDeviceColor(color)
        val next = if (normalized == null) {
            assembly.workspace.sharedDeviceColors - deviceId
        } else {
            assembly.workspace.sharedDeviceColors + (deviceId to normalized)
        }
        assembly.workspace.sharedDeviceColors = next
        assembly.kernel.currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, next)
        assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
        assembly.settings.refreshLiveUpdatesForDeviceChange()
    }

    fun loadSharedDeviceColors(): Map<String, String> =
        assembly.kernel.currentAccountConfig.get(ClientConfigKeys.workspaceSharedDeviceColors)

    fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = assembly.workspace.trustStoreRevision
        return deviceTrust.isNormalDowngraded(
            device = device,
            connectionKind = connectionKindFor(device.id),
        )
    }

    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = assembly.workspace.trustStoreRevision
        return deviceTrust.isAccessible(
            device = device,
            connectionKind = connectionKindFor(device.id),
            lanDirectRevoked = isLanDirectRevoked(device.id),
            lanRelayHostAccessible = isLanRelayHostAccessible(device.id),
        )
    }

    fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean {
        @Suppress("UNUSED_VARIABLE")
        val rev = assembly.workspace.trustStoreRevision
        return deviceTrust.isDowngraded(
            device = device,
            connectionKind = connectionKindFor(device.id),
        )
    }

    fun resolveDeviceName(deviceId: String): String {
        val dev = assembly.workspace.devices.firstOrNull { it.id == deviceId }
        val info = assembly.workspace.deviceInfoById[deviceId]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName = info?.settings?.deviceName,
            deviceName = dev?.name,
            statusName = info?.status?.deviceName,
            hostname = info?.status?.hostname,
            deviceId = deviceId,
        )
    }

    /**
     * Resolves the mounted Cordis-Lite [DeviceClient] from `AppKernel.deviceTopology`,
     * falling back to a [ScopedMeshCallRpc]-wrapped `TunnelDeviceRpc` bound to `AppKernel.accountScope`.
     */
    fun scopedDeviceClient(deviceId: String): DeviceClient =
        assembly.kernel.deviceTopology.deviceClient(deviceId)
            ?: DeviceClient(ScopedMeshCallRpc(assembly.kernel.tunnels.deviceRpc(deviceId), assembly.kernel.accountScope), deviceId)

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
        val prevById = assembly.workspace.cloudDevices.associateBy { it.id }
        val nextCloudIds = nextList.map { it.id }.toSet()

        // Clean up any cloud device that disappeared from the authoritative snapshot (never touch LAN peers).
        for (oldId in prevById.keys) {
            if (oldId !in nextCloudIds && !assembly.workspace.isLanDevice(oldId)) {
                cleanupRemovedDevice(oldId)
            }
        }
        val mutation = assembly.kernel.lanTopology.setCloudDevices(nextList)
        for (pid in mutation.removedDeviceIds) {
            cleanupRemovedDevice(pid)
        }
        assembly.kernel.workspaceSyncEngine.scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(nextList)

        if (prevById.isNotEmpty()) {
            for (dev in nextList) {
                applyDeviceTransition(prevById[dev.id], dev, skipNormalRefresh = true)
            }
        }
        val retainedIds = assembly.workspace.devices.map { it.id }.toSet()
        // Record blocked downgrade state on cold snapshot so inline error banners stay aligned with modal dialog.
        val downgradedErrors = buildMap<String, String> {
            for (dev in nextList) {
                if (isDeviceNormalDowngraded(dev)) {
                    put(dev.id, NORMAL_DOWNGRADE_BLOCKED_MSG)
                }
            }
        }
        assembly.kernel.workspaceSyncEngine.retainDevices(retainedIds, downgradedErrors)

        assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
        assembly.kernel.workspaceSyncEngine.refreshAllDeviceProjects()
        launchOn(assembly.kernel.accountScope) { assembly.lanUiActions.refreshCloudRelayedPeers() }
        assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
        assembly.settings.refreshLiveUpdatesForDeviceChange()
    }

    fun applyDeviceUpsert(nextDev: ListDevicesResponseDeviceRecord) {
        val prevDev = assembly.workspace.cloudDevices.firstOrNull { it.id == nextDev.id }
        val snap = assembly.kernel.lanTopology.upsertCloudDevice(nextDev)
        assembly.kernel.workspaceSyncEngine.scheduleDevicesPersist(snap.cloudDevices)
        syncTrustHintsAndAppearance(listOf(nextDev))

        val transition = applyDeviceTransition(prevDev, nextDev, skipNormalRefresh = false)
        if (!DeviceSync.isSharedDevice(nextDev) && nextDev.presence == "online" && isDeviceAccessible(nextDev)) {
            if (prevDev == null || prevDev.presence != "online" || transition.shouldAutoReconnectEncrypted || transition.shouldRefreshNormalOnline) {
                assembly.kernel.lanTopology.clearCloudLanListUnsupported(nextDev.id)
                launchOn(assembly.kernel.accountScope) { assembly.lanUiActions.refreshCloudRelayedPeers(nextDev.id) }
            }
        }
        assembly.kernel.workspaceSyncEngine.syncDeviceWatchers(forceRebuild = false)
        if (transition.appearanceChanged ||
            prevDev == null ||
            prevDev.presence != nextDev.presence ||
            prevDev.modeHint != nextDev.modeHint ||
            prevDev.ownership != nextDev.ownership ||
            prevDev.ownerDisplayName != nextDev.ownerDisplayName
        ) {
            assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
            assembly.settings.refreshLiveUpdatesForDeviceChange()
        }
    }

    fun applyDeviceRemoved(deviceId: String) {
        cleanupRemovedDevice(deviceId)
        val mutation = assembly.kernel.lanTopology.removeCloudDevice(deviceId)
        assembly.kernel.workspaceSyncEngine.scheduleDevicesPersist(mutation.snapshot.cloudDevices)
        for (pid in mutation.removedDeviceIds) {
            cleanupRemovedDevice(pid)
        }
        assembly.bridgeCoordinator.pushDevicesToActiveWebViews()
        assembly.settings.refreshLiveUpdatesForDeviceChange()
    }

    fun cleanupRemovedDevice(deviceId: String) {
        assembly.kernel.workspaceSyncEngine.disposeDeviceScope(deviceId, clearUnsupported = true)
        val targetPool = assembly.kernel.tunnels
        targetPool.removeDeviceHints(deviceId)
        invalidateTunnelOnIo(targetPool, deviceId)
        if (assembly.kernel.trustStore.record(deviceId) != null) {
            val targetTrust = assembly.kernel.trustStore
            val boundScope = assembly.kernel.accountScope
            launchOn(assembly.kernel.appScope) {
                withContext(ioDispatcher) { targetTrust.remove(deviceId) }
                if (!boundScope.isDisposed && assembly.kernel.trustStore === targetTrust) {
                    assembly.workspace.trustStoreRevision += 1
                }
            }
        }
        if (deviceId in assembly.workspace.sharedDeviceColors) {
            val nextColors = assembly.workspace.sharedDeviceColors - deviceId
            assembly.workspace.sharedDeviceColors = nextColors
            assembly.kernel.currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, nextColors)
        }
        assembly.kernel.localConfig.scoped("${AndroidConfigKeys.SCOPED_PICKER_USAGE_PREFIX}$deviceId", assembly.kernel.appScope).clearScoped()
        assembly.workspace.activatedEncryptedDevices.remove(deviceId)
        assembly.kernel.subscriptionUsageStore.invalidateDevice(deviceId)
        assembly.kernel.workspaceSyncEngine.clearDeviceState(deviceId)
        if (assembly.navigation.deviceSettingsRequest?.deviceId == deviceId) {
            assembly.bridgeCoordinator.closeDeviceSettingsSheet()
        }
        val conv = assembly.navigation.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            assembly.conversationRuntime.stopWatch(clearState = true)
            assembly.navigation.destination = PrimaryDestination.NewSession()
        } else if ((assembly.navigation.destination as? PrimaryDestination.Device)?.deviceId == deviceId ||
            (assembly.navigation.destination as? PrimaryDestination.NewSession)?.deviceId == deviceId
        ) {
            assembly.navigation.destination = PrimaryDestination.NewSession()
        }
    }

    fun updateTrustNameHintAsync(deviceId: String, name: String?) {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val targetTrust = assembly.kernel.trustStore
        val existing = targetTrust.record(deviceId) ?: return
        if (existing.deviceNameHint == trimmed) return
        launchOn(assembly.kernel.appScope) {
            val updated = withContext(ioDispatcher) { targetTrust.updateNameHint(deviceId, trimmed) }
            if (updated && assembly.kernel.trustStore === targetTrust) assembly.workspace.trustStoreRevision += 1
        }
    }

    private fun syncTrustHintsAndAppearance(list: List<ListDevicesResponseDeviceRecord>) {
        for (dev in list) {
            updateTrustNameHintAsync(dev.id, dev.name)
        }
        assembly.kernel.workspaceSyncEngine.syncDeviceInfoAppearance(list)
    }

    private fun applyDeviceTransition(
        prevDev: ListDevicesResponseDeviceRecord?,
        nextDev: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Boolean,
    ): DeviceUpsertTransition {
        val id = nextDev.id
        val hasTrust = isDevicePaired(id)
        val isActivatedEncrypted = hasTrust && (id in assembly.workspace.activatedEncryptedDevices)
        val transition = DeviceSync.classifyDeviceUpsertTransition(
            prev = prevDev,
            next = nextDev,
            hasTrust = hasTrust,
            isActivatedEncrypted = isActivatedEncrypted,
        )

        if (transition.wentOffline) {
            assembly.kernel.workspaceSyncEngine.disposeDeviceScope(id)
            invalidateTunnelOnIo(assembly.kernel.tunnels, id)
            // Preserve cached sessions read-only while marking slice offline & stale.
            assembly.kernel.workspaceSyncEngine.markDeviceOffline(id)
            assembly.conversationRuntime.onDeviceWentOffline(id)
        }

        if (transition.switchedToEncryptedUnpaired) {
            // E2EE zero-plaintext-residue redline: close tunnel and purge all cached plaintext data.
            assembly.kernel.workspaceSyncEngine.disposeDeviceScope(id)
            invalidateTunnelOnIo(assembly.kernel.tunnels, id)
            assembly.kernel.workspaceSyncEngine.clearDeviceState(id)
            val conv = assembly.navigation.destination as? PrimaryDestination.Conversation
            if (conv?.deviceId == id) {
                assembly.conversationRuntime.stopWatch(clearState = true)
                assembly.navigation.sasPairingSheet = SasPairingUiState.Ready(id, resolveDeviceName(id))
            }
            val openDev = assembly.navigation.destination as? PrimaryDestination.Device
            if (openDev?.deviceId == id) {
                assembly.bridgeCoordinator.replayCurrentRouteToMain()
            }
        }

        if (transition.switchedToNormal) {
            assembly.kernel.workspaceSyncEngine.disposeDeviceScope(id)
            invalidateTunnelOnIo(assembly.kernel.tunnels, id)
            assembly.kernel.workspaceSyncEngine.onDeviceDisconnected(id)
            if (hasTrust) {
                // Anti-downgrade invariant: NEVER silently downgrade a pinned E2EE device to plaintext!
                assembly.navigation.dismissedNormalFallbackIds = assembly.navigation.dismissedNormalFallbackIds - id
                assembly.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, NORMAL_DOWNGRADE_BLOCKED_MSG)
                assembly.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing ->
                    (existing ?: CachedDeviceInfoState()).withError(
                        PairingErrorCode.E2E_REQUIRED_LOCALLY.wire,
                        NORMAL_DOWNGRADE_BLOCKED_MSG,
                    )
                }
                val conv = assembly.navigation.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    assembly.conversationRuntime.stopWatch(clearState = false)
                    assembly.conversation.activeConversationErrorBanner = NORMAL_DOWNGRADE_BLOCKED_MSG
                }
                val openDev = assembly.navigation.destination as? PrimaryDestination.Device
                if (openDev?.deviceId == id) {
                    assembly.bridgeCoordinator.replayCurrentRouteToMain()
                }
            } else {
                assembly.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, null)
                assembly.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing -> existing?.clearError() }
            }
        }

        if (transition.shouldAutoReconnectEncrypted) {
            assembly.kernel.workspaceSyncEngine.clearDeviceWatchUnsupported(id)
            assembly.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, null)
            assembly.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing -> existing?.clearError() }
            val accountScope = assembly.kernel.accountScope
            launchOn(accountScope) {
                val ok = try {
                    assembly.kernel.tunnels.tunnel(id, forceRefresh = true)
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (!accountScope.isDisposed && err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        assembly.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, err.message)
                    }
                    false
                } catch (err: Throwable) {
                    if (!accountScope.isDisposed) {
                        assembly.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, err.message ?: l10n("重连加密设备失败"))
                    }
                    false
                }
                if (ok && !accountScope.isDisposed) {
                    assembly.workspace.refreshDeviceProjects(id)
                    assembly.kernel.workspaceSyncEngine.restartWatchersForDevice(id)
                    val conv = assembly.navigation.destination as? PrimaryDestination.Conversation
                    if (conv?.deviceId == id) {
                        assembly.conversationRuntime.reconnectActiveConversation(force = false)
                    }
                }
            }
        }

        if (transition.shouldRefreshNormalOnline && !skipNormalRefresh) {
            assembly.kernel.workspaceSyncEngine.clearDeviceWatchUnsupported(id)
            assembly.kernel.workspaceSyncEngine.setEncryptedConnectionError(id, null)
            assembly.kernel.workspaceSyncEngine.patchDeviceInfo(id) { existing -> existing?.clearError() }
            val accountScope = assembly.kernel.accountScope
            launchOn(accountScope) {
                assembly.workspace.refreshDeviceProjects(id)
                if (accountScope.isDisposed) return@launchOn
                assembly.kernel.workspaceSyncEngine.restartWatchersForDevice(id)
                val conv = assembly.navigation.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    assembly.conversationRuntime.reconnectActiveConversation(force = false)
                }
            }
        }

        return transition
    }

    private fun invalidateTunnelOnIo(pool: dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool, deviceId: String) {
        if (assembly.kernel.appScope.isDisposed) return
        try {
            assembly.kernel.appScope.launch(ioDispatcher) { pool.invalidate(deviceId) }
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

    companion object {
        val NORMAL_DOWNGRADE_BLOCKED_MSG = l10n("此设备已切换为标准保护，但本机仍要求端到端加密连接。")

        fun deviceLabel(): String = "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android" }
    }
}
