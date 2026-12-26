// Optimistic session & project mutations for `WorkspaceSyncEngine`
// (1:1 symmetric with Android `:core/sync/WorkspaceSyncMutations.kt`).
//
// Guarantees:
// - Pure Core non-`@MainActor`, lock-protected `SessionMerger` + `DeviceProjectsStore`.
// - Uses `clock.nowISO8601()` exclusively (zero `Date()` calls).
// - Verifies frozen `(accountEpoch, deviceGeneration)` + device presence at every `await` boundary.

import Foundation

public extension WorkspaceSyncEngine {
    // MARK: - Lifecycle Helpers

    func captureProjectDeviceLifecycle(deviceID: String) -> ProjectDeviceLifecycleToken {
        lock.withLock { projectsStoreState.captureDeviceLifecycle(deviceID: deviceID) }
    }

    func isProjectDeviceLifecycleCurrent(_ token: ProjectDeviceLifecycleToken) -> Bool {
        let storeCurrent: Bool = lock.withLock { projectsStoreState.isCurrentDeviceLifecycle(token) }
        return storeCurrent && lanTopology.snapshot.unifiedDevices.contains(where: { $0.id == token.deviceID })
    }

    private func existingActiveProjectID(deviceID: String, cwd: String) -> String? {
        let targetCwd = SidebarTree.projectCwdOf(cwd)
        return snapshot.projectsByDevice[deviceID]?.first(where: { !$0.archived && SidebarTree.projectCwdOf($0.cwd) == targetCwd })?.id
    }

    private func rollbackProjectMutation(_ token: ProjectMutationToken) {
        let rolledBack: Bool = lock.withLock { projectsStoreState.rollbackMutation(token) }
        if rolledBack { publishCurrentSnapshot() }
    }

    // MARK: - Local Session Helpers

    func prependSession(
        _ session: AAPSession,
        deviceID: String,
        previewTitle: String? = nil
    ) -> MergedSessionItem {
        let item = MergedSessionItem(aapSession: session, deviceID: deviceID)
        let changed = mutateAndCheckSessionsChanged {
            mergerState.prependSession(item, previewTitle: previewTitle)
        }
        if changed {
            emitEvent(.liveActivitySyncRequested)
        }
        scheduleSlicePersist(deviceID: deviceID)
        refreshDeviceProjectsIfUnknownCwd(deviceID: deviceID, cwd: item.cwd, agent: item.agent)
        return item
    }

    func bumpSessionToFrontOnSend(deviceID: String, sessionID: String) {
        let nowISO = clock.nowISO8601()
        mutateAndPublish {
            mergerState.touchSession(deviceID: deviceID, sessionID: sessionID, updatedAt: nowISO)
        }
    }

    // MARK: - Project Mutations

    @discardableResult
    func createProject(
        deviceID: String,
        cwd: String,
        name: String?,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> ProjectRecord? {
        let frozen = lifecycle ?? captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(frozen) else { return nil }
        let mutationToken: ProjectMutationToken = lock.withLock { projectsStoreState.beginCreate(deviceID: deviceID) }
        do {
            let created = try await transport.ensureProject(deviceID: deviceID, cwd: cwd, name: name)
            guard isProjectDeviceLifecycleCurrent(frozen) else {
                rollbackProjectMutation(mutationToken)
                return nil
            }
            let committed: Bool = lock.withLock {
                projectsStoreState.commitMutation(
                    mutationToken,
                    updatedRecord: ProjectsListResponseProjectRecord(projectRecord: created)
                )
            }
            guard committed else { return nil }
            publishCurrentSnapshot()
            await refreshDeviceProjects(deviceID: deviceID)
            guard isProjectDeviceLifecycleCurrent(frozen) else { return nil }
            return created
        } catch {
            rollbackProjectMutation(mutationToken)
            if error is CancellationError { throw error }
            guard isProjectDeviceLifecycleCurrent(frozen) else { return nil }
            throw error
        }
    }

    func ensureProjectID(
        deviceID: String,
        cwd: String,
        name: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        let frozen = lifecycle ?? captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(frozen) else { return nil }
        if let existing = existingActiveProjectID(deviceID: deviceID, cwd: cwd) {
            return existing
        }
        return try await createProject(deviceID: deviceID, cwd: cwd, name: name, lifecycle: frozen)?.id
    }

    @discardableResult
    func updateProject(
        deviceID: String,
        projectID: String,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> Bool {
        let frozen = lifecycle ?? captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(frozen) else { return false }
        let token: ProjectMutationToken = lock.withLock {
            projectsStoreState.beginPatch(deviceID: deviceID, projectID: projectID, name: name, pinned: pinned, archived: archived)
        }
        publishCurrentSnapshot()
        do {
            let updated = try await transport.updateProject(
                deviceID: deviceID,
                id: projectID,
                name: name,
                pinned: pinned,
                archived: archived
            )
            guard isProjectDeviceLifecycleCurrent(frozen) else {
                rollbackProjectMutation(token)
                return false
            }
            let committed: Bool = lock.withLock {
                projectsStoreState.commitMutation(
                    token,
                    updatedRecord: ProjectsListResponseProjectRecord(projectRecord: updated)
                )
            }
            guard committed else { return false }
            publishCurrentSnapshot()
            await refreshDeviceProjects(deviceID: deviceID)
            return isProjectDeviceLifecycleCurrent(frozen)
        } catch {
            rollbackProjectMutation(token)
            if error is CancellationError { throw error }
            guard isProjectDeviceLifecycleCurrent(frozen) else { return false }
            throw error
        }
    }

    @discardableResult
    func ensureAndUpdateProject(
        deviceID: String,
        projectID: String?,
        cwd: String,
        fallbackName: String,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        let frozen = lifecycle ?? captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(frozen) else { return nil }
        let resolvedID: String
        if let projectID, !projectID.isEmpty {
            resolvedID = projectID
        } else if let ensured = try await ensureProjectID(deviceID: deviceID, cwd: cwd, name: fallbackName, lifecycle: frozen) {
            resolvedID = ensured
        } else {
            return nil
        }
        guard isProjectDeviceLifecycleCurrent(frozen) else { return nil }
        let updated = try await updateProject(
            deviceID: deviceID,
            projectID: resolvedID,
            name: name,
            pinned: pinned,
            archived: archived,
            lifecycle: frozen
        )
        return updated ? resolvedID : nil
    }

    @discardableResult
    func hideProject(
        deviceID: String,
        projectID: String?,
        cwd: String,
        name: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        try await ensureAndUpdateProject(
            deviceID: deviceID,
            projectID: projectID,
            cwd: cwd,
            fallbackName: name,
            pinned: false,
            archived: true,
            lifecycle: lifecycle
        )
    }

    @discardableResult
    func unhideProject(
        deviceID: String,
        projectID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> Bool {
        try await updateProject(deviceID: deviceID, projectID: projectID, archived: false, lifecycle: lifecycle)
    }

    @discardableResult
    func renameProject(
        deviceID: String,
        projectID: String?,
        cwd: String,
        currentName: String,
        newName: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return try await ensureAndUpdateProject(
            deviceID: deviceID,
            projectID: projectID,
            cwd: cwd,
            fallbackName: currentName,
            name: trimmed,
            lifecycle: lifecycle
        )
    }

    @discardableResult
    func setProjectPinned(
        deviceID: String,
        projectID: String?,
        cwd: String,
        name: String,
        pinned: Bool,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        try await ensureAndUpdateProject(
            deviceID: deviceID,
            projectID: projectID,
            cwd: cwd,
            fallbackName: name,
            pinned: pinned,
            lifecycle: lifecycle
        )
    }

    @discardableResult
    func deleteProject(
        deviceID: String,
        projectID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> Bool {
        let frozen = lifecycle ?? captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(frozen) else { return false }
        let token: ProjectMutationToken = lock.withLock {
            projectsStoreState.beginDelete(deviceID: deviceID, projectID: projectID)
        }
        publishCurrentSnapshot()
        do {
            try await transport.deleteProject(deviceID: deviceID, id: projectID)
            guard isProjectDeviceLifecycleCurrent(frozen) else {
                rollbackProjectMutation(token)
                return false
            }
            let committed: Bool = lock.withLock { projectsStoreState.commitMutation(token) }
            guard committed else { return false }
            publishCurrentSnapshot()
            await refreshDeviceProjects(deviceID: deviceID)
            return isProjectDeviceLifecycleCurrent(frozen)
        } catch {
            rollbackProjectMutation(token)
            if error is CancellationError { throw error }
            guard isProjectDeviceLifecycleCurrent(frozen) else { return false }
            throw error
        }
    }

    func reorderProject(
        _ project: ResolvedSidebarProject,
        within list: [ResolvedSidebarProject],
        toIndex: Int
    ) async throws {
        let samePartition = list.filter { $0.deviceID == project.deviceID && $0.pinned == project.pinned }
        guard let fromIndex = samePartition.firstIndex(where: { $0.id == project.id }),
              toIndex >= 0, toIndex < samePartition.count, fromIndex != toIndex
        else { return }

        var without = samePartition
        without.remove(at: fromIndex)
        let insertAt = min(toIndex, without.count)
        let prevProj = insertAt > 0 ? without[insertAt - 1] : nil
        let nextProj = insertAt < without.count ? without[insertAt] : nil

        let devID = project.deviceID
        let shouldSetManual = !project.pinned && snapshot.sortModeByDevice[devID] != .manual
        let frozen = captureProjectDeviceLifecycle(deviceID: devID)
        guard isProjectDeviceLifecycleCurrent(frozen) else { return }

        guard let targetID = try await ensureProjectID(deviceID: devID, cwd: project.cwd, name: project.name, lifecycle: frozen),
              isProjectDeviceLifecycleCurrent(frozen)
        else { return }

        var prevID: String?
        if let prevProj {
            prevID = try await ensureProjectID(deviceID: prevProj.deviceID, cwd: prevProj.cwd, name: prevProj.name, lifecycle: frozen)
            guard isProjectDeviceLifecycleCurrent(frozen) else { return }
        }
        var nextID: String?
        if let nextProj {
            nextID = try await ensureProjectID(deviceID: nextProj.deviceID, cwd: nextProj.cwd, name: nextProj.name, lifecycle: frozen)
            guard isProjectDeviceLifecycleCurrent(frozen) else { return }
        }

        let token: ProjectMutationToken = lock.withLock {
            projectsStoreState.beginReorder(deviceID: devID, projectID: targetID)
        }
        do {
            let reordered = try await transport.reorderProject(deviceID: devID, id: targetID, prevID: prevID, nextID: nextID)
            guard isProjectDeviceLifecycleCurrent(frozen) else {
                rollbackProjectMutation(token)
                return
            }
            let committed: Bool = lock.withLock {
                projectsStoreState.commitMutation(
                    token,
                    updatedRecord: ProjectsListResponseProjectRecord(projectRecord: reordered)
                )
            }
            guard committed else { return }
            publishCurrentSnapshot()
            if shouldSetManual {
                try? await transport.updateDeviceSortMode(deviceID: devID, sortMode: "manual")
                guard isProjectDeviceLifecycleCurrent(frozen) else { return }
                mutateAndPublish { sortModeByDeviceState[devID] = .manual }
            }
            await refreshDeviceProjects(deviceID: devID)
        } catch {
            rollbackProjectMutation(token)
            if error is CancellationError { throw error }
            guard isProjectDeviceLifecycleCurrent(frozen) else { return }
            throw error
        }
    }

    // MARK: - Session Mutations

    func reorderSession(
        _ session: MergedSessionItem,
        within list: [MergedSessionItem],
        toIndex: Int
    ) async throws {
        let samePartition = list.filter { $0.deviceID == session.deviceID && $0.pinned == session.pinned }
        guard let fromIndex = samePartition.firstIndex(where: { $0.id == session.id }),
              toIndex >= 0, toIndex < samePartition.count, fromIndex != toIndex
        else { return }

        var without = samePartition
        without.remove(at: fromIndex)
        let insertAt = min(toIndex, without.count)
        let prevID = insertAt > 0 ? without[insertAt - 1].id : nil
        let nextID = insertAt < without.count ? without[insertAt].id : nil

        let devID = session.deviceID
        let shouldSetManual = !session.pinned && snapshot.sortModeByDevice[devID] != .manual
        let lifecycle = captureProjectDeviceLifecycle(deviceID: devID)
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }

        try await transport.reorderSession(deviceID: devID, sessionID: session.id, prevID: prevID, nextID: nextID)
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }
        if shouldSetManual {
            try? await transport.updateDeviceSortMode(deviceID: devID, sortMode: "manual")
            guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }
            mutateAndPublish { sortModeByDeviceState[devID] = .manual }
        }
        await refreshDeviceSessionsDirect(deviceID: devID)
    }

    func setDeviceSortMode(deviceID: String, mode: SessionSortMode) async {
        let lifecycle = captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }
        mutateAndPublish { sortModeByDeviceState[deviceID] = mode }
        do {
            try await transport.updateDeviceSortMode(deviceID: deviceID, sortMode: mode.rawValue)
            guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }
            await refreshDeviceProjects(deviceID: deviceID)
            if mode == .manual, isProjectDeviceLifecycleCurrent(lifecycle) {
                await refreshDeviceSessionsDirect(deviceID: deviceID)
            }
        } catch {
            // Keep optimistic state if offline.
        }
    }

    func toggleSessionPinned(_ item: MergedSessionItem) async {
        let (next, token): (Bool, SessionOptimisticPatchToken?) = lock.withLock {
            let currentPinned = mergerState.session(deviceID: item.deviceID, sessionID: item.id)?.pinned ?? item.pinned
            let target = !currentPinned
            let tok = mergerState.beginOptimisticPatch(deviceID: item.deviceID, sessionID: item.id, pinned: target)
            return (target, tok)
        }
        publishCurrentSnapshot()
        do {
            try await transport.setSessionPinned(deviceID: item.deviceID, sessionID: item.id, pinned: next)
            if let token {
                mutateAndPublish { mergerState.commitOptimisticPatch(token) }
                scheduleSlicePersist(deviceID: item.deviceID)
            }
            refreshAllSessions()
        } catch {
            if let token {
                mutateAndPublish { mergerState.rollbackOptimisticPatch(token) }
            }
        }
    }

    func markSessionRead(deviceID: String, sessionID: String) async {
        let token: SessionOptimisticPatchToken? = lock.withLock {
            guard let current = mergerState.session(deviceID: deviceID, sessionID: sessionID), current.unread else {
                return nil
            }
            return mergerState.beginOptimisticPatch(deviceID: deviceID, sessionID: sessionID, unread: false)
        }
        guard let token else { return }
        publishCurrentSnapshot()
        do {
            try await transport.markSessionRead(deviceID: deviceID, sessionID: sessionID, unread: false)
            mutateAndPublish { mergerState.commitOptimisticPatch(token) }
            scheduleSlicePersist(deviceID: deviceID)
        } catch {
            mutateAndPublish { mergerState.rollbackOptimisticPatch(token) }
        }
    }

    func markAllSessionsRead(sessions: [MergedSessionItem]) async {
        for item in sessions where item.unread {
            await markSessionRead(deviceID: item.deviceID, sessionID: item.id)
        }
    }

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let token: SessionOptimisticPatchToken? = lock.withLock {
            mergerState.beginOptimisticPatch(deviceID: deviceID, sessionID: sessionID, title: trimmed)
        }
        publishCurrentSnapshot()
        do {
            try await transport.renameSession(deviceID: deviceID, sessionID: sessionID, title: trimmed)
            if let token {
                mutateAndPublish { mergerState.commitOptimisticPatch(token) }
                emitEvent(.liveActivitySyncRequested)
                scheduleSlicePersist(deviceID: deviceID)
            }
            refreshAllSessions()
        } catch {
            if let token {
                mutateAndPublish { mergerState.rollbackOptimisticPatch(token) }
            }
            throw error
        }
    }

    @discardableResult
    func setSessionHidden(
        deviceID: String,
        sessionID: String,
        hidden: Bool,
        unpin: Bool? = nil
    ) async throws -> ProjectsListResponseProjectRecord? {
        let lifecycle = captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
        let (existing, token): (MergedSessionItem?, SessionOptimisticPatchToken?) = lock.withLock {
            let cur = mergerState.session(deviceID: deviceID, sessionID: sessionID)
            let tok = mergerState.beginOptimisticPatch(
                deviceID: deviceID,
                sessionID: sessionID,
                pinned: hidden ? false : nil,
                archived: hidden
            )
            return (cur, tok)
        }
        let shouldUnpin = hidden && (unpin ?? existing?.pinned ?? false)
        publishCurrentSnapshot()

        do {
            if shouldUnpin {
                try? await transport.setSessionPinned(deviceID: deviceID, sessionID: sessionID, pinned: false)
                guard isProjectDeviceLifecycleCurrent(lifecycle) else {
                    if let token { mutateAndPublish { mergerState.rollbackOptimisticPatch(token) } }
                    return nil
                }
            }
            try await transport.setSessionArchived(deviceID: deviceID, sessionID: sessionID, archived: hidden)
            guard isProjectDeviceLifecycleCurrent(lifecycle) else {
                if let token { mutateAndPublish { mergerState.rollbackOptimisticPatch(token) } }
                return nil
            }
            if let token {
                mutateAndPublish { mergerState.commitOptimisticPatch(token) }
                scheduleSlicePersist(deviceID: deviceID)
            }

            var restoredParent: ProjectsListResponseProjectRecord?
            if !hidden, let existing {
                let snap = snapshot
                let records = (snap.projectsByDevice[deviceID] ?? []).map(SidebarProjectInput.init(record:))
                if let hiddenParent = SidebarTree.findHiddenParentProject(
                    deviceID: deviceID,
                    session: existing,
                    records: records,
                    deviceScratchRoot: snap.deviceScratchRoots[deviceID]
                ) {
                    guard isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
                    let parentBefore = snap.projectsByDevice[deviceID]?.first(where: { $0.id == hiddenParent.id })
                    let parentRestored = try await unhideProject(deviceID: deviceID, projectID: hiddenParent.id, lifecycle: lifecycle)
                    guard parentRestored, isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
                    restoredParent = snapshot.projectsByDevice[deviceID]?.first(where: { $0.id == hiddenParent.id }) ?? parentBefore
                }
            }

            guard isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
            if hidden {
                emitEvent(.activeConversationClosed(deviceID: deviceID, sessionID: sessionID))
            }
            await refreshDeviceSessionsDirect(deviceID: deviceID)
            return restoredParent
        } catch {
            if let token {
                mutateAndPublish { mergerState.rollbackOptimisticPatch(token) }
            }
            throw error
        }
    }

    func deleteSession(deviceID: String, sessionID: String) async throws {
        try await transport.deleteSession(deviceID: deviceID, sessionID: sessionID)
        mutateAndPublish { _ = mergerState.removeSession(deviceID: deviceID, sessionID: sessionID) }
        emitEvent(.liveActivitySyncRequested)
        scheduleSlicePersist(deviceID: deviceID)
        emitEvent(.activeConversationClosed(deviceID: deviceID, sessionID: sessionID))
        refreshAllSessions()
    }
}
