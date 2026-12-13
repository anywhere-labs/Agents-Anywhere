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
    public var updatedAt: String

    /// True when the conversation is explicitly hidden by the user (`archived`) or internally suppressed (`hidden`).
    public var isHiddenByMeta: Bool {
        hidden || archived
    }

    enum CodingKeys: String, CodingKey {
        case id, title, agent, cwd, state, unread, pinned, archived, hidden
        case deviceID = "device_id"
        case sortKey = "sort_key"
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

/// Deterministic cross-device session merger enforcing encrypted-device anti-downgrade rules.
public struct SessionMerger: Sendable {
    public private(set) var slices: [String: DeviceSessionSlice]
    public private(set) var deviceStates: [String: DeviceSliceStatus]
    public var localE2EEDevices: Set<String>
    private var liveTunnelDevices: Set<String> = []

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
            slices[deviceID] = event.value ?? DeviceSessionSlice()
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
        default:
            return false
        }

        let nextSlice = DeviceSessionSlice(projects: nextProjects, sessions: nextSessions)
        let changed = (previous != nextSlice)
        slices[deviceID] = nextSlice
        deviceStates[deviceID] = DeviceSliceStatus(status: "ok", stale: false)
        liveTunnelDevices.insert(deviceID)
        return changed
    }

    /// 1:1 port of `prependDeviceSession`: immediately inserts a newly created session at the head of its device slice.
    public mutating func prependSession(_ item: MergedSessionItem) {
        let prev = slices[item.deviceID]
        var sessions = (prev?.sessions ?? []).filter { $0.id != item.id }
        sessions.insert(item, at: 0)
        var projects = prev?.projects ?? []
        if !item.cwd.isEmpty && !projects.contains(item.cwd) {
            projects.append(item.cwd)
            projects.sort()
        }
        slices[item.deviceID] = DeviceSessionSlice(projects: projects, sessions: sessions)
        if deviceStates[item.deviceID] == nil {
            deviceStates[item.deviceID] = DeviceSliceStatus(status: "ok", stale: false)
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
    }

    /// Drops cached state for any device no longer present in `validIDs` (1:1 with Web `retainDeviceSessions`).
    public mutating func retainDevices(_ validIDs: Set<String>) {
        for id in Array(slices.keys) where !validIDs.contains(id) {
            slices.removeValue(forKey: id)
        }
        for id in Array(deviceStates.keys) where !validIDs.contains(id) {
            deviceStates.removeValue(forKey: id)
        }
        liveTunnelDevices = liveTunnelDevices.intersection(validIDs)
    }

    /// Optimistically patches `archived` / `pinned` metadata for a single session in memory.
    public mutating func patchSessionMeta(
        deviceID: String,
        sessionID: String,
        archived: Bool? = nil,
        pinned: Bool? = nil
    ) {
        guard var slice = slices[deviceID],
              let idx = slice.sessions.firstIndex(where: { $0.id == sessionID })
        else { return }
        if let archived { slice.sessions[idx].archived = archived }
        if let pinned { slice.sessions[idx].pinned = pinned }
        slices[deviceID] = slice
    }

    /// Returns all merged sessions ordered according to `sortMode`:
    /// - `recent` (default): `pinned` first (by `sort_key ASC` if present, else `updated_at DESC`),
    ///   unpinned by `updated_at DESC`, tie-broken by `device_id ASC`, `id ASC`.
    /// - `manual`: pinned then unpinned, each ordered by `sort_key ASC` (fallback `updated_at DESC`),
    ///   tie-broken by `device_id ASC`, `id ASC`.
    public func mergedSessions(sortMode: SessionSortMode = .recent) -> [MergedSessionItem] {
        let all = slices.values.flatMap(\.sessions)
        return all.sorted { lhs, rhs in
            if lhs.pinned != rhs.pinned {
                return lhs.pinned && !rhs.pinned
            }
            let useManualKey = (sortMode == .manual) || lhs.pinned
            if useManualKey, let lk = lhs.sortKey, let rk = rhs.sortKey, lk != rk {
                return lk < rk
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
