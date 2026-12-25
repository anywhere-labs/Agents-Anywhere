package dev.agentsanywhere.v3.topology

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.SasPairingUiState
import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.lan.LanPeerConnectionStatus
import dev.agentsanywhere.v3.core.merge.SessionMerge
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
import dev.agentsanywhere.v3.core.topology.CloudDeviceInput
import dev.agentsanywhere.v3.core.topology.DirectLanDeviceInput
import dev.agentsanywhere.v3.core.topology.RelayedLanPeerInput
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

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
        persistSharedDeviceColors(state.activeAccountScopeKey ?: state.auth.accountScopeKey(), next)
        state.pushDevicesToActiveWebViews()
        state.refreshLiveUpdatesForDeviceChange()
    }

    private fun sharedColorsPrefsKey(scopeKey: String): String = "shared_device_colors_${scopeKey.hashCode()}"

    fun loadSharedDeviceColors(scopeKey: String): Map<String, String> {
        val raw = state.prefs.getString(sharedColorsPrefsKey(scopeKey), null) ?: return emptyMap()
        return runCatching {
            val obj = AAJson.parseToJsonElement(raw) as? JsonObject ?: return emptyMap()
            buildMap<String, String> {
                for ((k, v) in obj) {
                    val col = DeviceSync.normalizeDeviceColor((v as? JsonPrimitive)?.content)
                    if (col != null) put(k, col)
                }
            }
        }.getOrDefault(emptyMap())
    }

    private fun persistSharedDeviceColors(scopeKey: String, map: Map<String, String>) {
        val encoded = buildJsonObject {
            for ((k, v) in map) put(k, v)
        }.toString()
        state.prefs.edit().putString(sharedColorsPrefsKey(scopeKey), encoded).apply()
    }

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
     * Reconciles Layer 4 [AppState.deviceTopologyService] atomically with the current cloud,
     * direct LAN, 1-hop relayed LAN, and E2EE downgrade state so active devices own mounted
     * `CordisRpcPlugins` (`RpcKeys.device`, `RpcKeys.agents`, etc.).
     */
    fun reconcileDeviceTopologyDomain() {
        val cloudInputs = state.cloudDevices.map { dev ->
            CloudDeviceInput(
                deviceId = dev.id,
                online = dev.presence == "online" && isDeviceAccessible(dev),
            )
        }
        val directLanInputs = if (state.isSignedInCloud) {
            emptyList()
        } else {
            state.lanDirectPeers.take(1)
                .filterNot { state.isShadowedByCloudDevice(it) }
                .map { peer ->
                    DirectLanDeviceInput(
                        deviceId = peer.peerDeviceId,
                        reachable = state.lanRuntimeById[peer.peerDeviceId]?.status == LanPeerConnectionStatus.ONLINE,
                    )
                }
        }
        val relayedLanInputs = state.lanRelayedPeers.map { entry ->
            RelayedLanPeerInput(
                deviceId = entry.peerDeviceId,
                relayHostId = entry.relayHostDeviceId,
                reachable = entry.effectiveOnline,
            )
        }
        val antiDetourBlocked = state.cloudDevices
            .filter { isDeviceDowngraded(it) }
            .mapTo(LinkedHashSet()) { it.id }
        state.deviceTopologyService.reconcileTopology(
            cloud = cloudInputs,
            directLan = directLanInputs,
            relayedLan = relayedLanInputs,
            antiDetourBlocked = antiDetourBlocked,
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
        val staleRelayedHosts = state.cloudRelayedByHost.keys.filter { it !in nextCloudIds }
        if (staleRelayedHosts.isNotEmpty()) {
            val stalePeerIds = staleRelayedHosts.flatMap { state.cloudRelayedByHost[it].orEmpty().map { p -> p.peerDeviceId } }
            state.cloudRelayedByHost = state.cloudRelayedByHost.filterKeys { it in nextCloudIds }
            staleRelayedHosts.forEach { state.clearCloudLanListUnsupported(it) }
            stalePeerIds.forEach { pid ->
                if (pid !in nextCloudIds && !state.isLanDirectDevice(pid)) {
                    cleanupRemovedDevice(pid)
                }
            }
        }

        state.cloudDevices = nextList
        state.recomputeUnifiedDevices(notifyWebViews = false)
        state.scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(nextList)

        if (prevById.isNotEmpty()) {
            for (dev in nextList) {
                applyDeviceTransition(prevById[dev.id], dev, skipNormalRefresh = true)
            }
        }
        val retainedIds = state.devices.map { it.id }.toSet()
        // Record blocked downgrade state on cold snapshot so inline error banners stay aligned with modal dialog.
        var nextErrMap = state.encryptedConnectionErrorByDevice.filterKeys { it in retainedIds }
        for (dev in nextList) {
            if (isDeviceNormalDowngraded(dev)) {
                nextErrMap = nextErrMap + (dev.id to AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
            }
        }

        state.mergeState = SessionMerge.retainDevices(state.mergeState, retainedIds)
        state.projectsStore.retainDevices(state.currentProjectAccountScope(), retainedIds)
        state.projectsByDevice = state.projectsStore.snapshotMap()
        state.sessionMetaMutations.retainDevices(retainedIds)
        state.deviceInfoById = state.deviceInfoById.filterKeys { it in retainedIds }
        state.sortModeByDevice = state.sortModeByDevice.filterKeys { it in retainedIds }
        state.encryptedConnectionErrorByDevice = nextErrMap

        state.syncDeviceWatchers(forceRebuild = false)
        state.refreshAllDeviceProjects()
        launchOn(state.accountScope) { state.refreshCloudRelayedPeers() }
        state.pushDevicesToActiveWebViews()
        state.refreshLiveUpdatesForDeviceChange()
    }

    fun applyDeviceUpsert(nextDev: ListDevicesResponseDeviceRecord) {
        val prevDev = state.cloudDevices.firstOrNull { it.id == nextDev.id }
        val nextList = if (prevDev != null) {
            state.cloudDevices.map { if (it.id == nextDev.id) nextDev else it }
        } else {
            state.cloudDevices + nextDev
        }
        state.cloudDevices = nextList
        state.recomputeUnifiedDevices(notifyWebViews = false)
        state.scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(listOf(nextDev))

        val transition = applyDeviceTransition(prevDev, nextDev, skipNormalRefresh = false)
        if (!DeviceSync.isSharedDevice(nextDev) && nextDev.presence == "online" && isDeviceAccessible(nextDev)) {
            if (prevDev == null || prevDev.presence != "online" || transition.shouldAutoReconnectEncrypted || transition.shouldRefreshNormalOnline) {
                state.clearCloudLanListUnsupported(nextDev.id)
                launchOn(state.accountScope) { state.refreshCloudRelayedPeers(nextDev.id) }
            }
        }
        state.syncDeviceWatchers(forceRebuild = false)
        if (transition.appearanceChanged ||
            prevDev == null ||
            prevDev.presence != nextDev.presence ||
            prevDev.modeHint != nextDev.modeHint ||
            prevDev.ownership != nextDev.ownership ||
            prevDev.ownerDisplayName != nextDev.ownerDisplayName
        ) {
            state.pushDevicesToActiveWebViews()
            state.refreshLiveUpdatesForDeviceChange()
        }
    }

    fun applyDeviceRemoved(deviceId: String) {
        val orphanedRelayedIds = state.cloudRelayedByHost[deviceId].orEmpty().map { it.peerDeviceId }
        state.cloudRelayedByHost = state.cloudRelayedByHost - deviceId
        state.clearCloudLanListUnsupported(deviceId)
        cleanupRemovedDevice(deviceId)
        state.cloudDevices = state.cloudDevices.filterNot { it.id == deviceId }
        state.recomputeUnifiedDevices(notifyWebViews = false)
        state.scheduleDevicesPersist(state.cloudDevices)
        val remainingIds = state.devices.map { it.id }.toSet()
        for (pid in orphanedRelayedIds) {
            if (pid !in remainingIds) {
                cleanupRemovedDevice(pid)
            }
        }
        state.pushDevicesToActiveWebViews()
        state.refreshLiveUpdatesForDeviceChange()
    }

    fun cleanupRemovedDevice(deviceId: String) {
        state.disposeDeviceScope(deviceId, clearUnsupported = true)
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
            persistSharedDeviceColors(state.activeAccountScopeKey ?: state.auth.accountScopeKey(), nextColors)
        }
        state.deviceInfoById = state.deviceInfoById - deviceId
        state.deviceUsageSupportedAgents = state.deviceUsageSupportedAgents - deviceId
        state.deviceAgentMetadataLoaded = state.deviceAgentMetadataLoaded - deviceId
        state.projectsStore.removeDevice(state.currentProjectAccountScope(), deviceId)
        state.projectsByDevice = state.projectsStore.snapshotMap()
        state.sessionMetaMutations.onDeviceRemoved(deviceId)
        state.sortModeByDevice = state.sortModeByDevice - deviceId
        state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice - deviceId
        state.activatedEncryptedDevices.remove(deviceId)
        state.subscriptionUsageStore.invalidateDevice(deviceId)
        state.mergeState = SessionMerge.removeDevice(state.mergeState, deviceId)
        state.removeSessionSliceAsync(deviceId)
        if (state.deviceSettingsRequest?.deviceId == deviceId) {
            state.closeDeviceSettingsSheet()
        }
        val conv = state.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            state.stopConversationWatch(clearState = true)
            state.destination = PrimaryDestination.NewSession()
        } else if ((state.destination as? PrimaryDestination.Device)?.deviceId == deviceId ||
            (state.destination as? PrimaryDestination.NewSession)?.deviceId == deviceId
        ) {
            state.destination = PrimaryDestination.NewSession()
        }
    }

    private fun syncTrustHintsAndAppearance(list: List<ListDevicesResponseDeviceRecord>) {
        var nextInfoMap = state.deviceInfoById
        for (dev in list) {
            state.updateTrustNameHintAsync(dev.id, dev.name)
            val currentInfo = nextInfoMap[dev.id]
            if (currentInfo != null) {
                val patched = currentInfo.patchAppearance(
                    name = dev.name,
                    hasColorPatch = true,
                    color = dev.color,
                )
                if (patched !== currentInfo) {
                    nextInfoMap = nextInfoMap + (dev.id to patched)
                }
            }
        }
        if (nextInfoMap !== state.deviceInfoById) {
            state.deviceInfoById = nextInfoMap
        }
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
            state.disposeDeviceScope(id)
            invalidateTunnelOnIo(state.tunnelPool, id)
            state.sessionMetaMutations.onDeviceDisconnected(id)
            state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice - id
            state.deviceInfoById[id]?.let { existing ->
                state.deviceInfoById = state.deviceInfoById + (id to existing.clearError())
            }
            // Preserve cached sessions read-only while marking slice offline & stale.
            state.mergeState = SessionMerge.markDeviceOffline(state.mergeState, id)
            state.notifyConversationDeviceWentOffline(id)
        }

        if (transition.switchedToEncryptedUnpaired) {
            // E2EE zero-plaintext-residue redline: close tunnel and purge all cached plaintext data.
            state.disposeDeviceScope(id)
            invalidateTunnelOnIo(state.tunnelPool, id)
            state.deviceInfoById = state.deviceInfoById - id
            state.deviceUsageSupportedAgents = state.deviceUsageSupportedAgents - id
            state.deviceAgentMetadataLoaded = state.deviceAgentMetadataLoaded - id
            state.projectsStore.removeDevice(state.currentProjectAccountScope(), id)
            state.projectsByDevice = state.projectsStore.snapshotMap()
            state.sessionMetaMutations.onDeviceRemoved(id)
            state.sortModeByDevice = state.sortModeByDevice - id
            state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice - id
            state.mergeState = SessionMerge.removeDevice(state.mergeState, id)
            state.removeSessionSliceAsync(id)
            val conv = state.destination as? PrimaryDestination.Conversation
            if (conv?.deviceId == id) {
                state.stopConversationWatch(clearState = true)
                state.sasPairingSheet = SasPairingUiState.Ready(id, resolveDeviceName(id))
            }
            val openDev = state.destination as? PrimaryDestination.Device
            if (openDev?.deviceId == id) {
                state.replayCurrentRouteToMain()
            }
        }

        if (transition.switchedToNormal) {
            state.disposeDeviceScope(id)
            invalidateTunnelOnIo(state.tunnelPool, id)
            state.sessionMetaMutations.onDeviceDisconnected(id)
            if (hasTrust) {
                // Anti-downgrade invariant: NEVER silently downgrade a pinned E2EE device to plaintext!
                state.dismissedNormalFallbackIds = state.dismissedNormalFallbackIds - id
                state.encryptedConnectionErrorByDevice =
                    state.encryptedConnectionErrorByDevice + (id to AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
                val existingInfo = state.deviceInfoById[id] ?: CachedDeviceInfoState()
                state.deviceInfoById = state.deviceInfoById + (
                    id to existingInfo.withError(
                        PairingErrorCode.E2E_REQUIRED_LOCALLY.wire,
                        AppState.NORMAL_DOWNGRADE_BLOCKED_MSG,
                    )
                )
                val conv = state.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    state.stopConversationWatch(clearState = false)
                    state.activeConversationErrorBanner = AppState.NORMAL_DOWNGRADE_BLOCKED_MSG
                }
                val openDev = state.destination as? PrimaryDestination.Device
                if (openDev?.deviceId == id) {
                    state.replayCurrentRouteToMain()
                }
            } else {
                state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice - id
                state.deviceInfoById[id]?.let { existing ->
                    state.deviceInfoById = state.deviceInfoById + (id to existing.clearError())
                }
            }
        }

        if (transition.shouldAutoReconnectEncrypted) {
            state.clearDeviceWatchUnsupported(id)
            state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice - id
            state.deviceInfoById[id]?.let { existing ->
                state.deviceInfoById = state.deviceInfoById + (id to existing.clearError())
            }
            val accountScope = state.accountScope
            launchOn(accountScope) {
                val ok = try {
                    state.tunnelPool.tunnel(id, forceRefresh = true)
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (!accountScope.isDisposed && err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice + (id to err.message)
                    }
                    false
                } catch (err: Throwable) {
                    if (!accountScope.isDisposed) {
                        state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice +
                            (id to (err.message ?: "重连加密设备失败"))
                    }
                    false
                }
                if (ok && !accountScope.isDisposed) {
                    state.refreshDeviceProjects(id)
                    state.restartWatchersForDevice(id)
                    val conv = state.destination as? PrimaryDestination.Conversation
                    if (conv?.deviceId == id) {
                        state.reconnectActiveConversation(force = false)
                    }
                }
            }
        }

        if (transition.shouldRefreshNormalOnline && !skipNormalRefresh) {
            state.clearDeviceWatchUnsupported(id)
            state.encryptedConnectionErrorByDevice = state.encryptedConnectionErrorByDevice - id
            state.deviceInfoById[id]?.let { existing ->
                state.deviceInfoById = state.deviceInfoById + (id to existing.clearError())
            }
            val accountScope = state.accountScope
            launchOn(accountScope) {
                state.refreshDeviceProjects(id)
                if (accountScope.isDisposed) return@launchOn
                state.restartWatchersForDevice(id)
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
