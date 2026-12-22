// Cross-device session merging aligned with `contracts/aa-v3/session-merge-vectors.json`
// and `docs/v3/next-architecture-proposal.md` §7.3 (`recent` vs `manual` sort modes).

import Foundation

public enum SessionMergeSource: String, Codable, Sendable, Hashable {
    case controlPlane = "control_plane"
    case clientTunnel = "client_tunnel"
}

public enum SessionSortMode: String, Codable, Sendable, Hashable {
    case recent
    case manual
}

public struct MergedSessionItem: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var agent: String
    public var deviceID: String
    public var cwd: String
    public var state: String
    public var unread: Bool
    public var pinned: Bool
    public var archived: Bool
    public var hidden: Bool
    public var sortKey: String?
    public var lastActorRole: String?
    public var lastActorUserID: String?
    public var lastInterruptedAt: String?
    public var todoDone: Int?
    public var todoTotal: Int?
    public var todoDetail: String?
    public var pendingInteractions: [AAPPendingInteractionSummary]
    public var projectRoot: String?
    public var projectName: String?
    public var updatedAt: String

    /// True when the conversation is explicitly hidden by the user (`archived`) or internally suppressed (`hidden`).
    public var isHiddenByMeta: Bool {
        hidden || archived
    }

    public var projectCwd: String {
        SidebarTree.projectCwdOf(projectRoot?.trimmingCharacters(in: .whitespacesAndNewlines).flatMap { $0.isEmpty ? nil : $0 } ?? cwd)
    }

    public var projectDisplayName: String {
        let name = projectName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? SidebarTree.projectName(projectCwd) : name
    }

    public var hasBlockingPendingInteraction: Bool {
        pendingInteractions.contains { $0.blocking }
    }

    public var hasPendingNonBlockingQuestion: Bool {
        pendingInteractions.contains { $0.isNonBlockingQuestion }
    }

    public var primaryPendingApproval: AAPPendingInteractionSummary? {
        pendingInteractions.first { $0.blocking }
    }

    public var primaryPendingQuestion: AAPPendingInteractionSummary? {
        pendingInteractions.first { $0.isNonBlockingQuestion }
    }

    enum CodingKeys: String, CodingKey {
        case id, title, agent, cwd, state, unread, pinned, archived, hidden
        case deviceID = "device_id"
        case sortKey = "sort_key"
        case lastActorRole = "last_actor_role"
        case lastActorUserID = "last_actor_user_id"
        case lastInterruptedAt = "last_interrupted_at"
        case todoDone = "todo_done"
        case todoTotal = "todo_total"
        case todoDetail = "todo_detail"
        case pendingInteractions = "pending_interactions"
        case projectRoot = "project_root"
        case projectName = "project_name"
        case updatedAt = "updated_at"
    }

    public init(
        id: String,
        title: String,
        agent: String,
        deviceID: String,
        cwd: String,
        state: String,
        unread: Bool = false,
        pinned: Bool = false,
        archived: Bool = false,
        hidden: Bool = false,
        sortKey: String? = nil,
        lastActorRole: String? = nil,
        lastActorUserID: String? = nil,
        lastInterruptedAt: String? = nil,
        todoDone: Int? = nil,
        todoTotal: Int? = nil,
        todoDetail: String? = nil,
        pendingInteractions: [AAPPendingInteractionSummary] = [],
        projectRoot: String? = nil,
        projectName: String? = nil,
        updatedAt: String
    ) {
        self.id = id
        self.title = title
        self.agent = agent
        self.deviceID = deviceID
        self.cwd = cwd
        self.state = state
        self.unread = unread
        self.pinned = pinned
        self.archived = archived
        self.hidden = hidden
        self.sortKey = sortKey
        self.lastActorRole = lastActorRole
        self.lastActorUserID = lastActorUserID
        self.lastInterruptedAt = lastInterruptedAt
        self.todoDone = todoDone
        self.todoTotal = todoTotal
        self.todoDetail = todoDetail
        self.pendingInteractions = pendingInteractions
        self.projectRoot = projectRoot
        self.projectName = projectName
        self.updatedAt = updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        agent = try c.decode(String.self, forKey: .agent)
        deviceID = try c.decode(String.self, forKey: .deviceID)
        cwd = try c.decode(String.self, forKey: .cwd)
        state = try c.decode(String.self, forKey: .state)
        unread = try c.decodeIfPresent(Bool.self, forKey: .unread) ?? false
        pinned = try c.decodeIfPresent(Bool.self, forKey: .pinned) ?? false
        archived = try c.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        hidden = try c.decodeIfPresent(Bool.self, forKey: .hidden) ?? false
        sortKey = try c.decodeIfPresent(String.self, forKey: .sortKey)
        lastActorRole = try c.decodeIfPresent(String.self, forKey: .lastActorRole)
        lastActorUserID = try c.decodeIfPresent(String.self, forKey: .lastActorUserID)
        lastInterruptedAt = try c.decodeIfPresent(String.self, forKey: .lastInterruptedAt)
        todoDone = try c.decodeIfPresent(Int.self, forKey: .todoDone)
        todoTotal = try c.decodeIfPresent(Int.self, forKey: .todoTotal)
        todoDetail = try c.decodeIfPresent(String.self, forKey: .todoDetail)
        pendingInteractions = try c.decodeIfPresent([AAPPendingInteractionSummary].self, forKey: .pendingInteractions) ?? []
        projectRoot = try c.decodeIfPresent(String.self, forKey: .projectRoot)
        projectName = try c.decodeIfPresent(String.self, forKey: .projectName)
        updatedAt = try c.decode(String.self, forKey: .updatedAt)
    }

    public init(summary: SessionSummary) {
        self.init(
            id: summary.id,
            title: summary.title,
            agent: summary.agent,
            deviceID: summary.deviceID,
            cwd: summary.cwd,
            state: summary.state,
            unread: summary.unread ?? false,
            pinned: summary.pinned ?? false,
            archived: summary.archived ?? false,
            hidden: summary.hidden ?? false,
            sortKey: nil,
            lastActorRole: nil,
            lastActorUserID: nil,
            lastInterruptedAt: nil,
            pendingInteractions: [],
            projectRoot: summary.projectRoot,
            projectName: summary.projectName,
            updatedAt: summary.updatedAt
        )
    }

    public init(aapSession: AAPSession, deviceID: String) {
        self.init(
            id: aapSession.id,
            title: aapSession.title,
            agent: aapSession.agent.id,
            deviceID: deviceID,
            cwd: aapSession.cwd ?? "",
            state: aapSession.status == "waiting_interaction" ? "waiting" : aapSession.status,
            unread: aapSession.isUnread,
            pinned: aapSession.isPinned,
            archived: aapSession.isArchived,
            hidden: aapSession.isHidden,
            sortKey: aapSession.sortKey,
            lastActorRole: aapSession.lastActorRole,
            lastActorUserID: aapSession.lastActorUserID,
            lastInterruptedAt: aapSession.lastInterruptedAt,
            todoDone: aapSession.todoDone,
            todoTotal: aapSession.todoTotal,
            todoDetail: aapSession.todoDetail,
            pendingInteractions: aapSession.pendingInteractions,
            projectRoot: aapSession.projectRoot,
            projectName: aapSession.projectName,
            updatedAt: aapSession.updatedAt
        )
    }
}

public struct DeviceSessionSlice: Codable, Sendable, Hashable {
    public var projects: [String]
    public var sessions: [MergedSessionItem]

    public init(projects: [String] = [], sessions: [MergedSessionItem] = []) {
        self.projects = projects
        self.sessions = sessions
    }
}

public struct DeviceSliceStatus: Codable, Sendable, Hashable {
    public var status: String // "ok" | "offline" | "timeout" | "error" | "encrypted"
    public var stale: Bool
    public var errorCode: String?
    public var errorMessage: String?

    enum CodingKeys: String, CodingKey {
        case status, stale
        case errorCode = "error_code"
        case errorMessage = "error_message"
    }

    public init(status: String, stale: Bool, errorCode: String? = nil, errorMessage: String? = nil) {
        self.status = status
        self.stale = stale
        self.errorCode = errorCode
        self.errorMessage = errorMessage
    }
}

public struct SessionMergeEvent: Sendable, Hashable {
    public var source: SessionMergeSource
    public var deviceID: String
    public var status: String
    public var value: DeviceSessionSlice?
    public var errorCode: String?
    public var errorMessage: String?

    public init(
        source: SessionMergeSource,
        deviceID: String,
        status: String,
        value: DeviceSessionSlice? = nil,
        errorCode: String? = nil,
        errorMessage: String? = nil
    ) {
        self.source = source
        self.deviceID = deviceID
        self.status = status
        self.value = value
        self.errorCode = errorCode
        self.errorMessage = errorMessage
    }
}

/// Opaque receipt returned by `SessionMerger.beginOptimisticPatch(...)` so an in-flight
/// optimistic session mutation can be cleanly committed on success or rolled back on failure
/// without clobbering concurrent mutations or unrelated sessions.
public struct SessionOptimisticPatchToken: Sendable, Hashable {
    public let rawValue: UInt64
    public let deviceID: String
    public let sessionID: String

    public init(rawValue: UInt64, deviceID: String, sessionID: String) {
        self.rawValue = rawValue
        self.deviceID = deviceID
        self.sessionID = sessionID
    }
}

/// Deterministic cross-device session merger enforcing encrypted-device anti-downgrade rules.
public struct SessionMerger: Sendable {
    private struct TitlePreview: Sendable, Hashable {
        let placeholder: String
        let preview: String
    }

    private struct OptimisticField<Value: Sendable & Hashable>: Sendable, Hashable {
        let token: UInt64
        let value: Value
    }

    private struct OptimisticOverlay: Sendable, Hashable {
        var title: OptimisticField<String>?
        var pinned: OptimisticField<Bool>?
        var unread: OptimisticField<Bool>?
        var archived: OptimisticField<Bool>?

        var isEmpty: Bool {
            title == nil && pinned == nil && unread == nil && archived == nil
        }
    }

    public private(set) var slices: [String: DeviceSessionSlice]
    public private(set) var deviceStates: [String: DeviceSliceStatus]
    public var localE2EEDevices: Set<String>
    private var liveTunnelDevices: Set<String> = []
    /// Local first-line previews for newly created sessions, kept strictly in memory (never written
    /// into `slices` or offline cache) and automatically cleared once the real title differs from `placeholder`.
    private var titlePreviews: [String: [String: TitlePreview]] = [:]
    /// Pending optimistic mutations (pin, unread, title, archived) overlaid in memory so re-sorting
    /// and unrelated watch events preserve them while failure rollbacks revert only the failed field.
    private var optimisticOverlays: [String: [String: OptimisticOverlay]] = [:]
    private var nextOptimisticToken: UInt64 = 0

    public init(
        initialCache: [String: DeviceSessionSlice] = [:],
        localE2EEDevices: Set<String> = []
    ) {
        self.slices = initialCache
        self.localE2EEDevices = localE2EEDevices
        var states: [String: DeviceSliceStatus] = [:]
        for deviceID in initialCache.keys {
            states[deviceID] = DeviceSliceStatus(status: "offline", stale: true)
        }
        self.deviceStates = states
    }

    public mutating func apply(_ event: SessionMergeEvent) {
        let deviceID = event.deviceID
        let isPinnedE2EE = localE2EEDevices.contains(deviceID)

        if event.source == .controlPlane {
            // Rule 4: Locally pinned encrypted devices NEVER accept plaintext control-plane slices.
            if isPinnedE2EE && event.status == "ok" {
                deviceStates[deviceID] = DeviceSliceStatus(
                    status: "error",
                    stale: slices[deviceID] != nil,
                    errorCode: PairingErrorCode.e2eRequiredLocally.rawValue,
                    errorMessage: "Control plane returned plaintext sessions for a locally pinned encrypted device"
                )
                return
            }

            // Rule 2: Late-arriving `encrypted` marker never wipes fresh data already loaded via client E2E tunnel.
            if event.status == "encrypted" {
                if liveTunnelDevices.contains(deviceID) {
                    return
                }
                deviceStates[deviceID] = DeviceSliceStatus(
                    status: "encrypted",
                    stale: slices[deviceID] != nil
                )
                return
            }
        }

        switch event.status {
        case "ok":
            let nextSlice = event.value ?? DeviceSessionSlice()
            slices[deviceID] = nextSlice
            retainTitlePreviews(for: deviceID, sessions: nextSlice.sessions)
            retainOptimisticOverlays(for: deviceID, sessions: nextSlice.sessions)
            deviceStates[deviceID] = DeviceSliceStatus(status: "ok", stale: false)
            if event.source == .clientTunnel {
                liveTunnelDevices.insert(deviceID)
            }
        case "offline", "timeout":
            liveTunnelDevices.remove(deviceID)
            deviceStates[deviceID] = DeviceSliceStatus(
                status: event.status,
                stale: slices[deviceID] != nil,
                errorCode: event.errorCode,
                errorMessage: event.errorMessage
            )
        default:
            deviceStates[deviceID] = DeviceSliceStatus(
                status: event.status,
                stale: slices[deviceID] != nil,
                errorCode: event.errorCode,
                errorMessage: event.errorMessage
            )
        }
    }

    /// Returns `true` when `deviceID` has received live session data directly over its device tunnel.
    public func hasLiveTunnelSlice(for deviceID: String) -> Bool {
        liveTunnelDevices.contains(deviceID) && slices[deviceID] != nil
    }

    /// 1:1 port of `applyDeviceSessionsWatchEvent` in `web-v3/lib/mesh/session-merge.ts`:
    /// applies live `aap.v1.Sessions/watch_sessions` events (`sessions_snapshot` / `session_upsert` /
    /// `session_deleted`) directly to `deviceID`'s slice. Returns `true` if the slice changed.
    @discardableResult
    public mutating func applyWatchEvent(deviceID: String, event: AAPSessionsWatchEvent) -> Bool {
        let previous = slices[deviceID]
        let prevSessions = previous?.sessions ?? []
        var nextProjects = previous?.projects ?? []
        var nextSessions = prevSessions

        switch event.type {
        case "sessions_snapshot":
            nextSessions = (event.sessions ?? []).map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            nextProjects = Array(Set(nextSessions.map(\.cwd).filter { !$0.isEmpty })).sorted()
        case "session_upsert":
            guard let session = event.session else { return false }
            let item = MergedSessionItem(aapSession: session, deviceID: deviceID)
            if let idx = nextSessions.firstIndex(where: { $0.id == item.id }) {
                nextSessions[idx] = item
            } else {
                nextSessions.insert(item, at: 0)
            }
            if !item.cwd.isEmpty && !nextProjects.contains(item.cwd) {
                nextProjects.append(item.cwd)
                nextProjects.sort()
            }
        case "session_deleted":
            guard let sid = event.sessionID else { return false }
            nextSessions.removeAll { $0.id == sid }
            clearSessionOverlays(deviceID: deviceID, sessionID: sid)
        default:
            return false
        }

        let prevPreviews = titlePreviews[deviceID]
        let prevOverlays = optimisticOverlays[deviceID]
        retainTitlePreviews(for: deviceID, sessions: nextSessions)
        retainOptimisticOverlays(for: deviceID, sessions: nextSessions)
        let nextSlice = DeviceSessionSlice(projects: nextProjects, sessions: nextSessions)
        let changed = (previous != nextSlice)
            || (prevPreviews != titlePreviews[deviceID])
            || (prevOverlays != optimisticOverlays[deviceID])
        slices[deviceID] = nextSlice
        deviceStates[deviceID] = DeviceSliceStatus(status: "ok", stale: false)
        liveTunnelDevices.insert(deviceID)
        return changed
    }

    private mutating func retainTitlePreviews(for deviceID: String, sessions: [MergedSessionItem]) {
        guard let existing = titlePreviews[deviceID], !existing.isEmpty else { return }
        var retained: [String: TitlePreview] = [:]
        for session in sessions {
            if let entry = existing[session.id], session.title == entry.placeholder {
                retained[session.id] = entry
            }
        }
        if retained.isEmpty {
            titlePreviews.removeValue(forKey: deviceID)
        } else {
            titlePreviews[deviceID] = retained
        }
    }

    private mutating func retainOptimisticOverlays(for deviceID: String, sessions: [MergedSessionItem]) {
        guard let existing = optimisticOverlays[deviceID], !existing.isEmpty else { return }
        let liveIDs = Set(sessions.map(\.id))
        var retained: [String: OptimisticOverlay] = [:]
        for (sid, overlay) in existing where liveIDs.contains(sid) {
            retained[sid] = overlay
        }
        if retained.isEmpty {
            optimisticOverlays.removeValue(forKey: deviceID)
        } else {
            optimisticOverlays[deviceID] = retained
        }
    }

    private mutating func clearSessionOverlays(deviceID: String, sessionID: String) {
        guard var existing = optimisticOverlays[deviceID] else { return }
        existing.removeValue(forKey: sessionID)
        if existing.isEmpty {
            optimisticOverlays.removeValue(forKey: deviceID)
        } else {
            optimisticOverlays[deviceID] = existing
        }
    }

    /// 1:1 port of `prependDeviceSession`: immediately inserts a newly created session at the head of its device slice,
    /// optionally tracking a local-only `previewTitle` while the session still holds an initial placeholder title.
    public mutating func prependSession(_ item: MergedSessionItem, previewTitle: String? = nil) {
        var next = item
        next.pinned = false
        let prev = slices[next.deviceID]
        let base = prev?.sessions ?? []
        var devicePreviews = titlePreviews[next.deviceID] ?? [:]
        devicePreviews.removeValue(forKey: next.id)
        if SessionTitles.isInitialTitle(next.title) {
            // A fast agent can publish its real title via watch before the create RPC returns.
            if let known = base.first(where: { $0.id == next.id }), !SessionTitles.isInitialTitle(known.title) {
                next.title = known.title
            } else if let preview = previewTitle, !preview.isEmpty {
                devicePreviews[next.id] = TitlePreview(placeholder: next.title, preview: preview)
            }
        }
        if devicePreviews.isEmpty {
            titlePreviews.removeValue(forKey: next.deviceID)
        } else {
            titlePreviews[next.deviceID] = devicePreviews
        }

        var sessions = base.filter { $0.id != next.id }
        sessions.insert(next, at: 0)
        var projects = prev?.projects ?? []
        if !next.cwd.isEmpty && !projects.contains(next.cwd) {
            projects.append(next.cwd)
            projects.sort()
        }
        slices[next.deviceID] = DeviceSessionSlice(projects: projects, sessions: sessions)
        if deviceStates[next.deviceID] == nil {
            deviceStates[next.deviceID] = DeviceSliceStatus(status: "ok", stale: false)
        }
    }

    /// Updates `updatedAt` on a single session inside the merger so optimistic reordering stays consistent.
    public mutating func touchSession(deviceID: String, sessionID: String, updatedAt: String) {
        guard var slice = slices[deviceID],
              let idx = slice.sessions.firstIndex(where: { $0.id == sessionID })
        else { return }
        slice.sessions[idx].updatedAt = updatedAt
        slices[deviceID] = slice
    }

    /// Drops all cached state for a removed device.
    public mutating func removeDevice(_ deviceID: String) {
        slices.removeValue(forKey: deviceID)
        deviceStates.removeValue(forKey: deviceID)
        liveTunnelDevices.remove(deviceID)
        titlePreviews.removeValue(forKey: deviceID)
        optimisticOverlays.removeValue(forKey: deviceID)
    }

    /// Drops cached state for any device no longer present in `validIDs` (1:1 with Web `retainDeviceSessions`).
    public mutating func retainDevices(_ validIDs: Set<String>) {
        for id in Array(slices.keys) where !validIDs.contains(id) {
            slices.removeValue(forKey: id)
        }
        for id in Array(deviceStates.keys) where !validIDs.contains(id) {
            deviceStates.removeValue(forKey: id)
        }
        for id in Array(titlePreviews.keys) where !validIDs.contains(id) {
            titlePreviews.removeValue(forKey: id)
        }
        for id in Array(optimisticOverlays.keys) where !validIDs.contains(id) {
            optimisticOverlays.removeValue(forKey: id)
        }
        liveTunnelDevices = liveTunnelDevices.intersection(validIDs)
    }

    /// Returns the effective merged session (including any pending optimistic overlays and local title preview).
    public func session(deviceID: String, sessionID: String) -> MergedSessionItem? {
        guard let raw = slices[deviceID]?.sessions.first(where: { $0.id == sessionID }) else {
            return nil
        }
        return effectiveSession(raw)
    }

    /// Applies an optimistic session mutation (`title` / `pinned` / `unread` / `archived`) inside
    /// `SessionMerger` so re-sorting and unrelated watch updates preserve it until the RPC settles.
    /// Returns a token for `commitOptimisticPatch(_:)` or `rollbackOptimisticPatch(_:)`.
    @discardableResult
    public mutating func beginOptimisticPatch(
        deviceID: String,
        sessionID: String,
        title: String? = nil,
        pinned: Bool? = nil,
        unread: Bool? = nil,
        archived: Bool? = nil
    ) -> SessionOptimisticPatchToken? {
        guard title != nil || pinned != nil || unread != nil || archived != nil else { return nil }
        guard let slice = slices[deviceID],
              slice.sessions.contains(where: { $0.id == sessionID })
        else { return nil }
        nextOptimisticToken &+= 1
        let tokenID = nextOptimisticToken
        var deviceOverlays = optimisticOverlays[deviceID] ?? [:]
        var overlay = deviceOverlays[sessionID] ?? OptimisticOverlay()
        if let title { overlay.title = OptimisticField(token: tokenID, value: title) }
        if let pinned { overlay.pinned = OptimisticField(token: tokenID, value: pinned) }
        if let unread { overlay.unread = OptimisticField(token: tokenID, value: unread) }
        if let archived { overlay.archived = OptimisticField(token: tokenID, value: archived) }
        deviceOverlays[sessionID] = overlay
        optimisticOverlays[deviceID] = deviceOverlays
        return SessionOptimisticPatchToken(rawValue: tokenID, deviceID: deviceID, sessionID: sessionID)
    }

    /// Commits a succeeded optimistic mutation into the underlying device slice and clears its pending overlay.
    /// Fields already superseded by a newer optimistic mutation on the same session are left intact.
    public mutating func commitOptimisticPatch(_ token: SessionOptimisticPatchToken) {
        guard var deviceOverlays = optimisticOverlays[token.deviceID],
              var overlay = deviceOverlays[token.sessionID]
        else { return }
        var committedTitle: String?
        var committedPinned: Bool?
        var committedUnread: Bool?
        var committedArchived: Bool?

        if let field = overlay.title, field.token == token.rawValue {
            committedTitle = field.value
            overlay.title = nil
        }
        if let field = overlay.pinned, field.token == token.rawValue {
            committedPinned = field.value
            overlay.pinned = nil
        }
        if let field = overlay.unread, field.token == token.rawValue {
            committedUnread = field.value
            overlay.unread = nil
        }
        if let field = overlay.archived, field.token == token.rawValue {
            committedArchived = field.value
            overlay.archived = nil
        }

        if overlay.isEmpty {
            deviceOverlays.removeValue(forKey: token.sessionID)
        } else {
            deviceOverlays[token.sessionID] = overlay
        }
        if deviceOverlays.isEmpty {
            optimisticOverlays.removeValue(forKey: token.deviceID)
        } else {
            optimisticOverlays[token.deviceID] = deviceOverlays
        }

        if var slice = slices[token.deviceID],
           let idx = slice.sessions.firstIndex(where: { $0.id == token.sessionID }) {
            if let committedTitle {
                slice.sessions[idx].title = committedTitle
                if var previews = titlePreviews[token.deviceID] {
                    previews.removeValue(forKey: token.sessionID)
                    if previews.isEmpty {
                        titlePreviews.removeValue(forKey: token.deviceID)
                    } else {
                        titlePreviews[token.deviceID] = previews
                    }
                }
            }
            if let committedPinned { slice.sessions[idx].pinned = committedPinned }
            if let committedUnread { slice.sessions[idx].unread = committedUnread }
            if let committedArchived { slice.sessions[idx].archived = committedArchived }
            slices[token.deviceID] = slice
        }
    }

    /// Rolls back ONLY the fields owned by `token`, preserving unrelated sessions, newer watch updates,
    /// and any newer concurrent optimistic mutations on the same session.
    public mutating func rollbackOptimisticPatch(_ token: SessionOptimisticPatchToken) {
        guard var deviceOverlays = optimisticOverlays[token.deviceID],
              var overlay = deviceOverlays[token.sessionID]
        else { return }
        if overlay.title?.token == token.rawValue { overlay.title = nil }
        if overlay.pinned?.token == token.rawValue { overlay.pinned = nil }
        if overlay.unread?.token == token.rawValue { overlay.unread = nil }
        if overlay.archived?.token == token.rawValue { overlay.archived = nil }
        if overlay.isEmpty {
            deviceOverlays.removeValue(forKey: token.sessionID)
        } else {
            deviceOverlays[token.sessionID] = overlay
        }
        if deviceOverlays.isEmpty {
            optimisticOverlays.removeValue(forKey: token.deviceID)
        } else {
            optimisticOverlays[token.deviceID] = deviceOverlays
        }
    }

    /// Removes a single session from `deviceID`'s slice and clears any local overlays/previews for it.
    @discardableResult
    public mutating func removeSession(deviceID: String, sessionID: String) -> MergedSessionItem? {
        clearSessionOverlays(deviceID: deviceID, sessionID: sessionID)
        if var previews = titlePreviews[deviceID] {
            previews.removeValue(forKey: sessionID)
            if previews.isEmpty {
                titlePreviews.removeValue(forKey: deviceID)
            } else {
                titlePreviews[deviceID] = previews
            }
        }
        guard var slice = slices[deviceID],
              let idx = slice.sessions.firstIndex(where: { $0.id == sessionID })
        else { return nil }
        let removed = slice.sessions.remove(at: idx)
        slices[deviceID] = slice
        return removed
    }

    /// Directly patches session metadata in the underlying slice (prefer `beginOptimisticPatch` +
    /// `commitOptimisticPatch` / `rollbackOptimisticPatch` for RPC-backed optimistic UI updates).
    public mutating func patchSessionMeta(
        deviceID: String,
        sessionID: String,
        archived: Bool? = nil,
        pinned: Bool? = nil,
        unread: Bool? = nil,
        title: String? = nil
    ) {
        guard var slice = slices[deviceID],
              let idx = slice.sessions.firstIndex(where: { $0.id == sessionID })
        else { return }
        if let archived { slice.sessions[idx].archived = archived }
        if let pinned { slice.sessions[idx].pinned = pinned }
        if let unread { slice.sessions[idx].unread = unread }
        if let title {
            slice.sessions[idx].title = title
            if var previews = titlePreviews[deviceID] {
                previews.removeValue(forKey: sessionID)
                if previews.isEmpty {
                    titlePreviews.removeValue(forKey: deviceID)
                } else {
                    titlePreviews[deviceID] = previews
                }
            }
        }
        slices[deviceID] = slice
    }

    private func effectiveSession(_ session: MergedSessionItem) -> MergedSessionItem {
        let overlay = optimisticOverlays[session.deviceID]?[session.id]
        let preview = titlePreviews[session.deviceID]?[session.id]?.preview
        guard overlay != nil || preview != nil else { return session }
        var copy = session
        if let overlay {
            if let title = overlay.title {
                copy.title = title.value
            } else if let preview {
                copy.title = preview
            }
            if let pinned = overlay.pinned { copy.pinned = pinned.value }
            if let unread = overlay.unread { copy.unread = unread.value }
            if let archived = overlay.archived { copy.archived = archived.value }
        } else if let preview {
            copy.title = preview
        }
        return copy
    }

    /// Returns all merged sessions ordered according to `sortMode`:
    /// - `recent` (default): `pinned` first (by `sort_key ASC` if present, else `updated_at DESC`),
    ///   unpinned by `updated_at DESC`, tie-broken by `device_id ASC`, `id ASC`.
    /// - `manual`: pinned then unpinned, each ordered by `sort_key ASC` (fallback `updated_at DESC`),
    ///   tie-broken by `device_id ASC`, `id ASC`.
    public func mergedSessions(sortMode: SessionSortMode = .recent) -> [MergedSessionItem] {
        let all: [MergedSessionItem] = slices.values.flatMap { slice in
            slice.sessions.map { effectiveSession($0) }
        }
        return all.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned {
                return lhs.pinned && !rhs.pinned
            }
            let useManualKey = (sortMode == .manual) || lhs.pinned
            if useManualKey {
                let lk = lhs.sortKey ?? ""
                let rk = rhs.sortKey ?? ""
                if !lk.isEmpty && !rk.isEmpty && lk != rk {
                    return lk < rk
                }
                if !lk.isEmpty && rk.isEmpty { return true }
                if lk.isEmpty && !rk.isEmpty { return false }
            }
            if lhs.updatedAt != rhs.updatedAt {
                return lhs.updatedAt > rhs.updatedAt
            }
            if lhs.deviceID != rhs.deviceID {
                return lhs.deviceID < rhs.deviceID
            }
            return lhs.id < rhs.id
        }
    }
}
