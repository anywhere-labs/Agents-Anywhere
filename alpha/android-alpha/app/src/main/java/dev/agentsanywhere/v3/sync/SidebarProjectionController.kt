package dev.agentsanywhere.v3.sync

import dev.agentsanywhere.v3.AppState
import dev.agentsanywhere.v3.PrimaryDestination
import dev.agentsanywhere.v3.core.merge.HiddenDeviceItems
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarSections
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.sync.ProjectDeviceLifecycleToken
import dev.agentsanywhere.v3.core.sync.ProjectMutationResult
import dev.agentsanywhere.v3.core.sync.SessionMetaField
import dev.agentsanywhere.v3.core.sync.SessionMetaMutationResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import java.time.Instant

/**
 * Owns sidebar section/hidden-item projection (`SidebarTree`) and sidebar project/session
 * mutations (hide/restore/pin/rename/create/mark-all-read), running RPCs under `accountScope`
 * and delegating optimistic/rollback safety to `projectMutations` & `sessionMetaMutations`.
 */
internal class SidebarProjectionController(
    private val state: AppState,
) {
    fun sidebarSections(
        deviceIds: List<String>,
        filterDeviceId: String = "all",
        filterAgentId: String = "all",
    ): SidebarSections = SidebarTree.buildProjects(
        deviceIds = deviceIds,
        sessions = state.mergedSessions,
        projectsByDevice = state.projectsByDevice,
        sortModeByDevice = state.sortModeByDevice,
        globalSortOverride = SessionSortMode.fromWire(state.sortMode),
        filterDeviceId = filterDeviceId,
        filterAgentId = filterAgentId,
    )

    fun hiddenItemsForDevice(deviceId: String): HiddenDeviceItems =
        SidebarTree.collectHiddenItemsForDevice(
            deviceId = deviceId,
            sessions = state.mergedSessions,
            records = state.projectsByDevice[deviceId].orEmpty(),
        )

    fun hideProject(deviceId: String, projectId: String?, cwd: String, name: String) {
        val lifecycle = state.projectMutations.captureLifecycle(deviceId)
        if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return
        val prevRec = state.projectsByDevice[deviceId].orEmpty().firstOrNull {
            (projectId != null && it.id == projectId) || SidebarTree.projectCwdOf(it.cwd) == SidebarTree.projectCwdOf(cwd)
        }
        val wasPinned = prevRec?.pinned == true
        launchOn(state.accountScope) {
            when (
                val outcome = state.projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = name,
                    pinned = false,
                    archived = true,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (state.debugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (state.debugDemoActive) {
                            null
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) {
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
                    val resolvedId = outcome.value?.id ?: projectId ?: return@launchOn
                    state.showToast(
                        message = "已隐藏项目「$name」",
                        actionLabel = "撤销",
                        onAction = {
                            if (state.projectMutations.isLifecycleCurrent(lifecycle)) {
                                restoreProject(deviceId, resolvedId, restorePinned = wasPinned, lifecycle = lifecycle)
                            }
                        },
                    )
                }
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        state.showToast(outcome.error.message ?: "隐藏项目失败", "danger")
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
        val frozen = lifecycle ?: state.projectMutations.captureLifecycle(deviceId)
        if (!state.projectMutations.isLifecycleCurrent(frozen)) return
        val existing = state.projectsByDevice[deviceId].orEmpty().firstOrNull { it.id == projectId }
        launchOn(state.accountScope) {
            when (
                val outcome = state.projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = existing?.cwd,
                    fallbackName = existing?.name,
                    pinned = if (restorePinned) true else null,
                    archived = false,
                    lifecycle = frozen,
                    performUpdate = { resolvedId ->
                        if (state.debugDemoActive) {
                            null
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) {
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
                is ProjectMutationResult.Committed -> state.showToast("已恢复项目显示", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        state.showToast(outcome.error.message ?: "恢复项目失败", "danger")
                    }
                }
            }
        }
    }

    fun hideSession(deviceId: String, sessionId: String) {
        val lifecycle = state.projectMutations.captureLifecycle(deviceId)
        if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return
        val current = state.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId } ?: return
        val wasPinned = current.pinned
        launchOn(state.accountScope) {
            try {
                if (!state.debugDemoActive) {
                    if (wasPinned) {
                        state.tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, false) }
                        if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return@launchOn
                    }
                    state.tunnelPool.withDeviceClient(deviceId) { it.setSessionArchived(sessionId, archived = true) }
                }
                if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return@launchOn
                state.mergeState = SessionMerge.patchSessionMeta(
                    state.mergeState,
                    deviceId,
                    sessionId,
                    pinned = false,
                    archived = true,
                )
                state.sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
                state.scheduleSlicePersist(deviceId)
                if (state.destination == PrimaryDestination.Conversation(deviceId, sessionId)) {
                    state.destination = PrimaryDestination.NewSession()
                    state.stopConversationWatch(clearState = true)
                }
                state.showToast(
                    message = "已隐藏对话「${current.title.ifBlank { "未命名对话" }}」",
                    actionLabel = "撤销",
                    onAction = {
                        if (state.projectMutations.isLifecycleCurrent(lifecycle)) {
                            restoreSession(deviceId, sessionId, restorePinned = wasPinned)
                        }
                    },
                )
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (state.projectMutations.isLifecycleCurrent(lifecycle)) {
                    state.showToast(err.message ?: "隐藏对话失败", "danger")
                }
            }
        }
    }

    fun restoreSession(deviceId: String, sessionId: String, restorePinned: Boolean = false) {
        val lifecycle = state.projectMutations.captureLifecycle(deviceId)
        if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return
        val session = state.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
        val hiddenParent = session?.let {
            SidebarTree.findHiddenParentProject(it, state.projectsByDevice[deviceId].orEmpty())
        }
        launchOn(state.accountScope) {
            try {
                if (hiddenParent != null) {
                    when (
                        val parentOutcome = state.projectMutations.ensureAndUpdateProject(
                            deviceId = deviceId,
                            projectId = hiddenParent.id,
                            cwd = hiddenParent.cwd,
                            fallbackName = hiddenParent.name,
                            archived = false,
                            lifecycle = lifecycle,
                            performUpdate = { resolvedId ->
                                if (state.debugDemoActive) {
                                    null
                                } else {
                                    state.tunnelPool.withDeviceClient(deviceId) {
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
                        is ProjectMutationResult.AbortedStale -> return@launchOn
                        is ProjectMutationResult.Failed -> throw parentOutcome.error
                    }
                    if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return@launchOn
                }
                val restoredMeta = if (!state.debugDemoActive) {
                    val unarchived = state.tunnelPool.withDeviceClient(deviceId) {
                        it.setSessionArchived(sessionId, archived = false)
                    }
                    if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return@launchOn
                    if (restorePinned) {
                        state.tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, true) }
                    } else {
                        unarchived
                    }
                } else {
                    null
                }
                if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return@launchOn
                state.mergeState = SessionMerge.patchSessionMeta(
                    state.mergeState,
                    deviceId,
                    sessionId,
                    pinned = restoredMeta?.pinned ?: if (restorePinned) true else null,
                    archived = false,
                    sortKey = restoredMeta?.sortKey?.takeIf { it.isNotBlank() },
                    updatedAt = restoredMeta?.updatedAt?.takeIf { it.isNotBlank() } ?: Instant.now().toString(),
                )
                if (restoredMeta != null || restorePinned) {
                    state.sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
                }
                state.scheduleSlicePersist(deviceId)
                val msg = if (hiddenParent != null) {
                    "已恢复对话，并同时恢复所属项目「${hiddenParent.name}」"
                } else {
                    "已恢复对话显示"
                }
                state.showToast(msg, "success")
            } catch (e: CancellationException) {
                throw e
            } catch (err: Throwable) {
                if (state.projectMutations.isLifecycleCurrent(lifecycle)) {
                    state.showToast(err.message ?: "恢复对话失败", "danger")
                }
            }
        }
    }

    fun togglePinSession(deviceId: String, sessionId: String, pinned: Boolean) {
        val token = state.sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.PINNED) ?: return
        launchOn(state.accountScope) {
            when (
                val outcome = state.sessionMetaMutations.completePinMutation(
                    token = token,
                    requestedPinned = pinned,
                    performRpc = {
                        if (state.debugDemoActive) {
                            pinned
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) { it.setSessionPinned(sessionId, pinned) }.pinned
                        }
                    },
                )
            ) {
                is SessionMetaMutationResult.Committed, is SessionMetaMutationResult.IgnoredStale -> Unit
                is SessionMetaMutationResult.Failed -> {
                    if (outcome.isCurrent) {
                        state.showToast(outcome.error.message ?: "更新置顶状态失败", "danger")
                    }
                }
            }
        }
    }

    fun renameSession(deviceId: String, sessionId: String, newTitle: String) {
        val trimmed = newTitle.trim()
        if (trimmed.isEmpty()) return
        val token = state.sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.TITLE) ?: return
        launchOn(state.accountScope) {
            when (
                val outcome = state.sessionMetaMutations.completeRenameMutation(
                    token = token,
                    requestedTitle = trimmed,
                    performRpc = {
                        if (state.debugDemoActive) {
                            trimmed
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) { it.renameSession(sessionId, trimmed) }.title
                        }
                    },
                )
            ) {
                is SessionMetaMutationResult.Committed, is SessionMetaMutationResult.IgnoredStale -> Unit
                is SessionMetaMutationResult.Failed -> {
                    if (outcome.isCurrent) {
                        state.showToast(outcome.error.message ?: "重命名失败", "danger")
                    }
                }
            }
        }
    }

    fun togglePinProject(deviceId: String, projectId: String?, cwd: String, name: String, pinned: Boolean) {
        val lifecycle = state.projectMutations.captureLifecycle(deviceId)
        if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return
        launchOn(state.accountScope) {
            when (
                val outcome = state.projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = name,
                    pinned = pinned,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (state.debugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = name).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (state.debugDemoActive) {
                            null
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) {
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
                        state.showToast(outcome.error.message ?: "更新项目置顶失败", "danger")
                    }
                }
            }
        }
    }

    fun renameProject(deviceId: String, projectId: String?, cwd: String, currentName: String, newName: String) {
        val trimmed = newName.trim()
        if (trimmed.isEmpty() || trimmed == currentName) return
        val lifecycle = state.projectMutations.captureLifecycle(deviceId)
        if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return
        launchOn(state.accountScope) {
            when (
                val outcome = state.projectMutations.ensureAndUpdateProject(
                    deviceId = deviceId,
                    projectId = projectId,
                    cwd = cwd,
                    fallbackName = currentName,
                    name = trimmed,
                    manual = true,
                    lifecycle = lifecycle,
                    performEnsure = {
                        if (state.debugDemoActive) {
                            "demo-proj-${cwd.hashCode()}"
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) { it.ensureProject(cwd = cwd, name = currentName).id }
                        }
                    },
                    performUpdate = { resolvedId ->
                        if (state.debugDemoActive) {
                            null
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) {
                                it.updateProject(id = resolvedId, name = trimmed)
                            }.let(SidebarProjectInput::fromProjectRecord)
                        }
                    },
                    fallbackCommitted = { resolvedId ->
                        SidebarProjectInput(id = resolvedId, cwd = cwd, name = trimmed, pinned = false, manual = true)
                    },
                )
            ) {
                is ProjectMutationResult.Committed -> state.showToast("已重命名项目", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        state.showToast(outcome.error.message ?: "重命名项目失败", "danger")
                    }
                }
            }
        }
    }

    fun createProject(deviceId: String, cwd: String, name: String? = null) {
        val trimmedCwd = cwd.trim()
        if (trimmedCwd.isEmpty()) return
        val lifecycle = state.projectMutations.captureLifecycle(deviceId)
        if (!state.projectMutations.isLifecycleCurrent(lifecycle)) return
        val optimisticName = name?.trim()?.ifEmpty { null }
            ?: trimmedCwd.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifBlank { trimmedCwd }
        launchOn(state.accountScope) {
            when (
                val outcome = state.projectMutations.createProject(
                    deviceId = deviceId,
                    cwd = trimmedCwd,
                    optimisticName = optimisticName,
                    updatedAt = Instant.now().toString(),
                    lifecycle = lifecycle,
                    performEnsure = {
                        val record = if (state.debugDemoActive) {
                            null
                        } else {
                            state.tunnelPool.withDeviceClient(deviceId) {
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
                is ProjectMutationResult.Committed -> state.showToast("已添加项目「${outcome.value.name}」", "success")
                is ProjectMutationResult.AbortedStale -> Unit
                is ProjectMutationResult.Failed -> {
                    if (outcome.isCurrentLifecycle) {
                        state.showToast(outcome.error.message ?: "添加项目失败", "danger")
                    }
                }
            }
        }
    }

    fun markAllSessionsRead() {
        val unreadList = state.visibleMergedSessions.filter { state.isSessionUnreadVisible(it) }
        if (unreadList.isEmpty()) return
        var nextMerge = state.mergeState
        val touchedDevices = LinkedHashSet<String>()
        for (s in unreadList) {
            nextMerge = SessionMerge.patchSessionMeta(nextMerge, s.deviceId, s.id, unread = false)
            touchedDevices += s.deviceId
        }
        state.mergeState = nextMerge
        for (devId in touchedDevices) state.scheduleSlicePersist(devId)
        if (state.debugDemoActive) return
        launchOn(state.accountScope) {
            for (s in unreadList) {
                runCatching {
                    state.tunnelPool.withDeviceClient(s.deviceId) { it.markSessionRead(s.id, unread = false) }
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
