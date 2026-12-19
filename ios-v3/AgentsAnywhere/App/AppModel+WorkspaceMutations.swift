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

    func ensureProjectID(deviceID: String, cwd: String, name: String) async throws -> String {
        if let existing = deviceProjects[deviceID]?.first(where: { !$0.archived && SidebarTree.projectCwdOf($0.cwd) == SidebarTree.projectCwdOf(cwd) }) {
            return existing.id
        }
        let created = try await createProject(deviceID: deviceID, cwd: cwd, name: name)
        return created.id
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

        let targetID = try await ensureProjectID(deviceID: project.deviceID, cwd: project.cwd, name: project.name)
        var without = samePartition
        without.remove(at: fromIndex)
        let insertAt = min(toIndex, without.count)
        let prevProj = insertAt > 0 ? without[insertAt - 1] : nil
        let nextProj = insertAt < without.count ? without[insertAt] : nil
        let prevID: String? = if let prevProj {
            try await ensureProjectID(deviceID: prevProj.deviceID, cwd: prevProj.cwd, name: prevProj.name)
        } else { nil }
        let nextID: String? = if let nextProj {
            try await ensureProjectID(deviceID: nextProj.deviceID, cwd: nextProj.cwd, name: nextProj.name)
        } else { nil }

        let devID = project.deviceID
        let shouldSetManual = !project.pinned && deviceSortModes[devID] != .manual
        let token = projectsStore.beginReorder(deviceID: devID, projectID: targetID)
        do {
            let reordered = try await tunnels.withDeviceClient(for: devID) { client in
                let updated = try await client.reorderProject(id: targetID, prevID: prevID, nextID: nextID)
                if shouldSetManual {
                    _ = try? await client.updateSettings(sortMode: "manual")
                }
                return updated
            }
            guard projectsStore.commitMutation(
                token,
                updatedRecord: ProjectsListResponseProjectRecord(projectRecord: reordered)
            ) else {
                return
            }
            syncDeviceProjectsFromStore(deviceID: devID)
            if shouldSetManual {
                deviceSortModes[devID] = .manual
            }
            await refreshDeviceProjects(deviceID: devID)
        } catch {
            if projectsStore.rollbackMutation(token) {
                syncDeviceProjectsFromStore(deviceID: devID)
            }
            throw error
        }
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
        try await tunnels.withDeviceClient(for: devID) { client in
            _ = try await client.reorderSession(sessionID: sessID, prevID: prevID, nextID: nextID)
            if shouldSetManual {
                _ = try? await client.updateSettings(sortMode: "manual")
            }
        }
        if shouldSetManual {
            deviceSortModes[devID] = .manual
        }
        await refreshDeviceSessionsDirect(deviceID: devID)
    }

    func setDeviceSortMode(deviceID: String, mode: SessionSortMode) async {
        deviceSortModes[deviceID] = mode
        let rawMode = mode.rawValue
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.updateSettings(sortMode: rawMode)
            }
            await refreshDeviceProjects(deviceID: deviceID)
            if mode == .manual {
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

    func hideProject(
        deviceID: String,
        projectID: String?,
        cwd: String,
        name: String
    ) async throws -> String {
        let pid: String
        if let projectID {
            pid = projectID
        } else {
            pid = try await ensureProjectID(deviceID: deviceID, cwd: cwd, name: name)
        }
        try await updateProject(deviceID: deviceID, projectID: pid, pinned: false, archived: true)
        return pid
    }

    func unhideProject(deviceID: String, projectID: String) async throws {
        try await updateProject(deviceID: deviceID, projectID: projectID, archived: false)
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
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                if shouldUnpin {
                    _ = try? await client.setSessionPinned(sessionID: sessionID, pinned: false)
                }
                return try await client.setSessionArchived(sessionID: sessionID, archived: hidden, alsoAgent: false)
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
                    let parentBefore = deviceProjects[deviceID]?.first(where: { $0.id == hiddenParent.id })
                    try await unhideProject(deviceID: deviceID, projectID: hiddenParent.id)
                    restoredParent = deviceProjects[deviceID]?.first(where: { $0.id == hiddenParent.id }) ?? parentBefore
                }
            }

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

    func createProject(deviceID: String, cwd: String, name: String?) async throws -> ProjectRecord {
        let token = projectsStore.beginCreate(deviceID: deviceID)
        do {
            let created = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.ensureProject(cwd: cwd, name: name)
            }
            if projectsStore.commitMutation(
                token,
                updatedRecord: ProjectsListResponseProjectRecord(projectRecord: created)
            ) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
                await refreshDeviceProjects(deviceID: deviceID)
            }
            return created
        } catch {
            if projectsStore.rollbackMutation(token) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
            throw error
        }
    }

    func updateProject(
        deviceID: String,
        projectID: String,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil
    ) async throws {
        let token = projectsStore.beginPatch(
            deviceID: deviceID,
            projectID: projectID,
            name: name,
            pinned: pinned,
            archived: archived
        )
        syncDeviceProjectsFromStore(deviceID: deviceID)
        do {
            let updated = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.updateProject(id: projectID, name: name, pinned: pinned, archived: archived)
            }
            if projectsStore.commitMutation(
                token,
                updatedRecord: ProjectsListResponseProjectRecord(projectRecord: updated)
            ) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
                await refreshDeviceProjects(deviceID: deviceID)
            }
        } catch {
            if projectsStore.rollbackMutation(token) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
            throw error
        }
    }

    func deleteProject(deviceID: String, projectID: String) async throws {
        let token = projectsStore.beginDelete(deviceID: deviceID, projectID: projectID)
        syncDeviceProjectsFromStore(deviceID: deviceID)
        do {
            _ = try await tunnels.withDeviceClient(for: deviceID) { client in
                try await client.deleteProject(id: projectID)
            }
            if projectsStore.commitMutation(token) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
                await refreshDeviceProjects(deviceID: deviceID)
            }
        } catch {
            if projectsStore.rollbackMutation(token) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
            throw error
        }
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
