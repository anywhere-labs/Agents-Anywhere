package dev.agentsanywhere.v3.state

import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.asSessionTargetKey
import dev.agentsanywhere.v3.core.aap.AapSession
import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.HiddenDeviceItems
import dev.agentsanywhere.v3.core.merge.MergeDeviceResult
import dev.agentsanywhere.v3.core.merge.MergeEventSource
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionMergeState
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarSections
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.merge.WatchApplyResult
import dev.agentsanywhere.v3.core.mesh.DeviceTunnelPool
import dev.agentsanywhere.v3.core.sync.DeviceProjectMutationCoordinator
import dev.agentsanywhere.v3.core.sync.DeviceProjectsStore
import dev.agentsanywhere.v3.core.sync.ProjectDeviceLifecycleToken
import dev.agentsanywhere.v3.core.sync.ProjectMutationResult
import dev.agentsanywhere.v3.core.sync.ProjectRefreshToken
import dev.agentsanywhere.v3.core.sync.ProjectWatchToken
import dev.agentsanywhere.v3.core.sync.SessionMetaField
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationCoordinator
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/**
 * Owns merged per-device session slices, persistent project tree state, debounced slice persistence,
 * and all sidebar session/project mutations (hide/restore, pin/unpin, rename, create project, mark all read).
 */
@Stable
class SidebarSessionStore(
    private val scope: CoroutineScope,
    private val ioScope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        val isDebugDemoActive: Boolean
        val cache: LocalCache
        val tunnelPool: DeviceTunnelPool
        val devices: List<ListDevicesResponseDeviceRecord>
        val sortMode: String
        val sortModeByDevice: Map<String, SessionSortMode>
        val destination: PrimaryDestination
        val activeSession: AapSession?
        fun setActiveSession(next: AapSession?)
        fun currentAccountScope(): String
        fun isSessionUnreadVisible(session: MergedSessionSummary): Boolean
        fun onCloseHiddenActiveConversation()
        fun showToast(
            message: String,
            tone: String = "default",
            actionLabel: String? = null,
            onAction: (() -> Unit)? = null,
        )
    }

    var mergeState by mutableStateOf(SessionMerge.createState())
        private set
    var projectsByDevice by mutableStateOf<Map<String, List<SidebarProjectInput>>>(emptyMap())
        private set

    private val projectsStore = DeviceProjectsStore(DeviceProjectsStore.DEFAULT_ACCOUNT_SCOPE)
    private val projectMutations = DeviceProjectMutationCoordinator(
        store = projectsStore,
        currentAccountScope = { host.currentAccountScope() },
        isDevicePresent = { devId -> host.devices.any { it.id == devId } },
        onSnapshotChanged = { snapshot -> projectsByDevice = snapshot },
    )
    private val sessionMetaMutations = SessionMetaMutationCoordinator(
        captureLifecycle = { devId -> projectMutations.captureLifecycle(devId) },
        isLifecycleCurrent = { lifecycle -> projectMutations.isLifecycleCurrent(lifecycle) },
        getMergeState = { mergeState },
        setMergeState = { next -> mergeState = next },
        activeConversationTarget = { host.destination.asSessionTargetKey() },
        getActiveSession = { host.activeSession },
        setActiveSession = { next -> host.setActiveSession(next) },
        onSliceMutated = { devId -> scheduleSlicePersist(devId) },
    )
    private val slicePersistJobs = ConcurrentHashMap<String, Job>()

    val mergedSessions: List<MergedSessionSummary> by derivedStateOf {
        SessionMerge.mergedSessions(mergeState)
    }

    val visibleMergedSessions: List<MergedSessionSummary> by derivedStateOf {
        SidebarTree.filterVisibleSessions(mergedSessions, projectsByDevice)
    }

    // ── SidebarTree Helpers ──

    fun sidebarSections(
        deviceIds: List<String>,
        filterDeviceId: String = "all",
        filterAgentId: String = "all",
    ): SidebarSections = SidebarTree.buildProjects(
        deviceIds = deviceIds,
        sessions = mergedSessions,
        projectsByDevice = projectsByDevice,
        sortModeByDevice = host.sortModeByDevice,
        globalSortOverride = SessionSortMode.fromWire(host.sortMode),
        filterDeviceId = filterDeviceId,
        filterAgentId = filterAgentId,
    )

    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems =
        SidebarTree.collectHiddenItemsForDevice(
            deviceId = deviceId,
            sessions = mergedSessions,
            records = projectsByDevice[deviceId].orEmpty(),
        )

    // ── Unified Hide / Recovery / Pin / Rename / Create Mutations ──

    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) {
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val prevRec = projectsByDevice[deviceId].orEmpty().firstOrNull {
            (projectId != null && it.id == projectId) || SidebarTree.projectCwdOf(it.cwd) == SidebarTree.projectCwdOf(cwd)
        }
        val wasPinned = prevRec?.pinned == true
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = name,
                    pinned = false,
                    archived = true,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (host.isDebugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (host.isDebugDemoActive) {
                            null
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(id = resolvedId, pinned = false, archived = true)
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = { resolvedId ->
                        SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = false, archived = true)
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> {
                    val resolvedId = outcome.value?.id ?: projectId ?: return@launch
                    host.showToast(
                        message = "已隐藏项目「$name」",
                        actionLabel = "撤销",
                        onAction = {
                            if (projectMutations.isLifecycleCurrent(lifecycle)) {
                                restoreProject(deviceId, resolvedId, restorePinned = wasPinned, lifecycle = lifecycle)
                            }
                        },
                    )
                }
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        host.showToast(outcome.error.message ?: "隐藏项目失败", "danger")
                    }
                }
            }
        }
    }

    fun restoreProject(
        deviceId: String,
        projectId: String,
        restorePinned: Boolean = false,
        lifecycle: ProjectDeviceLifecycleToken? = null,
    ) {
        val frozen = lifecycle ?: projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(frozen)) return
        val existing = projectsByDevice[deviceId].orEmpty().firstOrNull { it.id == projectId }
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = existing?.cwd,
                    fallbackName = existing?.name,
                    pinned = if (restorePinned) true else null,
                    archived = false,
                    lifecycle = frozen,
                    performUpdate = { resolvedId ->
                        if (host.isDebugDemoActive) {
                            null
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(
                                    id = resolvedId,
                                    pinned = if (restorePinned) true else null,
                                    archived = false,
                                )
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = {
                        val fallbackNow = Instant.now().toString()
                        existing?.copy(
                            archived = false,
                            pinned = if (restorePinned) true else existing.pinned,
                            updatedAt = fallbackNow,
                        )
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> host.showToast("已恢复项目显示", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        host.showToast(outcome.error.message ?: "恢复项目失败", "danger")
                    }
                }
            }
        }
    }

    fun hideSession(deviceId: String, sessionId: String) {
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val current = mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId } ?: return
        val wasPinned = current.pinned
        scope.launch {
            try {
                if (!host.isDebugDemoActive) {
                    if (wasPinned) {
                        host.tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, false) }
                        if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                    }
                    host.tunnelPool.withDeviceClient(deviceId) { it.setSessionArchived(sessionId, archived = true) }
                }
                if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, pinned = false, archived = true)
                sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
                scheduleSlicePersist(deviceId)
                if (host.destination == PrimaryDestination.Conversation(deviceId, sessionId)) {
                    host.onCloseHiddenActiveConversation()
                }
                host.showToast(
                    message = "已隐藏对话「${current.title.ifBlank { "未命名对话" }}」",
                    actionLabel = "撤销",
                    onAction = {
                        if (projectMutations.isLifecycleCurrent(lifecycle)) {
                            restoreSession(deviceId, sessionId, restorePinned = wasPinned)
                        }
                    },
                )
            } catch (err: Throwable) {
                if (projectMutations.isLifecycleCurrent(lifecycle)) {
                    host.showToast(err.message ?: "隐藏对话失败", "danger")
                }
            }
        }
    }

    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) {
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val session = mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
        val hiddenParent = session?.let {
            SidebarTree.findHiddenParentProject(it, projectsByDevice[deviceId].orEmpty())
        }
        scope.launch {
            try {
                if (hiddenParent != null) {
                    when (
                        val parentOutcome = projectMutations.ensureAndUpdateProject(
                            deviceId = deviceId,
                            projectId = hiddenParent.id,
                            cwd = hiddenParent.cwd,
                            fallbackName = hiddenParent.name,
                            archived = false,
                            lifecycle = lifecycle,
                            performUpdate = { resolvedId ->
                                if (host.isDebugDemoActive) {
                                    null
                                } else {
                                    host.tunnelPool.withDeviceClient(deviceId) {
                                        it.updateProject(id = resolvedId, archived = false)
                                    }.let(SidebarProjectInput::fromProjectRecord)
                                }
                            },
                            fallbackCommitted = {
                                hiddenParent.copy(archived = false, updatedAt = Instant.now().toString())
                            },
                        )
                    ) {
                        is ProjectMutationResult.Committed -> Unit
                        is ProjectMutationResult.AbortedStale -> return@launch
                        is ProjectMutationResult.Failed -> throw parentOutcome.error
                    }
                    if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                }
                val restoredMeta = if (!host.isDebugDemoActive) {
                    val unarchived = host.tunnelPool.withDeviceClient(deviceId) {
                        it.setSessionArchived(sessionId, archived = false)
                    }
                    if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                    if (restorePinned) {
                        host.tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, true) }
                    } else {
                        unarchived
                    }
                } else {
                    null
                }
                if (!projectMutations.isLifecycleCurrent(lifecycle)) return@launch
                mergeState = SessionMerge.patchSessionMeta(
                    mergeState,
                    deviceId,
                    sessionId,
                    pinned = restoredMeta?.pinned ?: if (restorePinned) true else null,
                    archived = false,
                    sortKey = restoredMeta?.sortKey?.takeIf { it.isNotBlank() },
                    updatedAt = restoredMeta?.updatedAt?.takeIf { it.isNotBlank() } ?: Instant.now().toString(),
                )
                if (restoredMeta != null || restorePinned) {
                    sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
                }
                scheduleSlicePersist(deviceId)
                val msg = if (hiddenParent != null) {
                    "已恢复对话，并同时恢复所属项目「${hiddenParent.name}」"
                } else {
                    "已恢复对话显示"
                }
                host.showToast(msg, "success")
            } catch (err: Throwable) {
                if (projectMutations.isLifecycleCurrent(lifecycle)) {
                    host.showToast(err.message ?: "恢复对话失败", "danger")
                }
            }
        }
    }

    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) {
        val token = sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.PINNED) ?: return
        scope.launch {
            when (
                val outcome = sessionMetaMutations.completePinMutation(
                    token = token,
                    requestedPinned = pinned,
                    performRpc = {
                        if (host.isDebugDemoActive) {
                            pinned
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, pinned) }.pinned
                        }
                    },
                )
            ) {
                is SessionMetaMutationResult.Committed, is SessionMetaMutationResult.IgnoredStale -> Unit
                is SessionMetaMutationResult.Failed -> {
                    if (outcome.isCurrent) {
                        host.showToast(outcome.error.message ?: "更新置顶状态失败", "danger")
                    }
                }
            }
        }
    }

    fun renameSession(deviceId: String, sessionId: String, newTitle: String) {
        val trimmed = newTitle.trim()
        if (trimmed.isEmpty()) return
        val token = sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.TITLE) ?: return
        scope.launch {
            when (
                val outcome = sessionMetaMutations.completeRenameMutation(
                    token = token,
                    requestedTitle = trimmed,
                    performRpc = {
                        if (host.isDebugDemoActive) {
                            trimmed
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) { it.renameSession(sessionId, trimmed) }.title
                        }
                    },
                )
            ) {
                is SessionMetaMutationResult.Committed, is SessionMetaMutationResult.IgnoredStale -> Unit
                is SessionMetaMutationResult.Failed -> {
                    if (outcome.isCurrent) {
                        host.showToast(outcome.error.message ?: "重命名失败", "danger")
                    }
                }
            }
        }
    }

    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) {
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = name,
                    pinned = pinned,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (host.isDebugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (host.isDebugDemoActive) {
                            null
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(id = resolvedId, pinned = pinned)
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = { resolvedId ->
                        SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = pinned)
                    },
                )
            ) {
                is ProjectMutationResult.Committed, is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        host.showToast(outcome.error.message ?: "更新项目置顶失败", "danger")
                    }
                }
            }
        }
    }

    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) {
        val trimmed = newName.trim()
        if (trimmed.isEmpty() || trimmed == currentName) return
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        scope.launch {
            when (
                val outcome = projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = currentName,
                    name = trimmed,
                    manual = true,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (host.isDebugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = currentName).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (host.isDebugDemoActive) {
                            null
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(id = resolvedId, name = trimmed)
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = { resolvedId ->
                        SidebarProjectInput(id = resolvedId, cwd = cwd, name = trimmed, pinned = false, manual = true)
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> host.showToast("已重命名项目", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        host.showToast(outcome.error.message ?: "重命名项目失败", "danger")
                    }
                }
            }
        }
    }

    fun createProject(deviceId: String, cwd: String, name: String? = null) {
        val trimmedCwd = cwd.trim()
        if (trimmedCwd.isEmpty()) return
        val lifecycle = projectMutations.captureLifecycle(deviceId)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        val optimisticName = name?.trim()?.ifEmpty { null }
            ?: trimmedCwd.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifBlank { trimmedCwd }
        scope.launch {
            when (
                val outcome = projectMutations.createProject(
                    deviceId = deviceId,
                    cwd = trimmedCwd,
                    optimisticName = optimisticName,
                    updatedAt = Instant.now().toString(),
                    lifecycle = lifecycle,
                    performEnsure = {
                        val record = if (host.isDebugDemoActive) {
                            null
                        } else {
                            host.tunnelPool.withDeviceClient(deviceId) {
                                it.ensureProject(cwd = trimmedCwd, name = name?.trim()?.ifEmpty { null })
                            }
                        }
                        val resolvedId = record?.id ?: "demo-proj-${trimmedCwd.hashCode()}"
                        val resolvedName = record?.name ?: optimisticName
                        SidebarProjectInput(
                            id = resolvedId,
                            cwd = record?.cwd ?: trimmedCwd,
                            name = resolvedName,
                            pinned = record?.pinned ?: false,
                            sortKey = record?.sortKey ?: "",
                            archived = false,
                            manual = true,
                            updatedAt = record?.updatedAt?.takeIf { it.isNotBlank() } ?: Instant.now().toString(),
                        )
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> host.showToast("已添加项目「${outcome.value.name}」", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        host.showToast(outcome.error.message ?: "添加项目失败", "danger")
                    }
                }
            }
        }
    }

    fun markAllSessionsRead() {
        val unreadList = visibleMergedSessions.filter { host.isSessionUnreadVisible(it) }
        if (unreadList.isEmpty()) return
        var nextMerge = mergeState
        val touchedDevices = LinkedHashSet<String>()
        for (s in unreadList) {
            nextMerge = SessionMerge.patchSessionMeta(nextMerge, s.deviceId, s.id, unread = false)
            touchedDevices += s.deviceId
        }
        mergeState = nextMerge
        for (devId in touchedDevices) scheduleSlicePersist(devId)
        if (host.isDebugDemoActive) return
        scope.launch {
            for (s in unreadList) {
                runCatching {
                    host.tunnelPool.withDeviceClient(s.deviceId) { it.markSessionRead(s.id, unread = false) }
                }
            }
        }
    }

    // ── Store & Cache Lifecycle Methods (called by AppState / DeviceRegistry / ActiveConversation) ──

    fun switchAccount(accountScope: String, resetMergeState: Boolean = false) {
        projectsStore.switchAccount(accountScope)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.resetAll()
        if (resetMergeState) {
            mergeState = SessionMerge.createState()
        }
    }

    fun resetMergeState() {
        mergeState = SessionMerge.createState()
    }

    fun hydrateCachedSlices(slices: Map<String, DeviceSessionSlicePayload>) {
        mergeState = SessionMerge.createState(slices)
    }

    fun retainDevices(retainedIds: Set<String>) {
        mergeState = SessionMerge.retainDevices(mergeState, retainedIds)
        projectsStore.retainDevices(host.currentAccountScope(), retainedIds)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.retainDevices(retainedIds)
    }

    fun onDeviceRemoved(deviceId: String) {
        cancelSlicePersist(deviceId)
        projectsStore.removeDevice(host.currentAccountScope(), deviceId)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.onDeviceRemoved(deviceId)
        mergeState = SessionMerge.removeDevice(mergeState, deviceId)
        removeSessionSliceAsync(deviceId)
    }

    fun onDeviceDisconnected(deviceId: String, markOffline: Boolean) {
        sessionMetaMutations.onDeviceDisconnected(deviceId)
        if (markOffline) {
            mergeState = SessionMerge.markDeviceOffline(mergeState, deviceId)
        }
    }

    fun hasLiveTunnelSlice(deviceId: String): Boolean = mergeState.hasLiveTunnelSlice(deviceId)

    fun applyControlPlaneResult(result: MergeDeviceResult, localE2eeIds: Set<String>) {
        mergeState = SessionMerge.applyEvent(mergeState, MergeEventSource.CONTROL_PLANE, result, localE2eeIds)
    }

    fun applySessionsWatchEvent(deviceId: String, event: AapSessionsWatchEvent): WatchApplyResult =
        sessionMetaMutations.applySessionsWatchEvent(deviceId, event)

    fun recordActiveSessionWatchUpdate(
        deviceId: String,
        previous: AapSession?,
        next: AapSession,
        isSnapshot: Boolean,
    ) {
        sessionMetaMutations.recordActiveSessionWatchUpdate(
            deviceId = deviceId,
            previous = previous,
            next = next,
            isSnapshot = isSnapshot,
        )
    }

    fun prependSession(summary: MergedSessionSummary, previewTitle: String? = null) {
        mergeState = SessionMerge.prependSession(mergeState, summary, previewTitle = previewTitle)
    }

    fun markSessionReadOnOpen(deviceId: String, sessionId: String) {
        val wasUnread = mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == sessionId }?.unread == true
        if (!wasUnread) return
        mergeState = SessionMerge.patchSessionMeta(mergeState, deviceId, sessionId, unread = false)
        scheduleSlicePersist(deviceId)
        if (!host.isDebugDemoActive) {
            scope.launch {
                runCatching {
                    host.tunnelPool.withDeviceClient(deviceId) { it.markSessionRead(sessionId, unread = false) }
                }
            }
        }
    }

    fun beginProjectWatchStream(deviceId: String): ProjectWatchToken =
        projectsStore.beginWatchStream(host.currentAccountScope(), deviceId)

    fun isCurrentProjectDeviceLifecycle(token: ProjectWatchToken): Boolean =
        projectsStore.isCurrentDeviceLifecycle(token)

    fun isCurrentProjectDeviceLifecycle(token: ProjectRefreshToken): Boolean =
        projectsStore.isCurrentDeviceLifecycle(token)

    fun applyProjectWatchSnapshot(token: ProjectWatchToken, mapped: List<SidebarProjectInput>) {
        if (projectsStore.applyWatchSnapshot(token, mapped)) {
            projectsByDevice = projectsStore.snapshotMap()
        }
    }

    fun applyProjectWatchProjectsUpdated(token: ProjectWatchToken, mapped: List<SidebarProjectInput>) {
        if (projectsStore.applyWatchProjectsUpdated(token, mapped)) {
            projectsByDevice = projectsStore.snapshotMap()
        }
    }

    fun beginProjectRefresh(deviceId: String): ProjectRefreshToken =
        projectsStore.beginRefresh(host.currentAccountScope(), deviceId)

    fun commitProjectRefresh(token: ProjectRefreshToken, mapped: List<SidebarProjectInput>) {
        if (projectsStore.commitRefresh(token, mapped)) {
            projectsByDevice = projectsStore.snapshotMap()
        }
    }

    fun scheduleSlicePersist(deviceId: String) {
        slicePersistJobs.remove(deviceId)?.cancel()
        slicePersistJobs[deviceId] = scope.launch {
            delay(SLICE_PERSIST_DEBOUNCE_MS)
            val slice = mergeState.byDevice[deviceId] ?: return@launch
            val targetCache = host.cache
            withContext(Dispatchers.IO) {
                targetCache.saveSessionSlice(
                    deviceId,
                    DeviceSessionSlicePayload(projects = slice.projects, sessions = slice.sessions),
                )
            }
        }
    }

    fun cancelSlicePersist(deviceId: String) {
        slicePersistJobs.remove(deviceId)?.cancel()
    }

    fun removeSessionSliceAsync(deviceId: String) {
        val targetCache = host.cache
        ioScope.launch { targetCache.removeSessionSlice(deviceId) }
    }

    internal fun replaceForDebugDemo(
        projects: Map<String, List<SidebarProjectInput>>,
        nextMergeState: SessionMergeState,
    ) {
        projectsStore.replaceAllForDebugDemo(projects)
        projectsByDevice = projectsStore.snapshotMap()
        sessionMetaMutations.resetAll()
        mergeState = nextMergeState
    }

    companion object {
        private const val SLICE_PERSIST_DEBOUNCE_MS = 600L
    }
}
