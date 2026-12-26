// Thin UI shell forwarders delegating all optimistic project & session mutations to pure Core
// `AppKernel.workspaceSyncEngine` (`AAClientCore/Sync/WorkspaceSyncMutations.swift`).

import AAClientCore
import Foundation

@MainActor
extension AppModel {
    func captureProjectDeviceLifecycle(deviceID: String) -> ProjectDeviceLifecycleToken {
        kernel.workspaceSyncEngine.captureProjectDeviceLifecycle(deviceID: deviceID)
    }

    func isProjectDeviceLifecycleCurrent(_ token: ProjectDeviceLifecycleToken) -> Bool {
        kernel.workspaceSyncEngine.isProjectDeviceLifecycleCurrent(token)
    }

    func ensureProjectID(
        deviceID: String,
        cwd: String,
        name: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        try await kernel.workspaceSyncEngine.ensureProjectID(deviceID: deviceID, cwd: cwd, name: name, lifecycle: lifecycle)
    }

    func reorderProject(_ project: ResolvedSidebarProject, within list: [ResolvedSidebarProject], toIndex: Int) async throws {
        try await kernel.workspaceSyncEngine.reorderProject(project, within: list, toIndex: toIndex)
    }

    func reorderSession(_ session: MergedSessionItem, within list: [MergedSessionItem], toIndex: Int) async throws {
        try await kernel.workspaceSyncEngine.reorderSession(session, within: list, toIndex: toIndex)
    }

    func setDeviceSortMode(deviceID: String, mode: SessionSortMode) async {
        await kernel.workspaceSyncEngine.setDeviceSortMode(deviceID: deviceID, mode: mode)
    }

    func toggleSessionPinned(_ item: MergedSessionItem) async {
        await kernel.workspaceSyncEngine.toggleSessionPinned(item)
    }

    func markSessionRead(deviceID: String, sessionID: String) async {
        await kernel.workspaceSyncEngine.markSessionRead(deviceID: deviceID, sessionID: sessionID)
    }

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        try await kernel.workspaceSyncEngine.renameSession(deviceID: deviceID, sessionID: sessionID, title: title)
    }

    @discardableResult
    func hideProject(
        deviceID: String,
        projectID: String?,
        cwd: String,
        name: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> String? {
        try await kernel.workspaceSyncEngine.hideProject(
            deviceID: deviceID, projectID: projectID, cwd: cwd, name: name, lifecycle: lifecycle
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
        try await kernel.workspaceSyncEngine.renameProject(
            deviceID: deviceID, projectID: projectID, cwd: cwd, currentName: currentName, newName: newName, lifecycle: lifecycle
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
        try await kernel.workspaceSyncEngine.setProjectPinned(
            deviceID: deviceID, projectID: projectID, cwd: cwd, name: name, pinned: pinned, lifecycle: lifecycle
        )
    }

    @discardableResult
    func unhideProject(
        deviceID: String,
        projectID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> Bool {
        try await kernel.workspaceSyncEngine.unhideProject(deviceID: deviceID, projectID: projectID, lifecycle: lifecycle)
    }

    @discardableResult
    func setSessionHidden(
        deviceID: String,
        sessionID: String,
        hidden: Bool,
        unpin: Bool? = nil
    ) async throws -> ProjectsListResponseProjectRecord? {
        try await kernel.workspaceSyncEngine.setSessionHidden(deviceID: deviceID, sessionID: sessionID, hidden: hidden, unpin: unpin)
    }

    func deleteSession(deviceID: String, sessionID: String) async throws {
        try await kernel.workspaceSyncEngine.deleteSession(deviceID: deviceID, sessionID: sessionID)
    }

    @discardableResult
    func createProject(
        deviceID: String,
        cwd: String,
        name: String?,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> ProjectRecord? {
        try await kernel.workspaceSyncEngine.createProject(deviceID: deviceID, cwd: cwd, name: name, lifecycle: lifecycle)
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
        try await kernel.workspaceSyncEngine.updateProject(
            deviceID: deviceID, projectID: projectID, name: name, pinned: pinned, archived: archived, lifecycle: lifecycle
        )
    }

    @discardableResult
    func deleteProject(
        deviceID: String,
        projectID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil
    ) async throws -> Bool {
        try await kernel.workspaceSyncEngine.deleteProject(deviceID: deviceID, projectID: projectID, lifecycle: lifecycle)
    }

    func markAllSessionsRead(deviceID: String? = nil) async {
        let unreadItems = visibleMergedSessions.filter { item in
            item.unread && (deviceID == nil || item.deviceID == deviceID)
        }
        await kernel.workspaceSyncEngine.markAllSessionsRead(sessions: unreadItems)
    }

    func refreshDeviceProjects(deviceID: String) async {
        await kernel.workspaceSyncEngine.refreshDeviceProjects(deviceID: deviceID)
    }
}
