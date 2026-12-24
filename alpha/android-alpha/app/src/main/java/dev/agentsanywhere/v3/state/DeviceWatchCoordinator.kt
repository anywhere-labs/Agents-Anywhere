package dev.agentsanywhere.v3.state

import android.util.Log
import androidx.compose.runtime.Stable
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceWatchEventDeviceInfo
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.WatchApplyResult
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.sync.DeviceSync
import dev.agentsanywhere.v3.core.sync.ProjectRefreshToken
import dev.agentsanywhere.v3.core.sync.ProjectWatchToken
import io.github.t4wefan.meshcall.PermissionDeniedException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns per-device live MeshCall watch loops (`aap.v1.Sessions/watch_sessions`,
 * `aa.v3.Device/watch`, `aa.v3.Agents/watch`) and per-device project/info refreshes.
 */
@Stable
class DeviceWatchCoordinator(
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val isSignedInCloud: Boolean
        val canEnterWorkspace: Boolean
        val isAppForegrounded: Boolean
        val shouldKeepSessionWatchersAlive: Boolean
        val tunnelPool: DeviceTunnelPool
        val devices: List<ListDevicesResponseDeviceRecord>
        fun isDeviceAccessible(device: ListDevicesResponseDeviceRecord): Boolean
        fun isLanDirectDevice(deviceId: String): Boolean
        fun isLanDevice(deviceId: String): Boolean
        fun isSharedDevice(deviceId: String): Boolean
        fun onMarkEncryptedDeviceActivated(deviceId: String)
        fun onClearEncryptedError(deviceId: String)
        fun onSetEncryptedError(deviceId: String, message: String)
        fun onSetDeviceInfoError(deviceId: String, code: String, message: String)
        fun onBumpPairedClientsRevision(deviceId: String)
        fun onApplyLiveDeviceInfo(deviceId: String, info: DeviceWatchEventDeviceInfo)
        fun onApplyRefreshedDeviceInfo(deviceId: String, info: DeviceInfo)
        fun onUpdateAgentUsageCapabilities(deviceId: String, agents: List<AgentsListResponseAgentInfo>)
        fun onSyncDeviceInfoAgents(deviceId: String, agents: List<AgentsListResponseAgentInfo>)
        fun onObserveWatchSessionNotification(deviceId: String, ev: AapSessionsWatchEvent)
        fun onApplyWatchSessionsEvent(deviceId: String, ev: AapSessionsWatchEvent): WatchApplyResult
        fun onScheduleSlicePersist(deviceId: String)
        fun onSyncLiveUpdateFromMerged()
        fun onBeginProjectWatchStream(deviceId: String): ProjectWatchToken
        fun onIsCurrentProjectWatchLifecycle(token: ProjectWatchToken): Boolean
        fun onApplyProjectWatchSnapshot(token: ProjectWatchToken, mapped: List<SidebarProjectInput>)
        fun onApplyProjectWatchProjectsUpdated(token: ProjectWatchToken, mapped: List<SidebarProjectInput>)
        fun onBeginProjectRefresh(deviceId: String): ProjectRefreshToken
        fun onCommitProjectRefresh(token: ProjectRefreshToken, mapped: List<SidebarProjectInput>)
        fun onIsCurrentProjectRefreshLifecycle(token: ProjectRefreshToken): Boolean
        suspend fun onRefreshLanJumpPeers(hostDeviceId: String)
        suspend fun onRefreshCloudRelayedPeers(hostDeviceId: String)
    }

    private val deviceSessionWatchers = ConcurrentHashMap<String, Job>()
    private val deviceWatchers = ConcurrentHashMap<String, Job>()
    private val deviceWatchUnsupported = ConcurrentHashMap.newKeySet<String>()

    fun cancelAllDeviceWatchers() {
        stopSessionWatchersOnly()
        stopDeviceWatchersOnly()
    }

    fun stopSessionWatchersOnly() {
        val sessionJobs = deviceSessionWatchers.values.toList()
        deviceSessionWatchers.clear()
        sessionJobs.forEach { it.cancel() }
    }

    fun stopDeviceWatchersOnly() {
        val devJobs = deviceWatchers.values.toList()
        deviceWatchers.clear()
        devJobs.forEach { it.cancel() }
    }

    fun stopWatchersForDevice(deviceId: String, forgetUnsupported: Boolean = false) {
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceWatchers.remove(deviceId)?.cancel()
        if (forgetUnsupported) {
            deviceWatchUnsupported.remove(deviceId)
        }
    }

    fun clearUnsupportedWatch(deviceId: String? = null) {
        if (deviceId == null) deviceWatchUnsupported.clear()
        else deviceWatchUnsupported.remove(deviceId)
    }

    fun restartWatchersForDevice(deviceId: String) {
        if (host.isDebugDemoActive || !host.shouldKeepSessionWatchersAlive) return
        val dev = host.devices.firstOrNull { it.id == deviceId } ?: return
        if (!host.isDeviceAccessible(dev)) return
        deviceSessionWatchers.remove(deviceId)?.cancel()
        deviceSessionWatchers[deviceId] = scope.launch { runDeviceSessionsWatchLoop(deviceId) }
        if (host.isAppForegrounded) {
            deviceWatchers.remove(deviceId)?.cancel()
            if (deviceId !in deviceWatchUnsupported) {
                deviceWatchers[deviceId] = scope.launch { runDeviceWatchLoop(deviceId) }
            }
        }
    }

    fun syncDeviceWatchers(forceRebuild: Boolean) {
        if (host.isDebugDemoActive || !host.shouldKeepSessionWatchersAlive) return
        val desired = host.devices.filter(host::isDeviceAccessible).map { it.id }.toSet()
        for (existingId in deviceSessionWatchers.keys.toList()) {
            if (forceRebuild || existingId !in desired) {
                deviceSessionWatchers.remove(existingId)?.cancel()
            }
        }
        for (existingId in deviceWatchers.keys.toList()) {
            if (!host.isAppForegrounded || forceRebuild || existingId !in desired) {
                deviceWatchers.remove(existingId)?.cancel()
            }
        }
        for (deviceId in desired) {
            if (deviceSessionWatchers[deviceId]?.isActive != true) {
                deviceSessionWatchers[deviceId] = scope.launch {
                    runDeviceSessionsWatchLoop(deviceId)
                }
            }
            if (host.isAppForegrounded && deviceId !in deviceWatchUnsupported && deviceWatchers[deviceId]?.isActive != true) {
                deviceWatchers[deviceId] = scope.launch {
                    runDeviceWatchLoop(deviceId)
                }
            }
        }
    }

    private suspend fun runDeviceSessionsWatchLoop(deviceId: String) {
        var attempt = 0
        while (scope.isActive && host.canEnterWorkspace && host.shouldKeepSessionWatchersAlive) {
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev == null || !host.isDeviceAccessible(dev)) return
            val streamStartedAt = System.currentTimeMillis()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = host.tunnelPool.openAapSessionsWatchStream(deviceId, summaryOnly = true)
                tunnelId = openedTunnelId
                if (dev.modeHint == "encrypted") {
                    host.onMarkEncryptedDeviceActivated(deviceId)
                    host.onClearEncryptedError(deviceId)
                }
                flow.collect { ev ->
                    if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                        attempt = 0
                    }
                    host.onObserveWatchSessionNotification(deviceId, ev)
                    val res = host.onApplyWatchSessionsEvent(deviceId, ev)
                    if (res.changed) {
                        host.onScheduleSlicePersist(deviceId)
                        host.onSyncLiveUpdateFromMerged()
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (DeviceSync.isMethodNotFoundError(err)) return
                if (err is PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        host.onSetEncryptedError(deviceId, err.message)
                    }
                    return
                }
                if (err is PermissionDeniedException) return
                Log.w(TAG, "watch_sessions($deviceId) dropped: ${err.message}")
                tunnelId?.let { host.tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !host.canEnterWorkspace || !host.shouldKeepSessionWatchersAlive) return
            if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                attempt = 0
            }
            delay((2_000L shl attempt.coerceAtMost(4)).coerceAtMost(30_000L))
            attempt += 1
        }
    }

    /**
     * Live `aa.v3.Device/watch` stream per accessible online device (PR #1046).
     */
    private suspend fun runDeviceWatchLoop(deviceId: String) {
        var attempt = 0
        while (scope.isActive && host.canEnterWorkspace && host.isAppForegrounded) {
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev == null || !host.isDeviceAccessible(dev)) return
            val streamStartedAt = System.currentTimeMillis()
            var tunnelId: String? = null
            val watchToken = host.onBeginProjectWatchStream(deviceId)
            try {
                val (openedTunnelId, flow) = host.tunnelPool.openDeviceWatchStream(deviceId)
                tunnelId = openedTunnelId
                if (dev.modeHint == "encrypted") {
                    host.onMarkEncryptedDeviceActivated(deviceId)
                    host.onClearEncryptedError(deviceId)
                }
                flow.collect { ev ->
                    if (!host.onIsCurrentProjectWatchLifecycle(watchToken)) return@collect
                    if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                        attempt = 0
                    }
                    when (ev.type) {
                        "snapshot", "projects_updated" -> {
                            ev.projects?.let { list ->
                                val mapped = list.map(SidebarProjectInput::fromRecord)
                                if (ev.type == "snapshot") {
                                    host.onApplyProjectWatchSnapshot(watchToken, mapped)
                                } else {
                                    host.onApplyProjectWatchProjectsUpdated(watchToken, mapped)
                                }
                            }
                            if (ev.type == "snapshot") {
                                ev.info?.let { host.onApplyLiveDeviceInfo(deviceId, it) }
                                if (host.isSignedInCloud && !host.isLanDevice(deviceId) && !host.isSharedDevice(deviceId)) {
                                    scope.launch { host.onRefreshCloudRelayedPeers(deviceId) }
                                }
                            }
                        }
                        "settings_updated" -> {
                            ev.info?.let { host.onApplyLiveDeviceInfo(deviceId, it) }
                            if (host.isLanDirectDevice(deviceId)) {
                                scope.launch { host.onRefreshLanJumpPeers(deviceId) }
                            } else if (host.isSignedInCloud && !host.isLanDevice(deviceId) && !host.isSharedDevice(deviceId)) {
                                scope.launch { host.onRefreshCloudRelayedPeers(deviceId) }
                            }
                        }
                        "paired_clients_updated" -> {
                            host.onBumpPairedClientsRevision(deviceId)
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (DeviceSync.isMethodNotFoundError(err)) {
                    deviceWatchUnsupported.add(deviceId)
                    Log.i(TAG, "Device/watch($deviceId) not supported by older Connector; using fallback polling")
                    return
                }
                if (err is PairingException) {
                    if (err.code != PairingErrorCode.TUNNEL_REVOKED) {
                        host.onSetDeviceInfoError(deviceId, err.code.wire, err.message)
                        host.onSetEncryptedError(deviceId, err.message)
                    }
                    return
                }
                if (err is PermissionDeniedException) return
                Log.w(TAG, "Device/watch($deviceId) dropped: ${err.message}")
                tunnelId?.let { host.tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !host.canEnterWorkspace || !host.isAppForegrounded) return
            if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                attempt = 0
            }
            delay((1_000L shl attempt.coerceAtMost(4)).coerceAtMost(30_000L))
            attempt += 1
        }
    }

    /**
     * Subscribes to `aa.v3.Agents/watch` for [deviceId] (used by `NewSessionScreen` for live available agents).
     * Gracefully exits on older Connectors returning `method_not_found`.
     */
    suspend fun watchAgentsForDevice(
        deviceId: String,
        onAgentsUpdated: (List<AgentsListResponseAgentInfo>) -> Unit,
    ) {
        var attempt = 0
        val byId = LinkedHashMap<String, AgentsListResponseAgentInfo>()
        while (scope.isActive && host.canEnterWorkspace && host.isAppForegrounded) {
            val dev = host.devices.firstOrNull { it.id == deviceId }
            if (dev == null || !host.isDeviceAccessible(dev)) return
            val streamStartedAt = System.currentTimeMillis()
            var tunnelId: String? = null
            try {
                val (openedTunnelId, flow) = host.tunnelPool.openAgentsWatchStream(deviceId)
                tunnelId = openedTunnelId
                flow.collect { ev ->
                    if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                        attempt = 0
                    }
                    val updated = DeviceSync.applyAgentsWatchEvent(byId, ev)
                    byId.clear()
                    byId.putAll(updated)
                    val list = byId.values.toList()
                    host.onUpdateAgentUsageCapabilities(deviceId, list)
                    host.onSyncDeviceInfoAgents(deviceId, list)
                    onAgentsUpdated(list)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (DeviceSync.isMethodNotFoundError(err) || err is PairingException || err is PermissionDeniedException) {
                    return
                }
                tunnelId?.let { host.tunnelPool.invalidate(deviceId, ifMatching = it) }
            }
            if (!scope.isActive || !host.canEnterWorkspace || !host.isAppForegrounded) return
            if (System.currentTimeMillis() - streamStartedAt >= HEALTHY_WATCH_RESET_MS) {
                attempt = 0
            }
            delay((2_000L shl attempt.coerceAtMost(3)).coerceAtMost(15_000L))
            attempt += 1
        }
    }

    fun refreshAllDeviceProjects() {
        for (dev in host.devices) {
            if (host.isDeviceAccessible(dev)) {
                scope.launch { refreshDeviceProjects(dev.id) }
            }
        }
    }

    suspend fun refreshDeviceProjects(deviceId: String) {
        if (host.isDebugDemoActive) return
        val refreshToken = host.onBeginProjectRefresh(deviceId)
        runCatching {
            val resp = host.tunnelPool.withDeviceClient(deviceId) { it.listProjects(includeArchived = true) }
            host.onCommitProjectRefresh(refreshToken, resp.projects.map(SidebarProjectInput::fromRecord))
            val info = runCatching { host.tunnelPool.withDeviceClient(deviceId) { it.info() } }.getOrNull()
            if (info != null && host.onIsCurrentProjectRefreshLifecycle(refreshToken)) {
                host.onApplyRefreshedDeviceInfo(deviceId, info)
            }
        }
    }

    companion object {
        private const val TAG = "AAv3DevWatch"
        private const val HEALTHY_WATCH_RESET_MS = 10_000L
    }
}
