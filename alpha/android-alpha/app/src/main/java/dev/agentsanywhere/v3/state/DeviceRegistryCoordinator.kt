package dev.agentsanywhere.v3.state

import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.auth.AuthSession
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.lan.LanPeerRecord
import dev.agentsanywhere.v3.core.lan.LanPeerRuntimeState
import dev.agentsanywhere.v3.core.lan.LanRelayedPeerEntry
import dev.agentsanywhere.v3.core.lan.UnifiedDeviceReconciler
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergeDeviceError
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.TrustStore
import dev.agentsanywhere.v3.core.sync.CachedDeviceInfoState
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.DeviceUpsertTransition
import dev.agentsanywhere.v3.core.ui.UiErrorFormatter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns the unified device catalog (cloud + direct LAN + 1-hop relayed), Control Plane
 * `watch_devices`, device lifecycle transitions (`online <-> offline`, `normal <-> encrypted`),
 * device deletion, and foreground/network connectivity recovery.
 */
@Stable
class DeviceRegistryCoordinator(
    private val auth: AuthSession,
    private val control: ControlPlaneClient,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val isSignedInCloud: Boolean
        val lanOnlyMode: Boolean
        val cache: LocalCache
        val trustStore: TrustStore
        val tunnelPool: DeviceTunnelPool
        val destination: PrimaryDestination
        val sharedDeviceColors: Map<String, String>
        val deviceInfoById: Map<String, CachedDeviceInfoState>
        val lanDirectPeers: List<LanPeerRecord>
        val lanRuntimeById: Map<String, LanPeerRuntimeState>
        val lanRelayedByHost: Map<String, List<LanRelayedPeerEntry>>
        val cloudRelayedByHost: Map<String, List<LanRelayedPeerEntry>>

        // LAN hooks
        fun isLanDirectDevice(deviceId: String): Boolean
        fun isLanDevice(deviceId: String): Boolean
        fun onUpdateLanReconciledSnapshot(
            relayedPeers: List<LanRelayedPeerEntry>,
            routeSnapshot: Map<String, LanDeviceRoute>,
        )
        fun onPruneStaleCloudRelayedHosts(nextCloudIds: Set<String>): List<String>
        fun onRemoveCloudRelayedHost(deviceId: String): List<String>
        fun onClearCloudLanListUnsupported(deviceId: String? = null)
        suspend fun onRefreshCloudRelayedPeers(hostDeviceId: String? = null)
        fun onConnectAllLanDirectPeers(forceRefresh: Boolean)
        fun onRecoverLanPeers(prunedDeviceIds: Set<String>)
        fun onRemoveLanPeer(deviceId: String)

        // Device info / usage hooks
        fun resolveDeviceName(deviceId: String): String
        fun onSyncInfoAppearanceFromDevices(list: List<ListDevicesResponseDeviceRecord>)
        fun onRetainDeviceInfo(retainedIds: Set<String>)
        fun onRemoveDeviceInfo(deviceId: String, invalidateUsageCache: Boolean = true)
        fun onResetDeviceInfo()
        fun onClearDeviceInfoError(deviceId: String)
        fun onSetDeviceInfoError(deviceId: String, code: String, message: String)

        // Trust hooks
        fun isDevicePaired(deviceId: String): Boolean
        fun isDeviceNormalDowngraded(device: ListDevicesResponseDeviceRecord): Boolean
        fun isDeviceDowngraded(device: ListDevicesResponseDeviceRecord): Boolean
        fun onUpdateTrustNameHintAsync(deviceId: String, name: String?)
        fun onRemoveTrustRecordAsyncIfPresent(deviceId: String)
        fun onOpenSasPairingReady(deviceId: String, deviceName: String)
        fun onClearDismissedNormalFallback(deviceId: String)

        // Per-device watcher hooks
        fun onCancelAllDeviceWatchers()
        fun onStopWatchersForDevice(deviceId: String, forgetUnsupported: Boolean = false)
        fun onClearUnsupportedWatch(deviceId: String? = null)
        fun onRestartWatchersForDevice(deviceId: String)
        fun onSyncDeviceWatchers(forceRebuild: Boolean)
        fun onRefreshAllDeviceProjects()
        suspend fun onRefreshDeviceProjects(deviceId: String)

        // Sidebar / Notification / Nav / Conversation hooks
        fun onRetainSidebarDevices(retainedIds: Set<String>)
        fun onSidebarDeviceRemoved(deviceId: String)
        fun onSidebarDeviceDisconnected(deviceId: String, markOffline: Boolean)
        fun onHasLiveTunnelSlice(deviceId: String): Boolean
        fun onApplyControlPlaneSessionResult(result: MergeDeviceResult, localE2eeIds: Set<String>)
        fun onScheduleSlicePersist(deviceId: String)
        fun onSyncLiveUpdateFromMerged()
        fun onRefreshLiveUpdatesForDeviceChange()
        fun onPushDevicesToActiveWebViews()
        fun onPublishPushRuntimeSnapshot()
        fun onReplayCurrentRouteToMain()
        fun onStopConversationWatch(clearState: Boolean)
        fun onMarkActiveConversationOffline(deviceId: String)
        fun onSetActiveConversationErrorBanner(message: String?)
        fun onReconnectActiveConversation(deviceId: String, force: Boolean)
        fun onHandleConversationConnectivityRecovery(
            deviceId: String,
            sessionId: String,
            deviceTunnelPruned: Boolean,
            awayDurationMs: Long,
        )
        fun onCloseDeviceSettingsIfMatching(deviceId: String)
        fun onCloseDeviceSettingsSheet()
        fun onResetDestinationIfMatchingDevice(deviceId: String)
        fun onRemoveSharedDeviceColor(deviceId: String)
        fun onEvaluateBackgroundKeepAlive()
        fun showToast(message: String, tone: String = "default")
    }

    var cloudDevices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList())
        private set
    var devices by mutableStateOf<List<ListDevicesResponseDeviceRecord>>(emptyList())
        private set
    var devicesLoaded by mutableStateOf(false)
        private set
    var devicesError by mutableStateOf<String?>(null)
        private set
    var encryptedConnectionErrorByDevice by mutableStateOf<Map<String, String>>(emptyMap())
        private set
    var lastError by mutableStateOf<String?>(null)
    var connectivityEpoch by mutableIntStateOf(0)
        private set

    private var controlWatchJob: Job? = null
    private var devicesPersistJob: Job? = null
    private val activatedEncryptedDevices = ConcurrentHashMap.newKeySet<String>()

    // ── Unified Device Reconciliation & Access Helpers ──

    fun recomputeUnifiedDevices(notifyWebViews: Boolean) {
        val snapshot = UnifiedDeviceReconciler.reconcile(
            isSignedInCloud = host.isSignedInCloud,
            cloudDevices = cloudDevices,
            lanDirectPeers = host.lanDirectPeers,
            lanRuntimeById = host.lanRuntimeById,
            lanRelayedByHost = host.lanRelayedByHost,
            cloudRelayedByHost = host.cloudRelayedByHost,
            deviceInfoById = host.deviceInfoById,
            isDeviceAccessible = ::isDeviceAccessible,
        )
        host.onUpdateLanReconciledSnapshot(snapshot.lanRelayedPeers, snapshot.lanRouteSnapshot)

        val changed = snapshot.devices != devices
        devices = snapshot.devices
        host.tunnelPool.updateDeviceHints(snapshot.devices)
        if (host.lanOnlyMode && !host.isSignedInCloud) {
            devicesLoaded = true
        }
        if (notifyWebViews && changed) {
            host.onPushDevicesToActiveWebViews()
            host.onPublishPushRuntimeSnapshot()
            host.onRefreshLiveUpdatesForDeviceChange()
        } else if (changed) {
            host.onPublishPushRuntimeSnapshot()
        }
    }

    fun isSharedDevice(device: ListDevicesResponseDeviceRecord?): Boolean =
        DeviceSync.isSharedDevice(device)

    fun isSharedDevice(deviceId: String): Boolean =
        DeviceSync.isSharedDevice(devices.firstOrNull { it.id == deviceId })

    fun resolveDeviceColor(deviceId: String): String? {
        val dev = devices.firstOrNull { it.id == deviceId }
        return DeviceSync.resolveEffectiveDeviceColor(
            deviceId = deviceId,
            serverColor = dev?.color,
            isShared = DeviceSync.isSharedDevice(dev),
            localOverrides = host.sharedDeviceColors,
        )
    }

    fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean {
        if (device.presence != "online") return false
        if (host.isDeviceDowngraded(device)) return false
        return if (device.modeHint == "encrypted") host.isDevicePaired(device.id) else true
    }

    fun patchCloudDeviceAppearance(
        deviceId: String,
        name: String?,
        hasColor: Boolean,
        color: String?,
    ): Boolean {
        val currentDev = cloudDevices.firstOrNull { it.id == deviceId } ?: return false
        val resolvedName = name ?: currentDev.name
        val colorChanged = hasColor && DeviceSync.normalizeDeviceColor(currentDev.color) != color
        val nameChanged = currentDev.name != resolvedName
        if (!nameChanged && !colorChanged) return false
        cloudDevices = cloudDevices.map { d ->
            if (d.id != deviceId) d
            else d.copy(
                name = resolvedName,
                color = if (hasColor) color else d.color,
            )
        }
        recomputeUnifiedDevices(notifyWebViews = false)
        scheduleDevicesPersist(cloudDevices)
        return true
    }

    fun applyModeFlipFromWatch(deviceId: String, reportedMode: String) {
        val latestDev = cloudDevices.firstOrNull { it.id == deviceId } ?: return
        if (latestDev.modeHint != reportedMode) {
            applyDeviceUpsert(latestDev.copy(modeHint = reportedMode))
        }
    }

    fun activateEncryptedDevice(deviceId: String) {
        if (host.isDevicePaired(deviceId)) {
            activatedEncryptedDevices.add(deviceId)
        }
    }

    fun markEncryptedDeviceActivated(deviceId: String) {
        activatedEncryptedDevices.add(deviceId)
    }

    fun removeEncryptedDeviceActivated(deviceId: String) {
        activatedEncryptedDevices.remove(deviceId)
    }

    fun addActivatedEncryptedDevices(ids: Collection<String>) {
        activatedEncryptedDevices.addAll(ids)
    }

    fun clearEncryptedError(deviceId: String) {
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
    }

    fun setEncryptedError(deviceId: String, message: String) {
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (deviceId to message)
    }

    // ── Account / Lifecycle Resets ──

    fun resetForSignedOut() {
        devicesPersistJob?.cancel()
        devicesPersistJob = null
        controlWatchJob?.cancel()
        controlWatchJob = null
        host.onCancelAllDeviceWatchers()
        host.onClearUnsupportedWatch(null)
        cloudDevices = emptyList()
        devicesLoaded = false
        devicesError = null
        host.onResetDeviceInfo()
        encryptedConnectionErrorByDevice = emptyMap()
        activatedEncryptedDevices.clear()
    }

    fun resetForSignedIn() {
        devicesPersistJob?.cancel()
        devicesPersistJob = null
        controlWatchJob?.cancel()
        controlWatchJob = null
        host.onCancelAllDeviceWatchers()
        host.onClearUnsupportedWatch(null)
        host.onResetDeviceInfo()
        encryptedConnectionErrorByDevice = emptyMap()
        activatedEncryptedDevices.clear()
    }

    fun setDevicesLoadedForLanOnly() {
        devicesLoaded = true
        devicesError = null
    }

    fun hydrateCachedCloudDevicesIfUnloaded(cachedDevices: List<ListDevicesResponseDeviceRecord>): Boolean {
        if (cachedDevices.isEmpty() || devicesLoaded || cloudDevices.isNotEmpty()) return false
        cloudDevices = cachedDevices
        recomputeUnifiedDevices(notifyWebViews = false)
        return true
    }

    fun stopControlWatch() {
        controlWatchJob?.cancel()
        controlWatchJob = null
    }

    // ── Control Plane Sync (`watch_devices`) & Lifecycle Transitions ──

    fun startControlPlaneSync() {
        controlWatchJob?.cancel()
        controlWatchJob = scope.launch {
            var attempt = 0
            while (isActive && auth.isSignedIn) {
                try {
                    control.watchDevices().collect { ev ->
                        attempt = 0
                        lastError = null
                        devicesError = null
                        devicesLoaded = true
                        applyDeviceEvent(ev)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (err: Throwable) {
                    val msg = UiErrorFormatter.formatUserMessage(err, "无法连接到服务器")
                    lastError = msg
                    devicesError = msg
                    delay((1_500L shl attempt.coerceAtMost(4)).coerceAtMost(20_000L))
                    attempt += 1
                }
            }
        }
        scope.launch { refreshAllSessions() }
    }

    private fun applyDeviceEvent(ev: WatchDevicesEvent) {
        when (ev.type) {
            "snapshot" -> applyDevicesSnapshot(ev.devices.orEmpty())
            "upsert" -> ev.device?.let(::applyDeviceUpsert)
            "remove" -> ev.deviceId?.let(::applyDeviceRemoved)
            else -> return
        }
    }

    private fun applyDevicesSnapshot(nextList: List<ListDevicesResponseDeviceRecord>) {
        val prevById = cloudDevices.associateBy { it.id }
        val nextCloudIds = nextList.map { it.id }.toSet()

        for (oldId in prevById.keys) {
            if (oldId !in nextCloudIds && !host.isLanDevice(oldId)) {
                cleanupRemovedDevice(oldId)
            }
        }
        val stalePeerIds = host.onPruneStaleCloudRelayedHosts(nextCloudIds)
        for (pid in stalePeerIds) {
            if (pid !in nextCloudIds && !host.isLanDirectDevice(pid)) {
                cleanupRemovedDevice(pid)
            }
        }

        cloudDevices = nextList
        recomputeUnifiedDevices(notifyWebViews = false)
        scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(nextList)

        if (prevById.isNotEmpty()) {
            for (dev in nextList) {
                applyDeviceTransition(prevById[dev.id], dev, skipNormalRefresh = true)
            }
        }
        val retainedIds = devices.map { it.id }.toSet()
        var nextErrMap = encryptedConnectionErrorByDevice.filterKeys { it in retainedIds }
        for (dev in nextList) {
            if (host.isDeviceNormalDowngraded(dev)) {
                nextErrMap = nextErrMap + (dev.id to AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
            }
        }

        host.onRetainSidebarDevices(retainedIds)
        host.onRetainDeviceInfo(retainedIds)
        encryptedConnectionErrorByDevice = nextErrMap

        host.onSyncDeviceWatchers(false)
        host.onRefreshAllDeviceProjects()
        scope.launch { host.onRefreshCloudRelayedPeers(null) }
        host.onPushDevicesToActiveWebViews()
        host.onRefreshLiveUpdatesForDeviceChange()
    }

    fun applyDeviceUpsert(nextDev: ListDevicesResponseDeviceRecord) {
        val prevDev = cloudDevices.firstOrNull { it.id == nextDev.id }
        val nextList = if (prevDev != null) {
            cloudDevices.map { if (it.id == nextDev.id) nextDev else it }
        } else {
            cloudDevices + nextDev
        }
        cloudDevices = nextList
        recomputeUnifiedDevices(notifyWebViews = false)
        scheduleDevicesPersist(nextList)
        syncTrustHintsAndAppearance(listOf(nextDev))

        val transition = applyDeviceTransition(prevDev, nextDev, skipNormalRefresh = false)
        if (!DeviceSync.isSharedDevice(nextDev) && nextDev.presence == "online" && isDeviceAccessible(nextDev)) {
            if (prevDev == null || prevDev.presence != "online" || transition.shouldAutoReconnectEncrypted || transition.shouldRefreshNormalOnline) {
                host.onClearCloudLanListUnsupported(nextDev.id)
                scope.launch { host.onRefreshCloudRelayedPeers(nextDev.id) }
            }
        }
        host.onSyncDeviceWatchers(false)
        if (transition.appearanceChanged ||
            prevDev == null ||
            prevDev.presence != nextDev.presence ||
            prevDev.modeHint != nextDev.modeHint ||
            prevDev.ownership != nextDev.ownership ||
            prevDev.ownerDisplayName != nextDev.ownerDisplayName
        ) {
            host.onPushDevicesToActiveWebViews()
            host.onRefreshLiveUpdatesForDeviceChange()
        }
    }

    fun applyDeviceRemoved(deviceId: String) {
        val orphanedRelayedIds = host.onRemoveCloudRelayedHost(deviceId)
        cleanupRemovedDevice(deviceId)
        cloudDevices = cloudDevices.filterNot { it.id == deviceId }
        recomputeUnifiedDevices(notifyWebViews = false)
        scheduleDevicesPersist(cloudDevices)
        val remainingIds = devices.map { it.id }.toSet()
        for (pid in orphanedRelayedIds) {
            if (pid !in remainingIds) {
                cleanupRemovedDevice(pid)
            }
        }
        host.onPushDevicesToActiveWebViews()
        host.onRefreshLiveUpdatesForDeviceChange()
    }

    fun cleanupRemovedDevice(deviceId: String) {
        host.onStopWatchersForDevice(deviceId, forgetUnsupported = true)
        host.tunnelPool.removeDeviceHints(deviceId)
        scope.launch { host.tunnelPool.invalidate(deviceId) }
        host.onRemoveTrustRecordAsyncIfPresent(deviceId)
        host.onRemoveSharedDeviceColor(deviceId)
        host.onRemoveDeviceInfo(deviceId, invalidateUsageCache = true)
        host.onSidebarDeviceRemoved(deviceId)
        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - deviceId
        activatedEncryptedDevices.remove(deviceId)
        host.onCloseDeviceSettingsIfMatching(deviceId)
        host.onResetDestinationIfMatchingDevice(deviceId)
    }

    fun cleanupLocalTrustDeviceState(deviceId: String) {
        host.onStopWatchersForDevice(deviceId, forgetUnsupported = true)
        host.onRemoveDeviceInfo(deviceId, invalidateUsageCache = true)
        host.onSidebarDeviceRemoved(deviceId)
        val conv = host.destination as? PrimaryDestination.Conversation
        if (conv?.deviceId == deviceId) {
            host.onStopConversationWatch(true)
            host.onSetActiveConversationErrorBanner(null)
        }
    }

    private fun syncTrustHintsAndAppearance(list: List<ListDevicesResponseDeviceRecord>) {
        for (dev in list) {
            host.onUpdateTrustNameHintAsync(dev.id, dev.name)
        }
        host.onSyncInfoAppearanceFromDevices(list)
    }

    private fun applyDeviceTransition(
        prevDev: ListDevicesResponseDeviceRecord?,
        nextDev: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Boolean,
    ): DeviceUpsertTransition {
        val id = nextDev.id
        val hasTrust = host.isDevicePaired(id)
        val isActivatedEncrypted = hasTrust && (id in activatedEncryptedDevices)
        val transition = DeviceSync.classifyDeviceUpsertTransition(
            prev = prevDev,
            next = nextDev,
            hasTrust = hasTrust,
            isActivatedEncrypted = isActivatedEncrypted,
        )

        if (transition.wentOffline) {
            host.onStopWatchersForDevice(id, forgetUnsupported = false)
            scope.launch { host.tunnelPool.invalidate(id) }
            host.onSidebarDeviceDisconnected(id, markOffline = true)
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            host.onClearDeviceInfoError(id)
            host.onMarkActiveConversationOffline(id)
        }

        if (transition.switchedToEncryptedUnpaired) {
            // E2EE zero-plaintext-residue redline: close tunnel and purge all cached plaintext data.
            host.onStopWatchersForDevice(id, forgetUnsupported = false)
            scope.launch { host.tunnelPool.invalidate(id) }
            host.onRemoveDeviceInfo(id, invalidateUsageCache = false)
            host.onSidebarDeviceRemoved(id)
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            val conv = host.destination as? PrimaryDestination.Conversation
            if (conv?.deviceId == id) {
                host.onStopConversationWatch(true)
                host.onOpenSasPairingReady(id, host.resolveDeviceName(id))
            }
            val openDev = host.destination as? PrimaryDestination.Device
            if (openDev?.deviceId == id) {
                host.onReplayCurrentRouteToMain()
            }
        }

        if (transition.switchedToNormal) {
            host.onStopWatchersForDevice(id, forgetUnsupported = false)
            scope.launch { host.tunnelPool.invalidate(id) }
            host.onSidebarDeviceDisconnected(id, markOffline = false)
            if (hasTrust) {
                // Anti-downgrade invariant: NEVER silently downgrade a pinned E2EE device to plaintext!
                host.onClearDismissedNormalFallback(id)
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (id to AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
                host.onSetDeviceInfoError(id, PairingErrorCode.E2E_REQUIRED_LOCALLY.wire, AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
                val conv = host.destination as? PrimaryDestination.Conversation
                if (conv?.deviceId == id) {
                    host.onStopConversationWatch(false)
                    host.onSetActiveConversationErrorBanner(AppState.NORMAL_DOWNGRADE_BLOCKED_MSG)
                }
                val openDev = host.destination as? PrimaryDestination.Device
                if (openDev?.deviceId == id) {
                    host.onReplayCurrentRouteToMain()
                }
            } else {
                encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
                host.onClearDeviceInfoError(id)
            }
        }

        if (transition.shouldAutoReconnectEncrypted) {
            host.onClearUnsupportedWatch(id)
            encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice - id
            host.onClearDeviceInfoError(id)
            scope.launch {
                val ok = try {
                    host.tunnelPool.tunnel(id, forceRefresh = true)
                    true
                } catch (e: CancellationException) {
                    throw e
                } catch (err: PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (id to err.message)
                    }
                    false
                } catch (err: Throwable) {
                    encryptedConnectionErrorByDevice = encryptedConnectionErrorByDevice + (id to (err.message ?: "重连加密设备失败"))
                    false
                }
                if (ok) {
                    host.onRefreshDeviceProjects(id)
                    host.onRestartWatchersForDevice(id)
                    host.onReconnectActiveConversation(id, false)
                }
            }
        }

        if (transition.shouldRefreshNormalOnline && !skipNormalRefresh) {
            host.onClearUnsupportedWatch(id)
            host.onClearDeviceInfoError(id)
            scope.launch {
                host.onRefreshDeviceProjects(id)
                host.onRestartWatchersForDevice(id)
                host.onReconnectActiveConversation(id, false)
            }
        }

        return transition
    }

    // ── Device Deletion, Refresh & Connectivity Recovery ──

    suspend fun deleteDevice(deviceId: String) {
        if (host.isLanDirectDevice(deviceId)) {
            host.onRemoveLanPeer(deviceId)
            return
        }
        val name = host.resolveDeviceName(deviceId)
        val ok = control.deleteDevice(deviceId)
        if (!ok) {
            throw IllegalStateException("登出设备失败，请稍后重试")
        }
        applyDeviceRemoved(deviceId)
        host.onCloseDeviceSettingsSheet()
        host.showToast("已在「$name」上登出。", "success")
    }

    private fun scheduleDevicesPersist(snapshot: List<ListDevicesResponseDeviceRecord>) {
        val targetCache = host.cache
        devicesPersistJob?.cancel()
        devicesPersistJob = scope.launch {
            delay(DEVICES_PERSIST_DEBOUNCE_MS)
            withContext(Dispatchers.IO) { targetCache.saveDevices(snapshot) }
        }
    }

    fun refreshNow() {
        if (host.isDebugDemoActive) return
        scope.launch {
            if (host.isSignedInCloud) {
                host.onClearCloudLanListUnsupported(null)
                runCatching {
                    val list = control.listDevices()
                    devicesLoaded = true
                    devicesError = null
                    applyDevicesSnapshot(list)
                    refreshAllSessions()
                }.onFailure { err ->
                    if (err is CancellationException) throw err
                    devicesError = UiErrorFormatter.formatUserMessage(err, "刷新设备失败")
                }
            } else {
                devicesLoaded = true
                devicesError = null
                recomputeUnifiedDevices(notifyWebViews = true)
            }
            host.onConnectAllLanDirectPeers(true)
        }
    }

    suspend fun refreshAllSessions() {
        if (host.isSignedInCloud) {
            val localE2ee = host.trustStore.localE2eeDeviceIds()
            try {
                val results = control.listSessionsOnce()
                for (r in results) {
                    if (host.onHasLiveTunnelSlice(r.deviceId) && !(r.deviceId in localE2ee && r.status == "ok")) continue
                    val payload = r.value?.let { v ->
                        DeviceSessionSlicePayload(
                            projects = v.projects.orEmpty(),
                            sessions = v.sessions.orEmpty().map { s ->
                                MergedSessionSummary(
                                    id = s.id,
                                    title = s.title,
                                    agent = s.agent,
                                    deviceId = s.deviceId,
                                    cwd = s.cwd,
                                    state = s.state,
                                    unread = s.unread == true,
                                    pinned = s.pinned == true,
                                    updatedAt = s.updatedAt,
                                )
                            },
                        )
                    }
                    val merged = MergeDeviceResult(
                        deviceId = r.deviceId,
                        status = r.status,
                        value = payload,
                        error = r.error?.let { MergeDeviceError(it.code, it.message) },
                    )
                    host.onApplyControlPlaneSessionResult(merged, localE2ee)
                    if (r.status == "ok" && payload != null && r.deviceId !in localE2ee) {
                        host.onScheduleSlicePersist(r.deviceId)
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                Log.w(TAG, "Control plane listSessionsOnce failed: ${err.message}")
            }
        }

        host.onSyncDeviceWatchers(false)
        host.onRefreshAllDeviceProjects()
        host.onSyncLiveUpdateFromMerged()
    }

    suspend fun recoverConnections(forceWatcherRestart: Boolean, awayDurationMs: Long) {
        val (alive, pruned) = coroutineScope {
            val controlTask = async { if (host.isSignedInCloud) control.checkConnection(4_000L) else true }
            val tunnelsTask = async { host.tunnelPool.checkAllConnections(4_000L) }
            controlTask.await() to tunnelsTask.await()
        }
        if (host.isSignedInCloud && (!alive || controlWatchJob?.isActive != true || devicesError != null)) {
            startControlPlaneSync()
        } else {
            if (host.isSignedInCloud && pruned.isNotEmpty()) {
                scope.launch { refreshAllSessions() }
            }
            host.onSyncDeviceWatchers(forceWatcherRestart || pruned.isNotEmpty())
            host.onRefreshAllDeviceProjects()
        }
        host.onRecoverLanPeers(pruned)
        val current = host.destination
        if (current is PrimaryDestination.Conversation) {
            host.onHandleConversationConnectivityRecovery(
                deviceId = current.deviceId,
                sessionId = current.sessionId,
                deviceTunnelPruned = current.deviceId in pruned,
                awayDurationMs = awayDurationMs,
            )
        }
        connectivityEpoch += 1
        host.onEvaluateBackgroundKeepAlive()
    }

    // ── Debug Demo Fixtures Support ──

    internal fun applyDebugDemoDevices(
        nextCloudDevices: List<ListDevicesResponseDeviceRecord>,
        nextUnifiedDevices: List<ListDevicesResponseDeviceRecord>? = null,
        loaded: Boolean = true,
    ) {
        devicesLoaded = loaded
        cloudDevices = nextCloudDevices
        if (nextUnifiedDevices != null) {
            devices = nextUnifiedDevices
        }
    }

    internal fun replaceDevicesForDebugDemo(next: List<ListDevicesResponseDeviceRecord>) {
        devices = next
    }

    companion object {
        private const val TAG = "AAv3Devices"
        private const val DEVICES_PERSIST_DEBOUNCE_MS = 250L
    }
}
