// Versioned per-account / per-device project list store guarding against stale snapshot overwrites
// and coarse whole-list rollbacks during concurrent refresh / watch / mutation races.
//
// Invariants:
// - `accountEpoch` bumps on `resetAll()` (sign-out / workspace switch) so no in-flight refresh or
//   watch snapshot from a prior account can ever land in the new workspace.
// - Explicit per-device `mutationVersions` & `watchVersions` counters reject any refresh snapshot
//   or initial watch snapshot started before a mutation (`create` / `update` / `delete` / `reorder`
//   / `clearDevice`) or before a newer `projects_updated` push, regardless of `updatedAt`.
// - Active optimistic mutations (`patch` / `delete`) live as ordered overlays on top of authoritative
//   `baseProjects`, so failure rollback drops ONLY the failed mutation token without clobbering
//   concurrent edits to other projects or concurrent watch updates.

import Foundation

public extension ProjectsListResponseProjectRecord {
    init(projectRecord: ProjectRecord) {
        self.init(
            id: projectRecord.id,
            cwd: projectRecord.cwd,
            name: projectRecord.name,
            pinned: projectRecord.pinned,
            sortKey: projectRecord.sortKey,
            archived: projectRecord.archived,
            manual: projectRecord.manual,
            createdAt: projectRecord.createdAt,
            updatedAt: projectRecord.updatedAt
        )
    }
}

public struct ProjectRefreshToken: Sendable, Hashable {
    public let accountEpoch: UInt64
    public let deviceID: String
    public let refreshSeq: UInt64
    public let startMutationVersion: UInt64
    public let startWatchVersion: UInt64
    public let deviceGeneration: UInt64

    public init(
        accountEpoch: UInt64,
        deviceID: String,
        refreshSeq: UInt64,
        startMutationVersion: UInt64,
        startWatchVersion: UInt64,
        deviceGeneration: UInt64 = 0
    ) {
        self.accountEpoch = accountEpoch
        self.deviceID = deviceID
        self.refreshSeq = refreshSeq
        self.startMutationVersion = startMutationVersion
        self.startWatchVersion = startWatchVersion
        self.deviceGeneration = deviceGeneration
    }
}

public struct ProjectWatchStreamToken: Sendable, Hashable {
    public let accountEpoch: UInt64
    public let deviceID: String
    public let streamSeq: UInt64
    public let startMutationVersion: UInt64
    public let deviceGeneration: UInt64

    public init(
        accountEpoch: UInt64,
        deviceID: String,
        streamSeq: UInt64,
        startMutationVersion: UInt64,
        deviceGeneration: UInt64 = 0
    ) {
        self.accountEpoch = accountEpoch
        self.deviceID = deviceID
        self.streamSeq = streamSeq
        self.startMutationVersion = startMutationVersion
        self.deviceGeneration = deviceGeneration
    }
}

public struct ProjectMutationToken: Sendable, Hashable {
    public let id: UInt64
    public let accountEpoch: UInt64
    public let deviceID: String
    public let deviceGeneration: UInt64

    public init(
        id: UInt64,
        accountEpoch: UInt64,
        deviceID: String,
        deviceGeneration: UInt64 = 0
    ) {
        self.id = id
        self.accountEpoch = accountEpoch
        self.deviceID = deviceID
        self.deviceGeneration = deviceGeneration
    }
}

/// Frozen `(accountEpoch, deviceID, deviceGeneration)` snapshot captured at the start of a
/// single-step or multi-step (compound) project mutation so every intermediate `await` boundary
/// can verify the account & device lifecycle has not changed before dispatching the next write RPC.
public struct ProjectDeviceLifecycleToken: Sendable, Hashable {
    public let accountEpoch: UInt64
    public let deviceID: String
    public let deviceGeneration: UInt64

    public init(
        accountEpoch: UInt64,
        deviceID: String,
        deviceGeneration: UInt64
    ) {
        self.accountEpoch = accountEpoch
        self.deviceID = deviceID
        self.deviceGeneration = deviceGeneration
    }
}

public struct DeviceProjectsStore: Sendable {
    private enum PendingMutation: Sendable, Hashable {
        case patch(id: UInt64, projectID: String, name: String?, pinned: Bool?, archived: Bool?)
        case delete(id: UInt64, projectID: String)
        case create(id: UInt64)
        case reorder(id: UInt64, projectID: String)

        var id: UInt64 {
            switch self {
            case .patch(let id, _, _, _, _),
                 .delete(let id, _),
                 .create(let id),
                 .reorder(let id, _):
                return id
            }
        }
    }

    public private(set) var accountEpoch: UInt64 = 0
    private var baseProjects: [String: [ProjectsListResponseProjectRecord]] = [:]
    private var deviceGenerations: [String: UInt64] = [:]
    private var mutationVersions: [String: UInt64] = [:]
    private var watchVersions: [String: UInt64] = [:]
    private var lastAppliedRefreshSeq: [String: UInt64] = [:]
    private var lastOpenedWatchStreamSeq: [String: UInt64] = [:]
    private var pendingMutations: [String: [PendingMutation]] = [:]
    private var nextRefreshSeq: UInt64 = 0
    private var nextWatchStreamSeq: UInt64 = 0
    private var nextMutationID: UInt64 = 0

    public init() {}

    // MARK: - Queries

    /// Returns the effective projects list for `deviceID` (authoritative base + active optimistic
    /// overlays), or `nil` if no authoritative snapshot or created project has loaded yet.
    public func projects(for deviceID: String) -> [ProjectsListResponseProjectRecord]? {
        guard var list = baseProjects[deviceID] else { return nil }
        guard let pending = pendingMutations[deviceID], !pending.isEmpty else {
            return list
        }
        for mutation in pending {
            switch mutation {
            case .patch(_, let projectID, let name, let pinned, let archived):
                if let idx = list.firstIndex(where: { $0.id == projectID }) {
                    if let name { list[idx].name = name }
                    if let pinned { list[idx].pinned = pinned }
                    if let archived { list[idx].archived = archived }
                }
            case .delete(_, let projectID):
                list.removeAll { $0.id == projectID }
            case .create, .reorder:
                break
            }
        }
        return list
    }

    public func allProjects() -> [String: [ProjectsListResponseProjectRecord]] {
        var result: [String: [ProjectsListResponseProjectRecord]] = [:]
        result.reserveCapacity(baseProjects.count)
        for deviceID in baseProjects.keys {
            if let resolved = projects(for: deviceID) {
                result[deviceID] = resolved
            }
        }
        return result
    }

    public func deviceGeneration(for deviceID: String) -> UInt64 {
        deviceGenerations[deviceID, default: 0]
    }

    public func isCurrentDeviceLifecycle(_ token: ProjectRefreshToken) -> Bool {
        token.accountEpoch == accountEpoch &&
            deviceGenerations[token.deviceID, default: 0] == token.deviceGeneration
    }

    public func isCurrentDeviceLifecycle(_ token: ProjectWatchStreamToken) -> Bool {
        token.accountEpoch == accountEpoch &&
            deviceGenerations[token.deviceID, default: 0] == token.deviceGeneration
    }

    public func isCurrentDeviceLifecycle(_ token: ProjectMutationToken) -> Bool {
        token.accountEpoch == accountEpoch &&
            deviceGenerations[token.deviceID, default: 0] == token.deviceGeneration
    }

    public func captureDeviceLifecycle(deviceID: String) -> ProjectDeviceLifecycleToken {
        ProjectDeviceLifecycleToken(
            accountEpoch: accountEpoch,
            deviceID: deviceID,
            deviceGeneration: deviceGenerations[deviceID, default: 0]
        )
    }

    public func isCurrentDeviceLifecycle(_ token: ProjectDeviceLifecycleToken) -> Bool {
        token.accountEpoch == accountEpoch &&
            deviceGenerations[token.deviceID, default: 0] == token.deviceGeneration
    }

    public func mutationVersion(for deviceID: String) -> UInt64 {
        mutationVersions[deviceID, default: 0]
    }

    public func watchVersion(for deviceID: String) -> UInt64 {
        watchVersions[deviceID, default: 0]
    }

    // MARK: - Lifecycle

    /// Invalidates all in-flight refreshes, watch streams, and pending mutations (e.g. sign-out or workspace switch).
    public mutating func resetAll() {
        accountEpoch &+= 1
        baseProjects.removeAll()
        deviceGenerations.removeAll()
        mutationVersions.removeAll()
        watchVersions.removeAll()
        lastAppliedRefreshSeq.removeAll()
        lastOpenedWatchStreamSeq.removeAll()
        pendingMutations.removeAll()
    }

    /// Clears cached projects for a single removed/unpaired/downgraded device and bumps its lifecycle
    /// generation + versions so no in-flight refresh, watch event, or late mutation commit can
    /// resurrect stale state for that device.
    public mutating func clearDevice(_ deviceID: String) {
        baseProjects.removeValue(forKey: deviceID)
        pendingMutations.removeValue(forKey: deviceID)
        deviceGenerations[deviceID, default: 0] &+= 1
        mutationVersions[deviceID, default: 0] &+= 1
        watchVersions[deviceID, default: 0] &+= 1
        nextWatchStreamSeq &+= 1
        lastOpenedWatchStreamSeq[deviceID] = nextWatchStreamSeq
    }

    // MARK: - Snapshots & Watch Streams

    /// Captures the current account epoch and per-device generation/mutation/watch versions BEFORE starting a refresh RPC.
    public mutating func beginRefresh(deviceID: String) -> ProjectRefreshToken {
        nextRefreshSeq &+= 1
        return ProjectRefreshToken(
            accountEpoch: accountEpoch,
            deviceID: deviceID,
            refreshSeq: nextRefreshSeq,
            startMutationVersion: mutationVersions[deviceID, default: 0],
            startWatchVersion: watchVersions[deviceID, default: 0],
            deviceGeneration: deviceGenerations[deviceID, default: 0]
        )
    }

    /// Captures per-device refresh tokens for a multi-device refresh batch.
    public mutating func beginRefresh(deviceIDs: [String]) -> [String: ProjectRefreshToken] {
        var tokens: [String: ProjectRefreshToken] = [:]
        tokens.reserveCapacity(deviceIDs.count)
        for deviceID in deviceIDs {
            tokens[deviceID] = beginRefresh(deviceID: deviceID)
        }
        return tokens
    }

    /// Applies a refresh snapshot ONLY if no workspace reset, device clear, local mutation, live watch update,
    /// or newer refresh superseded `token`. Returns `true` when accepted.
    @discardableResult
    public mutating func applyRefreshSnapshot(
        _ token: ProjectRefreshToken,
        projects: [ProjectsListResponseProjectRecord]
    ) -> Bool {
        guard isCurrentDeviceLifecycle(token) else { return false }
        guard mutationVersions[token.deviceID, default: 0] == token.startMutationVersion else { return false }
        guard watchVersions[token.deviceID, default: 0] == token.startWatchVersion else { return false }
        guard token.refreshSeq > lastAppliedRefreshSeq[token.deviceID, default: 0] else { return false }
        baseProjects[token.deviceID] = projects
        lastAppliedRefreshSeq[token.deviceID] = token.refreshSeq
        return true
    }

    /// Registers a newly opened `aa.v3.Device/watch` stream for `deviceID`.
    public mutating func beginWatchStream(deviceID: String) -> ProjectWatchStreamToken {
        nextWatchStreamSeq &+= 1
        lastOpenedWatchStreamSeq[deviceID] = nextWatchStreamSeq
        return ProjectWatchStreamToken(
            accountEpoch: accountEpoch,
            deviceID: deviceID,
            streamSeq: nextWatchStreamSeq,
            startMutationVersion: mutationVersions[deviceID, default: 0],
            deviceGeneration: deviceGenerations[deviceID, default: 0]
        )
    }

    /// Applies the initial `"snapshot"` event of a device watch stream ONLY if the stream is still
    /// current and no mutation began after the stream was opened.
    @discardableResult
    public mutating func applyWatchSnapshot(
        _ token: ProjectWatchStreamToken,
        projects: [ProjectsListResponseProjectRecord]
    ) -> Bool {
        guard isCurrentDeviceLifecycle(token) else { return false }
        guard lastOpenedWatchStreamSeq[token.deviceID] == token.streamSeq else { return false }
        guard mutationVersions[token.deviceID, default: 0] == token.startMutationVersion else { return false }
        baseProjects[token.deviceID] = projects
        watchVersions[token.deviceID, default: 0] &+= 1
        return true
    }

    /// Applies a live `"projects_updated"` push event from the active device watch stream.
    /// Any still-in-flight local optimistic mutations stay overlaid on top until they commit or roll back,
    /// and `watchVersions` advances so earlier in-flight refreshes are discarded.
    @discardableResult
    public mutating func applyWatchProjectsUpdated(
        _ token: ProjectWatchStreamToken,
        projects: [ProjectsListResponseProjectRecord]
    ) -> Bool {
        guard isCurrentDeviceLifecycle(token) else { return false }
        guard lastOpenedWatchStreamSeq[token.deviceID] == token.streamSeq else { return false }
        baseProjects[token.deviceID] = projects
        watchVersions[token.deviceID, default: 0] &+= 1
        return true
    }

    // MARK: - Optimistic Mutations & Narrow Rollbacks

    public mutating func beginPatch(
        deviceID: String,
        projectID: String,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil
    ) -> ProjectMutationToken {
        enqueueMutation(deviceID: deviceID) { id in
            .patch(id: id, projectID: projectID, name: name, pinned: pinned, archived: archived)
        }
    }

    public mutating func beginDelete(deviceID: String, projectID: String) -> ProjectMutationToken {
        enqueueMutation(deviceID: deviceID) { id in
            .delete(id: id, projectID: projectID)
        }
    }

    public mutating func beginCreate(deviceID: String) -> ProjectMutationToken {
        enqueueMutation(deviceID: deviceID) { id in
            .create(id: id)
        }
    }

    public mutating func beginReorder(deviceID: String, projectID: String) -> ProjectMutationToken {
        enqueueMutation(deviceID: deviceID) { id in
            .reorder(id: id, projectID: projectID)
        }
    }

    /// Commits a succeeded mutation into `baseProjects`, drops its pending overlay, and advances
    /// `mutationVersions` ONLY if the account epoch and device lifecycle generation still match AND
    /// the pending mutation token is still registered. Returns `false` with zero writes when stale.
    @discardableResult
    public mutating func commitMutation(
        _ token: ProjectMutationToken,
        updatedRecord: ProjectsListResponseProjectRecord? = nil
    ) -> Bool {
        guard isCurrentDeviceLifecycle(token) else { return false }
        guard let removed = removePendingMutation(deviceID: token.deviceID, id: token.id) else {
            return false
        }

        if let updatedRecord {
            var list = baseProjects[token.deviceID] ?? []
            if let idx = list.firstIndex(where: { $0.id == updatedRecord.id }) {
                list[idx] = updatedRecord
            } else {
                list.append(updatedRecord)
            }
            baseProjects[token.deviceID] = list
        } else {
            switch removed {
            case .patch(_, let projectID, let name, let pinned, let archived):
                if var list = baseProjects[token.deviceID],
                   let idx = list.firstIndex(where: { $0.id == projectID }) {
                    if let name { list[idx].name = name }
                    if let pinned { list[idx].pinned = pinned }
                    if let archived { list[idx].archived = archived }
                    baseProjects[token.deviceID] = list
                }
            case .delete(_, let projectID):
                if var list = baseProjects[token.deviceID] {
                    list.removeAll { $0.id == projectID }
                    baseProjects[token.deviceID] = list
                }
            case .create, .reorder:
                break
            }
        }

        mutationVersions[token.deviceID, default: 0] &+= 1
        return true
    }

    /// Rolls back ONLY the specific failed mutation identified by `token`, preserving all concurrent
    /// mutations to other projects (or other fields) and any concurrent watch updates.
    /// Returns `false` as a no-op if the account epoch, device generation, or pending token is stale.
    @discardableResult
    public mutating func rollbackMutation(_ token: ProjectMutationToken) -> Bool {
        guard isCurrentDeviceLifecycle(token) else { return false }
        guard removePendingMutation(deviceID: token.deviceID, id: token.id) != nil else {
            return false
        }
        mutationVersions[token.deviceID, default: 0] &+= 1
        return true
    }

    private mutating func enqueueMutation(
        deviceID: String,
        build: (UInt64) -> PendingMutation
    ) -> ProjectMutationToken {
        nextMutationID &+= 1
        let id = nextMutationID
        pendingMutations[deviceID, default: []].append(build(id))
        mutationVersions[deviceID, default: 0] &+= 1
        return ProjectMutationToken(
            id: id,
            accountEpoch: accountEpoch,
            deviceID: deviceID,
            deviceGeneration: deviceGenerations[deviceID, default: 0]
        )
    }

    private mutating func removePendingMutation(deviceID: String, id: UInt64) -> PendingMutation? {
        guard var queue = pendingMutations[deviceID],
              let idx = queue.firstIndex(where: { $0.id == id })
        else { return nil }
        let removed = queue.remove(at: idx)
        if queue.isEmpty {
            pendingMutations.removeValue(forKey: deviceID)
        } else {
            pendingMutations[deviceID] = queue
        }
        return removed
    }
}

/// Lifecycle-guarded coordinator for single-step and multi-step (compound) project mutations
/// (`ensureProject` -> `updateProject`, `ensureProject` -> `reorderProject` -> `updateSettings`,
/// `createProject`, `deleteProject`, etc.).
///
/// Captures a frozen `(accountEpoch, deviceGeneration)` token at entry and re-verifies BOTH
/// `DeviceProjectsStore.isCurrentDeviceLifecycle` AND `isDevicePresent` before EVERY write RPC
/// and before committing results. If invalidated mid-flight, the compound operation aborts
/// immediately without dispatching any follow-up write RPC.
@MainActor
public final class ProjectMutationCoordinator {
    private let readStore: () -> DeviceProjectsStore
    private let writeStore: ((inout DeviceProjectsStore) -> Void) -> Void
    private let isDevicePresent: (String) -> Bool
    private let onProjectsChanged: (String) -> Void

    public init(
        readStore: @escaping () -> DeviceProjectsStore,
        writeStore: @escaping ((inout DeviceProjectsStore) -> Void) -> Void,
        isDevicePresent: @escaping (String) -> Bool,
        onProjectsChanged: @escaping (String) -> Void
    ) {
        self.readStore = readStore
        self.writeStore = writeStore
        self.isDevicePresent = isDevicePresent
        self.onProjectsChanged = onProjectsChanged
    }

    public func captureLifecycle(deviceID: String) -> ProjectDeviceLifecycleToken {
        readStore().captureDeviceLifecycle(deviceID: deviceID)
    }

    public func isLifecycleCurrent(_ token: ProjectDeviceLifecycleToken) -> Bool {
        readStore().isCurrentDeviceLifecycle(token) && isDevicePresent(token.deviceID)
    }

    /// Creates / ensures a project record on `deviceID`.
    /// Returns `nil` (never the stale `ProjectRecord`) whenever `commitMutation` rejects the token
    /// or the frozen `(accountEpoch, deviceGeneration)` / device presence is invalidated, so callers
    /// cannot chain a follow-up write RPC onto an invalidated device or account.
    @discardableResult
    public func createProject(
        deviceID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil,
        performEnsure: () async throws -> ProjectRecord,
        onCommittedRefresh: (() async -> Void)? = nil
    ) async throws -> ProjectRecord? {
        let frozen = lifecycle ?? captureLifecycle(deviceID: deviceID)
        guard isLifecycleCurrent(frozen) else { return nil }

        var token: ProjectMutationToken?
        writeStore { token = $0.beginCreate(deviceID: deviceID) }
        guard let mutationToken = token else { return nil }

        do {
            let created = try await performEnsure()
            guard isLifecycleCurrent(frozen) else {
                rollbackIfPending(mutationToken)
                return nil
            }
            var committed = false
            writeStore {
                committed = $0.commitMutation(
                    mutationToken,
                    updatedRecord: ProjectsListResponseProjectRecord(projectRecord: created)
                )
            }
            guard committed else {
                return nil
            }
            onProjectsChanged(deviceID)
            if let onCommittedRefresh {
                await onCommittedRefresh()
            }
            guard isLifecycleCurrent(frozen) else {
                return nil
            }
            return created
        } catch {
            rollbackIfPending(mutationToken)
            if error is CancellationError {
                throw error
            }
            guard isLifecycleCurrent(frozen) else {
                return nil
            }
            throw error
        }
    }

    public func ensureProjectID(
        deviceID: String,
        existingProjectID: () -> String?,
        lifecycle: ProjectDeviceLifecycleToken? = nil,
        performEnsure: () async throws -> ProjectRecord,
        onCommittedRefresh: (() async -> Void)? = nil
    ) async throws -> String? {
        let frozen = lifecycle ?? captureLifecycle(deviceID: deviceID)
        guard isLifecycleCurrent(frozen) else { return nil }
        if let existing = existingProjectID() {
            return existing
        }
        guard let created = try await createProject(
            deviceID: deviceID,
            lifecycle: frozen,
            performEnsure: performEnsure,
            onCommittedRefresh: onCommittedRefresh
        ) else {
            return nil
        }
        guard isLifecycleCurrent(frozen) else { return nil }
        return created.id
    }

    @discardableResult
    public func updateProject(
        deviceID: String,
        projectID: String,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        lifecycle: ProjectDeviceLifecycleToken? = nil,
        performUpdate: () async throws -> ProjectRecord,
        onCommittedRefresh: (() async -> Void)? = nil
    ) async throws -> Bool {
        let frozen = lifecycle ?? captureLifecycle(deviceID: deviceID)
        guard isLifecycleCurrent(frozen) else { return false }

        var token: ProjectMutationToken?
        writeStore {
            token = $0.beginPatch(
                deviceID: deviceID,
                projectID: projectID,
                name: name,
                pinned: pinned,
                archived: archived
            )
        }
        guard let mutationToken = token else { return false }
        onProjectsChanged(deviceID)

        do {
            let updated = try await performUpdate()
            guard isLifecycleCurrent(frozen) else {
                rollbackIfPending(mutationToken)
                return false
            }
            var committed = false
            writeStore {
                committed = $0.commitMutation(
                    mutationToken,
                    updatedRecord: ProjectsListResponseProjectRecord(projectRecord: updated)
                )
            }
            guard committed else {
                return false
            }
            onProjectsChanged(deviceID)
            if let onCommittedRefresh {
                await onCommittedRefresh()
            }
            return isLifecycleCurrent(frozen)
        } catch {
            rollbackIfPending(mutationToken)
            if error is CancellationError {
                throw error
            }
            guard isLifecycleCurrent(frozen) else {
                return false
            }
            throw error
        }
    }

    /// Compound `ensureProject` (when `projectID == nil`) -> `updateProject` mutation guarded by a
    /// single frozen `(accountEpoch, deviceGeneration)` token across both steps.
    @discardableResult
    public func ensureAndUpdateProject(
        deviceID: String,
        projectID: String?,
        existingProjectID: () -> String?,
        name: String? = nil,
        pinned: Bool? = nil,
        archived: Bool? = nil,
        lifecycle: ProjectDeviceLifecycleToken? = nil,
        performEnsure: () async throws -> ProjectRecord,
        performUpdate: (String) async throws -> ProjectRecord,
        onCommittedRefresh: (() async -> Void)? = nil
    ) async throws -> String? {
        let frozen = lifecycle ?? captureLifecycle(deviceID: deviceID)
        guard isLifecycleCurrent(frozen) else { return nil }

        let resolvedID: String
        if let projectID {
            resolvedID = projectID
        } else {
            guard let ensured = try await ensureProjectID(
                deviceID: deviceID,
                existingProjectID: existingProjectID,
                lifecycle: frozen,
                performEnsure: performEnsure,
                onCommittedRefresh: onCommittedRefresh
            ) else {
                return nil
            }
            resolvedID = ensured
        }

        // Re-verify frozen lifecycle BEFORE dispatching follow-up `updateProject`.
        guard isLifecycleCurrent(frozen) else { return nil }

        let updated = try await updateProject(
            deviceID: deviceID,
            projectID: resolvedID,
            name: name,
            pinned: pinned,
            archived: archived,
            lifecycle: frozen,
            performUpdate: { try await performUpdate(resolvedID) },
            onCommittedRefresh: onCommittedRefresh
        )
        guard updated, isLifecycleCurrent(frozen) else { return nil }
        return resolvedID
    }

    @discardableResult
    public func deleteProject(
        deviceID: String,
        projectID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil,
        performDelete: () async throws -> Void,
        onCommittedRefresh: (() async -> Void)? = nil
    ) async throws -> Bool {
        let frozen = lifecycle ?? captureLifecycle(deviceID: deviceID)
        guard isLifecycleCurrent(frozen) else { return false }

        var token: ProjectMutationToken?
        writeStore {
            token = $0.beginDelete(deviceID: deviceID, projectID: projectID)
        }
        guard let mutationToken = token else { return false }
        onProjectsChanged(deviceID)

        do {
            try await performDelete()
            guard isLifecycleCurrent(frozen) else {
                rollbackIfPending(mutationToken)
                return false
            }
            var committed = false
            writeStore { committed = $0.commitMutation(mutationToken) }
            guard committed else {
                return false
            }
            onProjectsChanged(deviceID)
            if let onCommittedRefresh {
                await onCommittedRefresh()
            }
            return isLifecycleCurrent(frozen)
        } catch {
            rollbackIfPending(mutationToken)
            if error is CancellationError {
                throw error
            }
            guard isLifecycleCurrent(frozen) else {
                return false
            }
            throw error
        }
    }

    /// Compound `ensureProject` (target / prev / next) -> `reorderProject` -> optional follow-up
    /// (`updateSettings` / refresh) guarded by one frozen `(accountEpoch, deviceGeneration)` token.
    @discardableResult
    public func reorderProject(
        deviceID: String,
        lifecycle: ProjectDeviceLifecycleToken? = nil,
        resolveTarget: (ProjectDeviceLifecycleToken) async throws -> String?,
        resolvePrev: ((ProjectDeviceLifecycleToken) async throws -> String?)? = nil,
        resolveNext: ((ProjectDeviceLifecycleToken) async throws -> String?)? = nil,
        performReorder: (String, String?, String?) async throws -> ProjectRecord,
        afterCommit: ((ProjectDeviceLifecycleToken) async -> Void)? = nil
    ) async throws -> Bool {
        let frozen = lifecycle ?? captureLifecycle(deviceID: deviceID)
        guard isLifecycleCurrent(frozen) else { return false }

        guard let targetID = try await resolveTarget(frozen),
              isLifecycleCurrent(frozen)
        else { return false }

        let prevID: String?
        if let resolvePrev {
            guard let resolved = try await resolvePrev(frozen),
                  isLifecycleCurrent(frozen)
            else { return false }
            prevID = resolved
        } else {
            prevID = nil
        }

        let nextID: String?
        if let resolveNext {
            guard let resolved = try await resolveNext(frozen),
                  isLifecycleCurrent(frozen)
            else { return false }
            nextID = resolved
        } else {
            nextID = nil
        }

        guard isLifecycleCurrent(frozen) else { return false }

        var token: ProjectMutationToken?
        writeStore {
            token = $0.beginReorder(deviceID: deviceID, projectID: targetID)
        }
        guard let mutationToken = token else { return false }

        do {
            let reordered = try await performReorder(targetID, prevID, nextID)
            guard isLifecycleCurrent(frozen) else {
                rollbackIfPending(mutationToken)
                return false
            }
            var committed = false
            writeStore {
                committed = $0.commitMutation(
                    mutationToken,
                    updatedRecord: ProjectsListResponseProjectRecord(projectRecord: reordered)
                )
            }
            guard committed else {
                return false
            }
            onProjectsChanged(deviceID)
            guard isLifecycleCurrent(frozen) else { return false }
            if let afterCommit {
                await afterCommit(frozen)
            }
            return isLifecycleCurrent(frozen)
        } catch {
            rollbackIfPending(mutationToken)
            if error is CancellationError {
                throw error
            }
            guard isLifecycleCurrent(frozen) else {
                return false
            }
            throw error
        }
    }

    private func rollbackIfPending(_ token: ProjectMutationToken) {
        var rolledBack = false
        writeStore { rolledBack = $0.rollbackMutation(token) }
        if rolledBack {
            onProjectsChanged(token.deviceID)
        }
    }
}
