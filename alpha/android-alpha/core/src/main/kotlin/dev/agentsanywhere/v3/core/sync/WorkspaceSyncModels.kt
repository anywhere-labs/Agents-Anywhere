/*
 * Pure immutable models, typed business events, and injectable transport contract for
 * `WorkspaceSyncEngine` (1:1 symmetric with iOS `AAClientCore/Sync/WorkspaceSyncModels.swift`).
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.AgentIconEntry
import dev.agentsanywhere.v3.core.generated.AgentsEvent
import dev.agentsanywhere.v3.core.generated.AgentsListResponseAgentInfo
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.generated.DeviceInfo
import dev.agentsanywhere.v3.core.generated.DeviceSettings
import dev.agentsanywhere.v3.core.generated.DeviceWatchEvent
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.ListSessionsOnceResponseDeviceSessionResult
import dev.agentsanywhere.v3.core.generated.ProjectRecord
import dev.agentsanywhere.v3.core.generated.ProjectsListResponse
import dev.agentsanywhere.v3.core.generated.WatchDevicesEvent
import dev.agentsanywhere.v3.core.generated.WorkbenchSessionMeta
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.mesh.ControlPlaneClient
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.mesh.ScopedMeshCallRpc
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.topology.DeviceTopologyService
import dev.agentsanywhere.v3.core.topology.LanTopologyEngine
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject

/** Authoritative immutable snapshot emitted by [WorkspaceSyncEngine] via `ScopedSnapshotHub`. */
public data class WorkspaceSyncSnapshot(
    public val mergeState: SessionMergeState = SessionMerge.createState(),
    public val projectsByDevice: Map<String, List<SidebarProjectInput>> = emptyMap(),
    public val sortModeByDevice: Map<String, SessionSortMode> = emptyMap(),
    public val deviceInfoById: Map<String, CachedDeviceInfoState> = emptyMap(),
    public val deviceUsageSupportedAgents: Map<String, Set<String>> = emptyMap(),
    public val deviceAgentMetadataLoaded: Set<String> = emptySet(),
    public val encryptedConnectionErrorByDevice: Map<String, String> = emptyMap(),
    public val devicesLoaded: Boolean = false,
    public val devicesError: String? = null,
    public val lastError: String? = null,
    public val revision: Long = 0L,
) {
    public val mergedSessions: List<MergedSessionSummary>
        get() = SessionMerge.mergedSessions(mergeState)
}

/** Optional undo payload attached to [WorkspaceSyncEvent.MutationToast]. */
public sealed interface WorkspaceSyncUndoAction {
    public data class RestoreProject(
        public val deviceId: String,
        public val projectId: String,
        public val restorePinned: Boolean,
        public val lifecycle: ProjectDeviceLifecycleToken,
    ) : WorkspaceSyncUndoAction

    public data class RestoreSession(
        public val deviceId: String,
        public val sessionId: String,
        public val restorePinned: Boolean,
        public val lifecycle: ProjectDeviceLifecycleToken,
    ) : WorkspaceSyncUndoAction
}

/** Typed business events emitted by [WorkspaceSyncEngine] so shells subscribe without reverse Host callbacks. */
public sealed interface WorkspaceSyncEvent {
    public data class ControlDevicesEvent(public val event: WatchDevicesEvent) : WorkspaceSyncEvent
    public data class ControlDevicesSnapshot(public val devices: List<ListDevicesResponseDeviceRecord>) : WorkspaceSyncEvent
    public data class DeviceModeHintFlipped(public val device: ListDevicesResponseDeviceRecord) : WorkspaceSyncEvent
    public data class SessionWatchEventReceived(
        public val deviceId: String,
        public val event: AapSessionsWatchEvent,
        public val stateChanged: Boolean,
    ) : WorkspaceSyncEvent
    public data object LiveUpdateSyncRequested : WorkspaceSyncEvent
    public data class DeviceAppearanceChanged(
        public val deviceId: String,
        public val name: String?,
        public val notifyWebViews: Boolean = true,
    ) : WorkspaceSyncEvent
    public data class ActiveConversationClosed(
        public val deviceId: String,
        public val sessionId: String,
    ) : WorkspaceSyncEvent
    public data class MutationToast(
        public val message: String,
        public val tone: String = "default",
        public val undoAction: WorkspaceSyncUndoAction? = null,
    ) : WorkspaceSyncEvent
    public data class RelayedPeersRefreshRequested(
        public val hostDeviceId: String,
        public val isLanDirect: Boolean,
    ) : WorkspaceSyncEvent
    public data class EncryptedDeviceActivated(public val deviceId: String) : WorkspaceSyncEvent
}

/** Pure Core transport contract consumed by [WorkspaceSyncEngine] (backed by `AppKernel` in production, faked in tests). */
public interface WorkspaceSyncTransport {
    public fun watchControlDevices(): Flow<WatchDevicesEvent>
    public suspend fun listControlDevices(): List<ListDevicesResponseDeviceRecord>
    public suspend fun listControlSessionsOnce(): List<ListSessionsOnceResponseDeviceSessionResult>
    public suspend fun renameControlDevice(deviceId: String, name: String)
    public suspend fun setControlDeviceColor(deviceId: String, color: String?)

    public suspend fun openAapSessionsWatchStream(deviceId: String): Pair<String, Flow<AapSessionsWatchEvent>>
    public suspend fun openDeviceWatchStream(deviceId: String): Pair<String?, Flow<DeviceWatchEvent>>
    public suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>>
    public suspend fun invalidateTunnel(deviceId: String, ifMatching: String?)

    public suspend fun invokeDeviceUpdateSettings(deviceId: String, payload: JsonObject)
    public suspend fun fetchDeviceInfo(deviceId: String): DeviceInfo
    public suspend fun updateDeviceSortMode(deviceId: String, sortMode: String): DeviceSettings
    public suspend fun updateDeviceTelemetrySetting(deviceId: String, enabled: Boolean): DeviceSettings
    public suspend fun listDeviceProjects(deviceId: String): ProjectsListResponse
    public suspend fun listDeviceAgents(deviceId: String): List<AgentsListResponseAgentInfo>
    public suspend fun getAgentIcons(deviceId: String, agentIds: List<String>): Map<String, AgentIconEntry> = emptyMap()
    public suspend fun getDeviceSessions(deviceId: String): List<AapSession>

    public suspend fun ensureProject(deviceId: String, cwd: String, name: String?): ProjectRecord
    public suspend fun updateProject(
        deviceId: String,
        id: String,
        name: String? = null,
        pinned: Boolean? = null,
        archived: Boolean? = null,
    ): ProjectRecord
    public suspend fun reorderProject(
        deviceId: String,
        id: String,
        prevId: String? = null,
        nextId: String? = null,
    ): ProjectRecord
    public suspend fun deleteProject(deviceId: String, id: String)

    public suspend fun setSessionPinned(deviceId: String, sessionId: String, pinned: Boolean): WorkbenchSessionMeta
    public suspend fun reorderSession(
        deviceId: String,
        sessionId: String,
        prevId: String? = null,
        nextId: String? = null,
    ): WorkbenchSessionMeta
    public suspend fun markSessionRead(deviceId: String, sessionId: String, unread: Boolean): WorkbenchSessionMeta
    public suspend fun renameSession(deviceId: String, sessionId: String, title: String): WorkbenchSessionMeta
    public suspend fun setSessionArchived(deviceId: String, sessionId: String, archived: Boolean): WorkbenchSessionMeta
    public suspend fun deleteSession(deviceId: String, sessionId: String)

    public suspend fun refreshCloudRelayedPeers(hostDeviceId: String)
    public suspend fun refreshLanJumpPeers(hostDeviceId: String)

    public suspend fun saveCachedDevices(snapshot: List<ListDevicesResponseDeviceRecord>)
    public suspend fun saveCachedSessionSlice(deviceId: String, payload: DeviceSessionSlicePayload)
    public suspend fun removeCachedSessionSlice(deviceId: String)
}

/** Default production [WorkspaceSyncTransport] wired directly to `AppKernel` Core services. */
internal class KernelWorkspaceSyncTransport(
    private val control: ControlPlaneClient,
    private val tunnelsProvider: () -> DeviceTunnelPool?,
    private val deviceTopology: DeviceTopologyService,
    private val lanTopology: LanTopologyEngine,
    private val accountScopeProvider: () -> Scope,
    private val cacheProvider: () -> LocalCache,
    private val ioDispatcher: CoroutineDispatcher,
) : WorkspaceSyncTransport {
    private fun requireTunnels(): DeviceTunnelPool =
        tunnelsProvider() ?: error("AppKernel DeviceTunnelPool is not initialized")

    internal fun scopedDeviceClient(deviceId: String): DeviceClient =
        deviceTopology.deviceClient(deviceId)
            ?: DeviceClient(ScopedMeshCallRpc(requireTunnels().deviceRpc(deviceId), accountScopeProvider()), deviceId)

    override fun watchControlDevices(): Flow<WatchDevicesEvent> = control.watchDevices()
    override suspend fun listControlDevices(): List<ListDevicesResponseDeviceRecord> = control.listDevices()
    override suspend fun listControlSessionsOnce(): List<ListSessionsOnceResponseDeviceSessionResult> =
        control.listSessionsOnce()
    override suspend fun renameControlDevice(deviceId: String, name: String) {
        control.renameDevice(deviceId, name)
    }
    override suspend fun setControlDeviceColor(deviceId: String, color: String?) {
        control.setDeviceColor(deviceId, color)
    }

    override suspend fun openAapSessionsWatchStream(deviceId: String): Pair<String, Flow<AapSessionsWatchEvent>> =
        requireTunnels().openAapSessionsWatchStream(deviceId, summaryOnly = true)

    override suspend fun openDeviceWatchStream(deviceId: String): Pair<String?, Flow<DeviceWatchEvent>> =
        null to scopedDeviceClient(deviceId).watch()

    override suspend fun openAgentsWatchStream(deviceId: String): Pair<String, Flow<AgentsEvent>> =
        requireTunnels().openAgentsWatchStream(deviceId)

    override suspend fun invalidateTunnel(deviceId: String, ifMatching: String?) {
        val pool = tunnelsProvider() ?: return
        withContext(ioDispatcher) { pool.invalidate(deviceId, ifMatching = ifMatching) }
    }

    override suspend fun invokeDeviceUpdateSettings(deviceId: String, payload: JsonObject) {
        requireTunnels().invokeWhitelistedUnary(deviceId, "aa.v3.Device", "update_settings", payload)
    }

    override suspend fun fetchDeviceInfo(deviceId: String): DeviceInfo =
        scopedDeviceClient(deviceId).info()

    override suspend fun updateDeviceSortMode(deviceId: String, sortMode: String): DeviceSettings =
        scopedDeviceClient(deviceId).updateSettings(sortMode = sortMode)

    override suspend fun updateDeviceTelemetrySetting(deviceId: String, enabled: Boolean): DeviceSettings =
        scopedDeviceClient(deviceId).updateSettings(telemetryEnabled = enabled)

    override suspend fun listDeviceProjects(deviceId: String): ProjectsListResponse =
        scopedDeviceClient(deviceId).listProjects(includeArchived = true)

    override suspend fun listDeviceAgents(deviceId: String): List<AgentsListResponseAgentInfo> =
        requireTunnels().withAgentsClient(deviceId) { it.list() }.agents

    override suspend fun getAgentIcons(deviceId: String, agentIds: List<String>): Map<String, AgentIconEntry> =
        requireTunnels().withAgentsClient(deviceId) { it.getAgentIcons(agentIds) }.icons

    override suspend fun getDeviceSessions(deviceId: String): List<AapSession> =
        requireTunnels().withAapSessions(deviceId) { it.getSessions(summaryOnly = true).sessions }

    override suspend fun ensureProject(deviceId: String, cwd: String, name: String?): ProjectRecord =
        requireTunnels().withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name) }

    override suspend fun updateProject(
        deviceId: String,
        id: String,
        name: String?,
        pinned: Boolean?,
        archived: Boolean?,
    ): ProjectRecord = requireTunnels().withDeviceClient(deviceId) {
        it.updateProject(id = id, name = name, pinned = pinned, archived = archived)
    }

    override suspend fun reorderProject(
        deviceId: String,
        id: String,
        prevId: String?,
        nextId: String?,
    ): ProjectRecord = requireTunnels().withDeviceClient(deviceId) {
        it.reorderProject(id = id, prevId = prevId, nextId = nextId)
    }

    override suspend fun deleteProject(deviceId: String, id: String) {
        requireTunnels().withDeviceClient(deviceId) { it.deleteProject(id = id) }
    }

    override suspend fun setSessionPinned(deviceId: String, sessionId: String, pinned: Boolean): WorkbenchSessionMeta =
        requireTunnels().withDeviceClient(deviceId) { it.setSessionPinned(sessionId, pinned) }

    override suspend fun reorderSession(
        deviceId: String,
        sessionId: String,
        prevId: String?,
        nextId: String?,
    ): WorkbenchSessionMeta = requireTunnels().withDeviceClient(deviceId) {
        it.reorderSession(sessionId = sessionId, prevId = prevId, nextId = nextId)
    }

    override suspend fun markSessionRead(deviceId: String, sessionId: String, unread: Boolean): WorkbenchSessionMeta =
        requireTunnels().withDeviceClient(deviceId) { it.markSessionRead(sessionId, unread = unread) }

    override suspend fun renameSession(deviceId: String, sessionId: String, title: String): WorkbenchSessionMeta =
        requireTunnels().withDeviceClient(deviceId) { it.renameSession(sessionId, title) }

    override suspend fun setSessionArchived(deviceId: String, sessionId: String, archived: Boolean): WorkbenchSessionMeta =
        requireTunnels().withDeviceClient(deviceId) { it.setSessionArchived(sessionId, archived = archived) }

    override suspend fun deleteSession(deviceId: String, sessionId: String) {
        requireTunnels().withAapSessions(deviceId) { it.delete(sessionId) }
    }

    override suspend fun refreshCloudRelayedPeers(hostDeviceId: String) {
        lanTopology.refreshCloudRelayedPeers(hostDeviceId)
    }

    override suspend fun refreshLanJumpPeers(hostDeviceId: String) {
        lanTopology.refreshLanJumpPeers(hostDeviceId)
    }

    override suspend fun saveCachedDevices(snapshot: List<ListDevicesResponseDeviceRecord>) {
        val targetCache = cacheProvider()
        withContext(ioDispatcher) { targetCache.saveDevices(snapshot) }
    }

    override suspend fun saveCachedSessionSlice(deviceId: String, payload: DeviceSessionSlicePayload) {
        val targetCache = cacheProvider()
        withContext(ioDispatcher) { targetCache.saveSessionSlice(deviceId, payload) }
    }

    override suspend fun removeCachedSessionSlice(deviceId: String) {
        val targetCache = cacheProvider()
        withContext(ioDispatcher) { targetCache.removeSessionSlice(deviceId) }
    }
}
