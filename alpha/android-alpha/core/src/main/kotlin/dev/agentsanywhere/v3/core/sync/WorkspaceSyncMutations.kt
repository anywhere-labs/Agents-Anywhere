/*
 * Optimistic project & session mutations for `WorkspaceSyncEngine` (1:1 symmetric with iOS
 * `AAClientCore/Sync/WorkspaceSyncMutations.swift`).
 *
 * Uses `ClockService.nowIso()` exclusively (zero `Instant.now()` / `System.currentTimeMillis()`),
 * delegates rollback/lifecycle safety to `DeviceProjectMutationCoordinator` &
 * `SessionMetaMutationCoordinator`, and emits typed `WorkspaceSyncEvent` notifications.
 */
package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.aap.AapSessionsWatchEvent
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.merge.SessionMerge
import dev.agentsanywhere.v3.core.merge.SessionSortMode
import dev.agentsanywhere.v3.core.merge.SidebarProjectInput
import dev.agentsanywhere.v3.core.merge.SidebarTree
import dev.agentsanywhere.v3.core.services.nowIso
import kotlinx.coroutines.CancellationException

public suspend fun WorkspaceSyncEngine.hideProject(
    deviceId: String,
    projectId: String?,
    cwd: String,
    name: String,
): ProjectMutationResult<SidebarProjectInput?> {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return ProjectMutationResult.AbortedStale
    val prevRec = snapshot.projectsByDevice[deviceId].orEmpty().firstOrNull {
        (projectId != null && it.id == projectId) || SidebarTree.projectCwdOf(it.cwd) == SidebarTree.projectCwdOf(cwd)
    }
    val wasPinned = prevRec?.pinned == true
    val outcome = projectMutations.ensureAndUpdateProject(
        deviceId = deviceId,
        projectId = projectId,
        cwd = cwd,
        fallbackName = name,
        pinned = false,
        archived = true,
        lifecycle = lifecycle,
        performEnsure = {
            if (isSuspended()) "demo-proj-${cwd.hashCode()}"
            else transport.ensureProject(deviceId, cwd = cwd, name = name).id
        },
        performUpdate = { resolvedId ->
            if (isSuspended()) null
            else SidebarProjectInput.fromProjectRecord(
                transport.updateProject(deviceId, id = resolvedId, pinned = false, archived = true),
            )
        },
        fallbackCommitted = { resolvedId ->
            SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = false, archived = true)
        },
    )
    when (outcome) {
        is ProjectMutationResult.Committed -> {
            val resolvedId = outcome.value?.id ?: projectId
            if (resolvedId != null) {
                emitEvent(
                    WorkspaceSyncEvent.MutationToast(
                        message = l10n("已隐藏项目「{0}」", name),
                        undoAction = WorkspaceSyncUndoAction.RestoreProject(
                            deviceId = deviceId,
                            projectId = resolvedId,
                            restorePinned = wasPinned,
                            lifecycle = lifecycle,
                        ),
                    ),
                )
            }
        }
        is ProjectMutationResult.AbortedStale -> Unit
        is ProjectMutationResult.Failed -> {
            if (outcome.isCurrentLifecycle) {
                emitEvent(WorkspaceSyncEvent.MutationToast(outcome.error.message ?: l10n("隐藏项目失败"), "danger"))
            }
        }
    }
    return outcome
}

public suspend fun WorkspaceSyncEngine.unhideProject(
    deviceId: String,
    projectId: String,
    restorePinned: Boolean = false,
    lifecycle: ProjectDeviceLifecycleToken? = null,
): ProjectMutationResult<SidebarProjectInput?> =
    restoreProject(deviceId, projectId, restorePinned, lifecycle)

public suspend fun WorkspaceSyncEngine.restoreProject(
    deviceId: String,
    projectId: String,
    restorePinned: Boolean = false,
    lifecycle: ProjectDeviceLifecycleToken? = null,
): ProjectMutationResult<SidebarProjectInput?> {
    val frozen = lifecycle ?: projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(frozen)) return ProjectMutationResult.AbortedStale
    val existing = snapshot.projectsByDevice[deviceId].orEmpty().firstOrNull { it.id == projectId }
    val outcome = projectMutations.ensureAndUpdateProject(
        deviceId = deviceId,
        projectId = projectId,
        cwd = existing?.cwd,
        fallbackName = existing?.name,
        pinned = if (restorePinned) true else null,
        archived = false,
        lifecycle = frozen,
        performUpdate = { resolvedId ->
            if (isSuspended()) null
            else SidebarProjectInput.fromProjectRecord(
                transport.updateProject(
                    deviceId,
                    id = resolvedId,
                    pinned = if (restorePinned) true else null,
                    archived = false,
                ),
            )
        },
        fallbackCommitted = {
            existing?.copy(
                archived = false,
                pinned = if (restorePinned) true else existing.pinned,
                updatedAt = clock.nowIso(),
            )
        },
    )
    when (outcome) {
        is ProjectMutationResult.Committed -> emitEvent(WorkspaceSyncEvent.MutationToast(l10n("已恢复项目显示"), "success"))
        is ProjectMutationResult.AbortedStale -> Unit
        is ProjectMutationResult.Failed -> {
            if (outcome.isCurrentLifecycle) {
                emitEvent(WorkspaceSyncEvent.MutationToast(outcome.error.message ?: l10n("恢复项目失败"), "danger"))
            }
        }
    }
    return outcome
}

public suspend fun WorkspaceSyncEngine.setProjectPinned(
    deviceId: String,
    projectId: String?,
    cwd: String,
    name: String,
    pinned: Boolean,
): ProjectMutationResult<SidebarProjectInput?> {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return ProjectMutationResult.AbortedStale
    val outcome = projectMutations.ensureAndUpdateProject(
        deviceId = deviceId,
        projectId = projectId,
        cwd = cwd,
        fallbackName = name,
        pinned = pinned,
        lifecycle = lifecycle,
        performEnsure = {
            if (isSuspended()) "demo-proj-${cwd.hashCode()}"
            else transport.ensureProject(deviceId, cwd = cwd, name = name).id
        },
        performUpdate = { resolvedId ->
            if (isSuspended()) null
            else SidebarProjectInput.fromProjectRecord(
                transport.updateProject(deviceId, id = resolvedId, pinned = pinned),
            )
        },
        fallbackCommitted = { resolvedId ->
            SidebarProjectInput(id = resolvedId, cwd = cwd, name = name, pinned = pinned)
        },
    )
    if (outcome is ProjectMutationResult.Failed && outcome.isCurrentLifecycle) {
        emitEvent(WorkspaceSyncEvent.MutationToast(outcome.error.message ?: l10n("更新项目置顶失败"), "danger"))
    }
    return outcome
}

public suspend fun WorkspaceSyncEngine.renameProject(
    deviceId: String,
    projectId: String?,
    cwd: String,
    currentName: String,
    newName: String,
): ProjectMutationResult<SidebarProjectInput?> {
    val trimmed = newName.trim()
    if (trimmed.isEmpty() || trimmed == currentName) return ProjectMutationResult.AbortedStale
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return ProjectMutationResult.AbortedStale
    val outcome = projectMutations.ensureAndUpdateProject(
        deviceId = deviceId,
        projectId = projectId,
        cwd = cwd,
        fallbackName = currentName,
        name = trimmed,
        manual = true,
        lifecycle = lifecycle,
        performEnsure = {
            if (isSuspended()) "demo-proj-${cwd.hashCode()}"
            else transport.ensureProject(deviceId, cwd = cwd, name = currentName).id
        },
        performUpdate = { resolvedId ->
            if (isSuspended()) null
            else SidebarProjectInput.fromProjectRecord(
                transport.updateProject(deviceId, id = resolvedId, name = trimmed),
            )
        },
        fallbackCommitted = { resolvedId ->
            SidebarProjectInput(id = resolvedId, cwd = cwd, name = trimmed, pinned = false, manual = true)
        },
    )
    when (outcome) {
        is ProjectMutationResult.Committed -> emitEvent(WorkspaceSyncEvent.MutationToast(l10n("已重命名项目"), "success"))
        is ProjectMutationResult.AbortedStale -> Unit
        is ProjectMutationResult.Failed -> {
            if (outcome.isCurrentLifecycle) {
                emitEvent(WorkspaceSyncEvent.MutationToast(outcome.error.message ?: l10n("重命名项目失败"), "danger"))
            }
        }
    }
    return outcome
}

public suspend fun WorkspaceSyncEngine.createProject(
    deviceId: String,
    cwd: String,
    name: String? = null,
): ProjectMutationResult<SidebarProjectInput> {
    val trimmedCwd = cwd.trim()
    if (trimmedCwd.isEmpty()) return ProjectMutationResult.AbortedStale
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return ProjectMutationResult.AbortedStale
    val optimisticName = name?.trim()?.ifEmpty { null }
        ?: trimmedCwd.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifBlank { trimmedCwd }
    val outcome = projectMutations.createProject(
        deviceId = deviceId,
        cwd = trimmedCwd,
        optimisticName = optimisticName,
        updatedAt = clock.nowIso(),
        lifecycle = lifecycle,
        performEnsure = {
            val record = if (isSuspended()) null
            else transport.ensureProject(deviceId, cwd = trimmedCwd, name = name?.trim()?.ifEmpty { null })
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
                updatedAt = record?.updatedAt?.takeIf { it.isNotBlank() } ?: clock.nowIso(),
            )
        },
    )
    when (outcome) {
        is ProjectMutationResult.Committed ->
            emitEvent(WorkspaceSyncEvent.MutationToast(l10n("已添加项目「{0}」", outcome.value.name), "success"))
        is ProjectMutationResult.AbortedStale -> Unit
        is ProjectMutationResult.Failed -> {
            if (outcome.isCurrentLifecycle) {
                emitEvent(WorkspaceSyncEvent.MutationToast(outcome.error.message ?: l10n("添加项目失败"), "danger"))
            }
        }
    }
    return outcome
}

public suspend fun WorkspaceSyncEngine.updateProject(
    deviceId: String,
    projectId: String,
    name: String? = null,
    pinned: Boolean? = null,
    archived: Boolean? = null,
): ProjectMutationResult<SidebarProjectInput?> {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return ProjectMutationResult.AbortedStale
    val existing = snapshot.projectsByDevice[deviceId].orEmpty().firstOrNull { it.id == projectId }
    return projectMutations.ensureAndUpdateProject(
        deviceId = deviceId,
        projectId = projectId,
        cwd = existing?.cwd,
        fallbackName = existing?.name,
        name = name,
        pinned = pinned,
        archived = archived,
        lifecycle = lifecycle,
        performUpdate = { resolvedId ->
            if (isSuspended()) null
            else SidebarProjectInput.fromProjectRecord(
                transport.updateProject(deviceId, id = resolvedId, name = name, pinned = pinned, archived = archived),
            )
        },
        fallbackCommitted = {
            existing?.copy(
                name = name ?: existing.name,
                pinned = pinned ?: existing.pinned,
                archived = archived ?: existing.archived,
                updatedAt = clock.nowIso(),
            )
        },
    )
}

public suspend fun WorkspaceSyncEngine.deleteProject(
    deviceId: String,
    projectId: String,
): Boolean {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
    val existing = snapshot.projectsByDevice[deviceId].orEmpty().firstOrNull { it.id == projectId }
    val token = projectsStore.beginDelete(lifecycle.accountScope, deviceId, projectId, existing?.cwd)
    if (!projectMutations.isLifecycleCurrent(token)) {
        projectsStore.rollbackMutation(token)
        return false
    }
    syncProjectsSnapshotFromStore()
    return try {
        if (!isSuspended()) transport.deleteProject(deviceId, projectId)
        if (!projectMutations.isLifecycleCurrent(token)) {
            projectsStore.rollbackMutation(token)
            syncProjectsSnapshotFromStore()
            return false
        }
        projectsStore.commitDelete(token)
        syncProjectsSnapshotFromStore()
        true
    } catch (e: CancellationException) {
        projectsStore.rollbackMutation(token)
        syncProjectsSnapshotFromStore()
        throw e
    } catch (err: Throwable) {
        if (projectsStore.rollbackMutation(token)) {
            syncProjectsSnapshotFromStore()
        }
        throw err
    }
}

public suspend fun WorkspaceSyncEngine.reorderProject(
    deviceId: String,
    projectId: String,
    prevId: String? = null,
    nextId: String? = null,
    isPinned: Boolean = false,
): Boolean {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
    val token = projectsStore.beginReorder(lifecycle.accountScope, deviceId, projectId, prevId = prevId, nextId = nextId)
    if (!projectMutations.isLifecycleCurrent(token)) {
        projectsStore.rollbackMutation(token)
        return false
    }
    syncProjectsSnapshotFromStore()
    return try {
        val updated = if (isSuspended()) null else SidebarProjectInput.fromProjectRecord(
            transport.reorderProject(deviceId, id = projectId, prevId = prevId, nextId = nextId),
        )
        if (!projectMutations.isLifecycleCurrent(token)) {
            projectsStore.rollbackMutation(token)
            syncProjectsSnapshotFromStore()
            return false
        }
        projectsStore.commitReorder(token, updated)
        syncProjectsSnapshotFromStore()
        if (!isPinned && snapshot.sortModeByDevice[deviceId] != SessionSortMode.MANUAL) {
            runCatching {
                if (!isSuspended()) transport.updateDeviceSortMode(deviceId, SessionSortMode.MANUAL.wire)
            }
            if (projectMutations.isLifecycleCurrent(lifecycle)) {
                setSortModeState(deviceId, SessionSortMode.MANUAL)
            }
        }
        true
    } catch (e: CancellationException) {
        projectsStore.rollbackMutation(token)
        syncProjectsSnapshotFromStore()
        throw e
    } catch (err: Throwable) {
        if (projectsStore.rollbackMutation(token)) {
            syncProjectsSnapshotFromStore()
        }
        throw err
    }
}

public suspend fun WorkspaceSyncEngine.reorderSession(
    deviceId: String,
    sessionId: String,
    prevId: String? = null,
    nextId: String? = null,
    isPinned: Boolean = false,
): Boolean {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
    if (!isSuspended()) {
        transport.reorderSession(deviceId, sessionId = sessionId, prevId = prevId, nextId = nextId)
    }
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
    if (!isPinned && snapshot.sortModeByDevice[deviceId] != SessionSortMode.MANUAL) {
        runCatching {
            if (!isSuspended()) transport.updateDeviceSortMode(deviceId, SessionSortMode.MANUAL.wire)
        }
        if (projectMutations.isLifecycleCurrent(lifecycle)) {
            setSortModeState(deviceId, SessionSortMode.MANUAL)
        }
    }
    refreshEncryptedDeviceSessions(deviceId)
    return true
}

public suspend fun WorkspaceSyncEngine.setDeviceSortMode(deviceId: String, mode: SessionSortMode) {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return
    setSortModeState(deviceId, mode)
    if (isSuspended()) return
    runCatching {
        transport.updateDeviceSortMode(deviceId, mode.wire)
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return
        refreshDeviceProjects(deviceId)
        if (mode == SessionSortMode.MANUAL && projectMutations.isLifecycleCurrent(lifecycle)) {
            refreshEncryptedDeviceSessions(deviceId)
        }
    }
}

public suspend fun WorkspaceSyncEngine.toggleSessionPinned(
    deviceId: String,
    sessionId: String,
    pinned: Boolean,
): SessionMetaMutationResult<Boolean> {
    val token = sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.PINNED)
        ?: return SessionMetaMutationResult.IgnoredStale
    val outcome = sessionMetaMutations.completePinMutation(
        token = token,
        requestedPinned = pinned,
        performRpc = {
            if (isSuspended()) pinned else transport.setSessionPinned(deviceId, sessionId, pinned).pinned
        },
    )
    if (outcome is SessionMetaMutationResult.Failed && outcome.isCurrent) {
        emitEvent(WorkspaceSyncEvent.MutationToast(outcome.error.message ?: l10n("更新置顶状态失败"), "danger"))
    }
    return outcome
}

public suspend fun WorkspaceSyncEngine.renameSession(
    deviceId: String,
    sessionId: String,
    newTitle: String,
): SessionMetaMutationResult<String> {
    val trimmed = newTitle.trim()
    if (trimmed.isEmpty()) return SessionMetaMutationResult.IgnoredStale
    val token = sessionMetaMutations.beginMutation(deviceId, sessionId, SessionMetaField.TITLE)
        ?: return SessionMetaMutationResult.IgnoredStale
    val outcome = sessionMetaMutations.completeRenameMutation(
        token = token,
        requestedTitle = trimmed,
        performRpc = {
            if (isSuspended()) trimmed else transport.renameSession(deviceId, sessionId, trimmed).title
        },
    )
    if (outcome is SessionMetaMutationResult.Failed && outcome.isCurrent) {
        emitEvent(WorkspaceSyncEvent.MutationToast(outcome.error.message ?: l10n("重命名失败"), "danger"))
    }
    return outcome
}

public suspend fun WorkspaceSyncEngine.setSessionHidden(
    deviceId: String,
    sessionId: String,
    hidden: Boolean,
    restorePinned: Boolean = false,
): Boolean = if (hidden) hideSession(deviceId, sessionId) else restoreSession(deviceId, sessionId, restorePinned)

public suspend fun WorkspaceSyncEngine.hideSession(
    deviceId: String,
    sessionId: String,
): Boolean {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
    val current = snapshot.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId } ?: return false
    val wasPinned = current.pinned
    return try {
        if (!isSuspended()) {
            if (wasPinned) {
                transport.setSessionPinned(deviceId, sessionId, false)
                if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
            }
            transport.setSessionArchived(deviceId, sessionId, archived = true)
        }
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
        patchMergeState { cur -> SessionMerge.patchSessionMeta(cur, deviceId, sessionId, pinned = false, archived = true) }
        sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
        scheduleSlicePersist(deviceId)
        emitEvent(WorkspaceSyncEvent.ActiveConversationClosed(deviceId, sessionId))
        emitEvent(
            WorkspaceSyncEvent.MutationToast(
                message = l10n("已隐藏对话「{0}」", current.title.ifBlank { l10n("未命名对话") }),
                undoAction = WorkspaceSyncUndoAction.RestoreSession(
                    deviceId = deviceId,
                    sessionId = sessionId,
                    restorePinned = wasPinned,
                    lifecycle = lifecycle,
                ),
            ),
        )
        true
    } catch (e: CancellationException) {
        throw e
    } catch (err: Throwable) {
        if (projectMutations.isLifecycleCurrent(lifecycle)) {
            emitEvent(WorkspaceSyncEvent.MutationToast(err.message ?: l10n("隐藏对话失败"), "danger"))
        }
        false
    }
}

public suspend fun WorkspaceSyncEngine.restoreSession(
    deviceId: String,
    sessionId: String,
    restorePinned: Boolean = false,
): Boolean {
    val lifecycle = projectMutations.captureLifecycle(deviceId)
    if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
    val snap = snapshot
    val session = snap.mergedSessions.firstOrNull { it.deviceId == deviceId && it.id == sessionId }
    val hiddenParent = session?.let {
        SidebarTree.findHiddenParentProject(it, snap.projectsByDevice[deviceId].orEmpty())
    }
    return try {
        if (hiddenParent != null) {
            val parentOutcome = projectMutations.ensureAndUpdateProject(
                deviceId = deviceId,
                projectId = hiddenParent.id,
                cwd = hiddenParent.cwd,
                fallbackName = hiddenParent.name,
                archived = false,
                lifecycle = lifecycle,
                performUpdate = { resolvedId ->
                    if (isSuspended()) null
                    else SidebarProjectInput.fromProjectRecord(
                        transport.updateProject(deviceId, id = resolvedId, archived = false),
                    )
                },
                fallbackCommitted = { hiddenParent.copy(archived = false, updatedAt = clock.nowIso()) },
            )
            when (parentOutcome) {
                is ProjectMutationResult.Committed -> Unit
                is ProjectMutationResult.AbortedStale -> return false
                is ProjectMutationResult.Failed -> throw parentOutcome.error
            }
            if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
        }
        val restoredMeta = if (!isSuspended()) {
            val unarchived = transport.setSessionArchived(deviceId, sessionId, archived = false)
            if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
            if (restorePinned) transport.setSessionPinned(deviceId, sessionId, true) else unarchived
        } else {
            null
        }
        if (!projectMutations.isLifecycleCurrent(lifecycle)) return false
        patchMergeState { cur ->
            SessionMerge.patchSessionMeta(
                cur,
                deviceId,
                sessionId,
                pinned = restoredMeta?.pinned ?: if (restorePinned) true else null,
                archived = false,
                sortKey = restoredMeta?.sortKey?.takeIf { it.isNotBlank() },
                updatedAt = restoredMeta?.updatedAt?.takeIf { it.isNotBlank() } ?: clock.nowIso(),
            )
        }
        if (restoredMeta != null || restorePinned) {
            sessionMetaMutations.recordAuthoritativeFieldChange(deviceId, sessionId, SessionMetaField.PINNED)
        }
        scheduleSlicePersist(deviceId)
        val msg = if (hiddenParent != null) {
            l10n("已恢复对话，并同时恢复所属项目「{0}」", hiddenParent.name)
        } else {
            l10n("已恢复对话显示")
        }
        emitEvent(WorkspaceSyncEvent.MutationToast(msg, "success"))
        true
    } catch (e: CancellationException) {
        throw e
    } catch (err: Throwable) {
        if (projectMutations.isLifecycleCurrent(lifecycle)) {
            emitEvent(WorkspaceSyncEvent.MutationToast(err.message ?: l10n("恢复对话失败"), "danger"))
        }
        false
    }
}

public suspend fun WorkspaceSyncEngine.markSessionRead(deviceId: String, sessionId: String) {
    val wasUnread = snapshot.mergeState.byDevice[deviceId]?.sessions?.firstOrNull { it.id == sessionId }?.unread == true
    if (!wasUnread) return
    patchMergeState { cur -> SessionMerge.patchSessionMeta(cur, deviceId, sessionId, unread = false) }
    scheduleSlicePersist(deviceId)
    if (isSuspended()) return
    runCatching { transport.markSessionRead(deviceId, sessionId, unread = false) }
}

public suspend fun WorkspaceSyncEngine.markAllSessionsRead(sessions: List<MergedSessionSummary>) {
    if (sessions.isEmpty()) return
    val touchedDevices = LinkedHashSet<String>()
    patchMergeState { initial ->
        var next = initial
        for (s in sessions) {
            next = SessionMerge.patchSessionMeta(next, s.deviceId, s.id, unread = false)
            touchedDevices += s.deviceId
        }
        next
    }
    for (devId in touchedDevices) scheduleSlicePersist(devId)
    if (isSuspended()) return
    for (s in sessions) {
        runCatching { transport.markSessionRead(s.deviceId, s.id, unread = false) }
    }
}

public suspend fun WorkspaceSyncEngine.deleteSession(deviceId: String, sessionId: String) {
    val boundAccount = activeAccountScope()
    if (boundAccount.isDisposed) return
    if (!isSuspended()) {
        transport.deleteSession(deviceId, sessionId)
    }
    if (boundAccount.isDisposed) return
    patchMergeState { cur ->
        SessionMerge.applyWatchEvent(
            cur,
            deviceId,
            AapSessionsWatchEvent(type = "session_deleted", sessionId = sessionId),
        )
    }
    scheduleSlicePersist(deviceId)
    emitEvent(WorkspaceSyncEvent.ActiveConversationClosed(deviceId, sessionId))
    emitEvent(WorkspaceSyncEvent.LiveUpdateSyncRequested)
}
