// Optimistic session & project mutations and versioned project refreshes for `AppModel`.
// All session display mutations route strictly through `SessionMerger` (never mutating
// `mergedSessions` out-of-band), and all project mutations/refreshes route through
// `DeviceProjectsStore` so stale snapshots never overwrite newer state and rollbacks stay narrow.

import AAClientCore
import Foundation

@MainActor
extension AppModel {
    func publishMergedSessionsFromMerger(syncLiveActivity shouldSyncLiveActivity: Bool = false) {
        let nextMerged = merger.mergedSessions(sortMode: sortMode)
        if mergedSessions != nextMerged {
            mergedSessions = nextMerged
            if shouldSyncLiveActivity {
                syncLiveActivity()
            }
        }
    }

    func syncDeviceProjectsFromStore(deviceID: String) {
        let next = projectsStore.projects(for: deviceID)
        if deviceProjects[deviceID] != next {
            deviceProjects[deviceID] = next
        }
    }

    var projectMutationCoordinator: ProjectMutationCoordinator {
        ProjectMutationCoordinator(
            readStore: { self.projectsStore },
            writeStore: { mutate in mutate(&self.projectsStore) },
            isDevicePresent: { deviceID in
                self.devices.contains(where: { $0.id == deviceID })
            },
            onProjectsChanged: { deviceID in
                self.syncDeviceProjectsFromStore(deviceID: deviceID)
            }
        )
    }

    func captureProjectDeviceLifecycle(deviceID: String) -> ProjectDeviceLifecycleToken {
        projectMutationCoordinator.captureLifecycle(deviceID: deviceID)
    }

    func isProjectDeviceLifecycleCurrent(_ token: ProjectDeviceLifecycleToken) -> Bool {
        projectMutationCoordinator.isLifecycleCurrent(token)
    }

    private func existingActiveProjectID(deviceID: String, cwd: String) -> String? {
        let targetCwd = SidebarTree.projectCwdOf(cwd)
        return deviceProjects[deviceID]?.first(where: { !$0.archived && SidebarTree.projectCwdOf($0.cwd) == targetCwd })?.id
    }

    func ensureProjectID(
        deviceID: String,
        cwd: String,
        name: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        try await projectMutationCoordinator.ensureProjectID(
            deviceID: deviceID,
            existingProjectID: { self.existingActiveProjectID(deviceID: deviceID, cwd: cwd) },
            lifecycle: lifecycle,
            performEnsure: {
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.ensureProject(cwd: cwd, name: name)
                }
            },
            onCommittedRefresh: {
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
        )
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
        let shouldSetManual = !project.pinned && deviceSortModes[devID] != .manual
        let coordinator = projectMutationCoordinator
        let frozen = coordinator.captureLifecycle(deviceID: devID)
        guard coordinator.isLifecycleCurrent(frozen) else { return }

        _ = try await coordinator.reorderProject(
            deviceID: devID,
            lifecycle: frozen,
            resolveTarget: { lifecycle in
                try await self.ensureProjectID(
                    deviceID: devID,
                    cwd: project.cwd,
                    name: project.name,
                    lifecycle: lifecycle
                )
            },
            resolvePrev: prevProj.map { prev in
                { lifecycle in
                    try await self.ensureProjectID(
                        deviceID: prev.deviceID,
                        cwd: prev.cwd,
                        name: prev.name,
                        lifecycle: lifecycle
                    )
                }
            },
            resolveNext: nextProj.map { next in
                { lifecycle in
                    try await self.ensureProjectID(
                        deviceID: next.deviceID,
                        cwd: next.cwd,
                        name: next.name,
                        lifecycle: lifecycle
                    )
                }
            },
            performReorder: { targetID, prevID, nextID in
                try await self.tunnels.withDeviceClient(for: devID) { client in
                    try await client.reorderProject(id: targetID, prevID: prevID, nextID: nextID)
                }
            },
            afterCommit: { lifecycle in
                guard coordinator.isLifecycleCurrent(lifecycle) else { return }
                if shouldSetManual {
                    _ = try? await self.tunnels.withDeviceClient(for: devID) { client in
                        try await client.updateSettings(sortMode: "manual")
                    }
                    guard coordinator.isLifecycleCurrent(lifecycle) else { return }
                    self.deviceSortModes[devID] = .manual
                }
                await self.refreshDeviceProjects(deviceID: devID)
            }
        )
    }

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
        let sessID = session.id
        let shouldSetManual = !session.pinned && deviceSortModes[devID] != .manual
        let lifecycle = captureProjectDeviceLifecycle(deviceID: devID)
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }

        _ = try await tunnels.withDeviceClient(for: devID) { client in
            try await client.reorderSession(sessionID: sessID, prevID: prevID, nextID: nextID)
        }
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }
        if shouldSetManual {
            _ = try? await tunnels.withDeviceClient(for: devID) { client in
                try await client.updateSettings(sortMode: "manual")
            }
            guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }
            deviceSortModes[devID] = .manual
        }
        await refreshDeviceSessionsDirect(deviceID: devID)
    }

    func setDeviceSortMode(deviceID: String, mode: SessionSortMode) async {
        let lifecycle = captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return }
        deviceSortModes[deviceID] = mode
        let rawMode = mode.rawValue
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.updateSettings(sortMode: rawMode)
            }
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
        let currentPinned = merger.session(deviceID: item.deviceID, sessionID: item.sessionID)?.pinned ?? item.pinned
        let next = !currentPinned
        let token = merger.beginOptimisticPatch(
            deviceID: item.deviceID,
            sessionID: item.sessionID,
            pinned: next
        )
        publishMergedSessionsFromMerger()
        do {
            let sessID = item.sessionID
            _ = try await tunnels.withDeviceClient(for: item.deviceID) { client in
                try await client.setSessionPinned(sessionID: sessID, pinned: next)
            }
            if let token {
                merger.commitOptimisticPatch(token)
                publishMergedSessionsFromMerger()
                scheduleSessionSliceCacheSave(deviceID: item.deviceID)
            }
            refreshSessionLists()
        } catch {
            if let token {
                merger.rollbackOptimisticPatch(token)
                publishMergedSessionsFromMerger()
            }
        }
    }

    func markSessionRead(deviceID: String, sessionID: String) async {
        guard let current = merger.session(deviceID: deviceID, sessionID: sessionID),
              current.unread
        else { return }
        guard let token = merger.beginOptimisticPatch(
            deviceID: deviceID,
            sessionID: sessionID,
            unread: false
        ) else { return }
        publishMergedSessionsFromMerger()
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.markSessionRead(sessionID: sessionID, unread: false)
            }
            merger.commitOptimisticPatch(token)
            publishMergedSessionsFromMerger()
            scheduleSessionSliceCacheSave(deviceID: deviceID)
        } catch {
            merger.rollbackOptimisticPatch(token)
            publishMergedSessionsFromMerger()
        }
    }

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let token = merger.beginOptimisticPatch(
            deviceID: deviceID,
            sessionID: sessionID,
            title: trimmed
        )
        publishMergedSessionsFromMerger()
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.renameSession(sessionID: sessionID, title: trimmed, alsoAgent: true)
            }
            if let token {
                merger.commitOptimisticPatch(token)
                publishMergedSessionsFromMerger(syncLiveActivity: true)
                scheduleSessionSliceCacheSave(deviceID: deviceID)
            }
            refreshSessionLists()
        } catch {
            if let token {
                merger.rollbackOptimisticPatch(token)
                publishMergedSessionsFromMerger()
            }
            throw error
        }
    }

    @discardableResult
    func hideProject(
        deviceID: String,
        projectID: String?,
        cwd: String,
        name: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        try await projectMutationCoordinator.ensureAndUpdateProject(
            deviceID: deviceID,
            projectID: projectID,
            existingProjectID: { self.existingActiveProjectID(deviceID: deviceID, cwd: cwd) },
            pinned: false,
            archived: true,
            lifecycle: lifecycle,
            performEnsure: {
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.ensureProject(cwd: cwd, name: name)
                }
            },
            performUpdate: { resolvedID in
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.updateProject(id: resolvedID, pinned: false, archived: true)
                }
            },
            onCommittedRefresh: {
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
        )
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
        return try await projectMutationCoordinator.ensureAndUpdateProject(
            deviceID: deviceID,
            projectID: projectID,
            existingProjectID: { self.existingActiveProjectID(deviceID: deviceID, cwd: cwd) },
            name: trimmed,
            lifecycle: lifecycle,
            performEnsure: {
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.ensureProject(cwd: cwd, name: currentName)
                }
            },
            performUpdate: { resolvedID in
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.updateProject(id: resolvedID, name: trimmed)
                }
            },
            onCommittedRefresh: {
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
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
        try await projectMutationCoordinator.ensureAndUpdateProject(
            deviceID: deviceID,
            projectID: projectID,
            existingProjectID: { self.existingActiveProjectID(deviceID: deviceID, cwd: cwd) },
            pinned: pinned,
            lifecycle: lifecycle,
            performEnsure: {
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.ensureProject(cwd: cwd, name: name)
                }
            },
            performUpdate: { resolvedID in
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.updateProject(id: resolvedID, pinned: pinned)
                }
            },
            onCommittedRefresh: {
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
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

    /// Unified conversation Hide / Restore matching `web-v3` (`setDeviceSessionHidden`):
    /// - Hiding unpins (if pinned) and marks `archived = true` (leaving local history intact).
    /// - Restoring marks `archived = false` and automatically restores a hidden parent project if present.
    @discardableResult
    func setSessionHidden(
        deviceID: String,
        sessionID: String,
        hidden: Bool,
        unpin: Bool? = nil
    ) async throws -> ProjectsListResponseProjectRecord? {
        let lifecycle = captureProjectDeviceLifecycle(deviceID: deviceID)
        guard isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
        let existing = merger.session(deviceID: deviceID, sessionID: sessionID)
        let shouldUnpin = hidden && (unpin ?? existing?.pinned ?? false)

        let token = merger.beginOptimisticPatch(
            deviceID: deviceID,
            sessionID: sessionID,
            pinned: hidden ? false : nil,
            archived: hidden
        )
        publishMergedSessionsFromMerger()

        do {
            if shouldUnpin {
                _ = try? await tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.setSessionPinned(sessionID: sessionID, pinned: false)
                }
                guard isProjectDeviceLifecycleCurrent(lifecycle) else {
                    if let token {
                        merger.rollbackOptimisticPatch(token)
                        publishMergedSessionsFromMerger()
                    }
                    return nil
                }
            }
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.setSessionArchived(sessionID: sessionID, archived: hidden, alsoAgent: false)
            }
            guard isProjectDeviceLifecycleCurrent(lifecycle) else {
                if let token {
                    merger.rollbackOptimisticPatch(token)
                    publishMergedSessionsFromMerger()
                }
                return nil
            }

            if let token {
                merger.commitOptimisticPatch(token)
                publishMergedSessionsFromMerger()
                scheduleSessionSliceCacheSave(deviceID: deviceID)
            }

            var restoredParent: ProjectsListResponseProjectRecord?
            if !hidden, let existing {
                let records = (deviceProjects[deviceID] ?? []).map(SidebarProjectInput.init(record:))
                if let hiddenParent = SidebarTree.findHiddenParentProject(
                    deviceID: deviceID,
                    session: existing,
                    records: records,
                    deviceScratchRoot: deviceScratchRoots[deviceID]
                ) {
                    guard isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
                    let parentBefore = deviceProjects[deviceID]?.first(where: { $0.id == hiddenParent.id })
                    let parentRestored = try await unhideProject(
                        deviceID: deviceID,
                        projectID: hiddenParent.id,
                        lifecycle: lifecycle
                    )
                    guard parentRestored, isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
                    restoredParent = deviceProjects[deviceID]?.first(where: { $0.id == hiddenParent.id }) ?? parentBefore
                }
            }

            guard isProjectDeviceLifecycleCurrent(lifecycle) else { return nil }
            if hidden, destination == .conversation(deviceID: deviceID, sessionID: sessionID) {
                destination = .newSession(deviceID: deviceID)
            }
            await refreshDeviceSessionsDirect(deviceID: deviceID)
            return restoredParent
        } catch {
            if let token {
                merger.rollbackOptimisticPatch(token)
                publishMergedSessionsFromMerger()
            }
            throw error
        }
    }

    func deleteSession(deviceID: String, sessionID: String) async throws {
        try await tunnels.withAAPSessions(for: deviceID) { sessions in
            try await sessions.delete(sessionID: sessionID)
        }
        _ = merger.removeSession(deviceID: deviceID, sessionID: sessionID)
        publishMergedSessionsFromMerger(syncLiveActivity: true)
        scheduleSessionSliceCacheSave(deviceID: deviceID)
        if destination == .conversation(deviceID: deviceID, sessionID: sessionID) {
            destination = .newSession(deviceID: deviceID)
        }
        refreshSessionLists()
    }

    @discardableResult
    func createProject(
        deviceID: String,
        cwd: String,
        name: String?,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> ProjectRecord? {
        try await projectMutationCoordinator.createProject(
            deviceID: deviceID,
            lifecycle: lifecycle,
            performEnsure: {
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.ensureProject(cwd: cwd, name: name)
                }
            },
            onCommittedRefresh: {
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
        )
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
        try await projectMutationCoordinator.updateProject(
            deviceID: deviceID,
            projectID: projectID,
            name: name,
            pinned: pinned,
            archived: archived,
            lifecycle: lifecycle,
            performUpdate: {
                try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.updateProject(id: projectID, name: name, pinned: pinned, archived: archived)
                }
            },
            onCommittedRefresh: {
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
        )
    }

    @discardableResult
    func deleteProject(
        deviceID: String,
        projectID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> Bool {
        try await projectMutationCoordinator.deleteProject(
            deviceID: deviceID,
            projectID: projectID,
            lifecycle: lifecycle,
            performDelete: {
                _ = try await self.tunnels.withDeviceClient(for: deviceID) { client in
                    try await client.deleteProject(id: projectID)
                }
            },
            onCommittedRefresh: {
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
        )
    }

    func markAllSessionsRead(deviceID: String? = nil) async {
        let unreadItems = visibleMergedSessions.filter { item in
            item.unread && (deviceID == nil || item.deviceID == deviceID)
        }
        for item in unreadItems {
            await markSessionRead(deviceID: item.deviceID, sessionID: item.sessionID)
        }
    }

    func refreshDeviceProjects(deviceID: String) async {
        let refreshToken = projectsStore.beginRefresh(deviceID: deviceID)
        do {
            let resp = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.listProjects(includeArchived: true)
            }
            if projectsStore.applyRefreshSnapshot(refreshToken, projects: resp.projects) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
        } catch {
            // Keep existing project list on transient offline state.
        }
    }
}
