// Pure immutable models, typed business events, and injectable transport contract for
// `WorkspaceSyncEngine` (1:1 symmetric with Android `:core/sync/WorkspaceSyncModels.kt`).

import Foundation
import MeshCall

/// Authoritative immutable snapshot emitted by `WorkspaceSyncEngine` via `ScopedSnapshotHub`.
public struct WorkspaceSyncSnapshot: Sendable, Equatable {
    public let mergedSessions: [MergedSessionItem]
    public let projectsByDevice: [String: [ProjectsListResponseProjectRecord]]
    public let sortModeByDevice: [String: SessionSortMode]
    public let deviceScratchRoots: [String: String]
    public let deviceInfoByID: [String: DeviceWatchEventDeviceInfo]
    public let devicePairedClientsRevision: [String: Int]
    public let deviceUsageSupportedAgents: [String: Set<String>]
    public let deviceAgentsByID: [String: [AgentsListResponseAgentInfo]]
    public let deviceAgentMetadataLoaded: Set<String>
    public let remoteSharedDeviceColors: [String: String?]
    public let devicesLoaded: Bool
    public let devicesError: String?
    public let revision: UInt64

    public init(
        mergedSessions: [MergedSessionItem] = [],
        projectsByDevice: [String: [ProjectsListResponseProjectRecord]] = [:],
        sortModeByDevice: [String: SessionSortMode] = [:],
        deviceScratchRoots: [String: String] = [:],
        deviceInfoByID: [String: DeviceWatchEventDeviceInfo] = [:],
        devicePairedClientsRevision: [String: Int] = [:],
        deviceUsageSupportedAgents: [String: Set<String>] = [:],
        deviceAgentsByID: [String: [AgentsListResponseAgentInfo]] = [:],
        deviceAgentMetadataLoaded: Set<String> = [],
        remoteSharedDeviceColors: [String: String?] = [:],
        devicesLoaded: Bool = false,
        devicesError: String? = nil,
        revision: UInt64 = 0
    ) {
        self.mergedSessions = mergedSessions
        self.projectsByDevice = projectsByDevice
        self.sortModeByDevice = sortModeByDevice
        self.deviceScratchRoots = deviceScratchRoots
        self.deviceInfoByID = deviceInfoByID
        self.devicePairedClientsRevision = devicePairedClientsRevision
        self.deviceUsageSupportedAgents = deviceUsageSupportedAgents
        self.deviceAgentsByID = deviceAgentsByID
        self.deviceAgentMetadataLoaded = deviceAgentMetadataLoaded
        self.remoteSharedDeviceColors = remoteSharedDeviceColors
        self.devicesLoaded = devicesLoaded
        self.devicesError = devicesError
        self.revision = revision
    }
}

/// Typed business events emitted by `WorkspaceSyncEngine` so shells react without reverse Host callbacks.
public enum WorkspaceSyncEvent: Sendable {
    case sessionWatchEventReceived(deviceID: String, event: AAPSessionsWatchEvent, stateChanged: Bool)
    case sessionsHydrated(deviceID: String?, sessions: [MergedSessionItem])
    case deviceRemoved(deviceID: String, wasShared: Bool)
    case lanDevicesRemoved(Set<String>)
    case deviceEncryptedModeConfirmed(deviceID: String)
    case deviceAppearanceChanged(deviceID: String, name: String?, color: String?)
    case activeConversationClosed(deviceID: String, sessionID: String)
    case relayedPeersRefreshRequested(hostDeviceID: String?, isLanDirect: Bool)
    case connectivityEpochBumped
    case liveActivitySyncRequested
    case trustStateChanged
}

/// Stream attempt context passed back by `WorkspaceSyncTransport.streamDeviceSessions`.
public struct OpenedSessionsStreamContext: Sendable {
    public let tunnelID: UUID?
    public let wasEncrypted: Bool?
    public let pinnedPub: String?

    public init(tunnelID: UUID? = nil, wasEncrypted: Bool? = nil, pinnedPub: String? = nil) {
        self.tunnelID = tunnelID
        self.wasEncrypted = wasEncrypted
        self.pinnedPub = pinnedPub
    }
}

/// Pure Core transport contract consumed by `WorkspaceSyncEngine` (backed by `AppKernel` in production, faked in tests).
public protocol WorkspaceSyncTransport: Sendable {
    func streamControlDevices(
        scope: Scope,
        onEvent: @escaping @Sendable (WatchDevicesEvent) async -> Void
    ) async throws
    func closeControlConnection() async
    func streamControlSessions(
        scope: Scope,
        onResult: @escaping @Sendable (DeviceSessionResult) async -> Void
    ) async throws
    func renameControlDevice(deviceID: String, name: String) async throws
    func setControlDeviceColor(deviceID: String, color: String?) async throws
    func deleteControlDevice(deviceID: String) async throws

    func streamDeviceSessions(
        deviceID: String,
        scope: Scope,
        onOpened: @escaping @Sendable (OpenedSessionsStreamContext) -> Void,
        onEvent: @escaping @Sendable (AAPSessionsWatchEvent) async -> Void
    ) async throws
    func streamDeviceWatch(
        deviceID: String,
        scope: Scope,
        onEvent: @escaping @Sendable (DeviceWatchEvent) async -> Void
    ) async throws
    func classifyStreamError(
        deviceID: String,
        error: any Error,
        context: OpenedSessionsStreamContext?
    ) async -> any Error
    func invalidateTunnel(deviceID: String, ifMatching: UUID?) async
    func updateTunnelModeHints(_ devices: [ListDevicesResponseDeviceRecord]) async
    func updateTunnelModeHint(deviceID: String, modeHint: String?, e2ePublicKeyHint: String?) async

    func fetchDeviceMetadata(
        deviceID: String
    ) async throws -> (info: DeviceInfo?, projects: [ProjectsListResponseProjectRecord], agents: [AgentsListResponseAgentInfo]?)
    func listDeviceProjects(deviceID: String) async throws -> [ProjectsListResponseProjectRecord]
    func listDeviceAgents(deviceID: String) async throws -> [AgentsListResponseAgentInfo]
    func getAgentIcons(deviceID: String, agentIDs: [String]) async throws -> [String: AgentIconEntry]
    func getDeviceSessions(deviceID: String) async throws -> [AAPSession]

    func updateDeviceSettingsName(deviceID: String, name: String) async throws
    func updateDeviceSettingsColor(deviceID: String, color: String?) async throws
    func updateDeviceSortMode(deviceID: String, sortMode: String) async throws
    func updateDeviceTelemetry(deviceID: String, enabled: Bool) async throws -> DeviceSettings

    func ensureProject(deviceID: String, cwd: String, name: String?) async throws -> ProjectRecord
    func updateProject(
        deviceID: String,
        id: String,
        name: String?,
        pinned: Bool?,
        archived: Bool?
    ) async throws -> ProjectRecord
    func reorderProject(deviceID: String, id: String, prevID: String?, nextID: String?) async throws -> ProjectRecord
    func deleteProject(deviceID: String, id: String) async throws

    func setSessionPinned(deviceID: String, sessionID: String, pinned: Bool) async throws
    func reorderSession(deviceID: String, sessionID: String, prevID: String?, nextID: String?) async throws
    func markSessionRead(deviceID: String, sessionID: String, unread: Bool) async throws
    func renameSession(deviceID: String, sessionID: String, title: String) async throws
    func setSessionArchived(deviceID: String, sessionID: String, archived: Bool) async throws
    func deleteSession(deviceID: String, sessionID: String) async throws

    func saveCachedDevices(_ devices: [ListDevicesResponseDeviceRecord]) async
    func saveCachedSessionSlice(_ slice: DeviceSessionSlice, deviceID: String) async
    func deleteCachedSessionSlice(deviceID: String) async
    func pruneCachedSessionSlices(keeping validDeviceIDs: Set<String>) async
    func loadCachedDevices() async -> [ListDevicesResponseDeviceRecord]
    func loadCachedSessionSlices(deviceIDs: [String]) async -> [String: DeviceSessionSlice]
    func clearConversationSnapshots() async
}

public extension WorkspaceSyncTransport {
    func getAgentIcons(deviceID: String, agentIDs: [String]) async throws -> [String: AgentIconEntry] {
        [:]
    }
}

/// Default production `WorkspaceSyncTransport` wired directly to `AppKernel` Core services.
internal final class KernelWorkspaceSyncTransport: WorkspaceSyncTransport, @unchecked Sendable {
    private let control: ControlPlaneClient
    private let tunnels: DeviceTunnelPool
    private let deviceTopology: DeviceTopologyService
    private let accountScopeProvider: @Sendable () -> Scope
    private let cacheLock = NSLock()
    private var activeCache: LocalCache?

    init(
        control: ControlPlaneClient,
        tunnels: DeviceTunnelPool,
        deviceTopology: DeviceTopologyService,
        accountScopeProvider: @escaping @Sendable () -> Scope,
        initialCache: LocalCache? = nil
    ) {
        self.control = control
        self.tunnels = tunnels
        self.deviceTopology = deviceTopology
        self.accountScopeProvider = accountScopeProvider
        self.activeCache = initialCache
    }

    func bindCache(_ cache: LocalCache?) {
        cacheLock.withLock { activeCache = cache }
    }

    private func currentCache() -> LocalCache? {
        cacheLock.withLock { activeCache }
    }

    func scopedDeviceClient(for deviceID: String) -> DeviceClient {
        if let mounted = deviceTopology.deviceClient(for: deviceID) {
            return mounted
        }
        return DeviceClient(
            ScopedMeshCallRPC(tunnels.deviceRPC(for: deviceID), scope: accountScopeProvider()),
            instance: deviceID
        )
    }

    func scopedAgentsClient(for deviceID: String) -> AgentsClient {
        if let mounted = deviceTopology.agentsClient(for: deviceID) {
            return mounted
        }
        return AgentsClient(
            ScopedMeshCallRPC(tunnels.deviceRPC(for: deviceID), scope: accountScopeProvider()),
            instance: deviceID
        )
    }

    func streamControlDevices(
        scope: Scope,
        onEvent: @escaping @Sendable (WatchDevicesEvent) async -> Void
    ) async throws {
        let stream = try await control.watchDevices()
        for try await event in stream {
            guard !Task.isCancelled && !scope.isDisposed else { return }
            await onEvent(event)
        }
    }

    func closeControlConnection() async {
        await control.close()
    }

    func streamControlSessions(
        scope: Scope,
        onResult: @escaping @Sendable (DeviceSessionResult) async -> Void
    ) async throws {
        let stream = try await control.listSessions()
        for try await result in stream {
            guard !Task.isCancelled && !scope.isDisposed else { return }
            await onResult(result)
        }
    }

    func renameControlDevice(deviceID: String, name: String) async throws {
        _ = try await control.renameDevice(deviceID: deviceID, name: name)
    }

    func setControlDeviceColor(deviceID: String, color: String?) async throws {
        _ = try await control.setDeviceColor(deviceID: deviceID, color: color)
    }

    func deleteControlDevice(deviceID: String) async throws {
        try await control.deleteDevice(deviceID: deviceID)
    }

    func streamDeviceSessions(
        deviceID: String,
        scope: Scope,
        onOpened: @escaping @Sendable (OpenedSessionsStreamContext) -> Void,
        onEvent: @escaping @Sendable (AAPSessionsWatchEvent) async -> Void
    ) async throws {
        let (pooled, stream) = try await tunnels.openSessionsWatchStream(for: deviceID, summaryOnly: true)
        onOpened(
            OpenedSessionsStreamContext(
                tunnelID: pooled.id,
                wasEncrypted: pooled.info.encrypted,
                pinnedPub: pooled.pinnedPub
            )
        )
        for try await event in stream {
            guard !Task.isCancelled && !scope.isDisposed else { return }
            await onEvent(event)
        }
    }

    func streamDeviceWatch(
        deviceID: String,
        scope: Scope,
        onEvent: @escaping @Sendable (DeviceWatchEvent) async -> Void
    ) async throws {
        let client: DeviceClient = (try? scopeDeviceRpcPlugins(scope, deviceID: deviceID).device)
            ?? scopedDeviceClient(for: deviceID)
        let stream = try await client.watch()
        for try await event in stream {
            guard !Task.isCancelled && !scope.isDisposed else { return }
            await onEvent(event)
        }
    }

    func classifyStreamError(
        deviceID: String,
        error: any Error,
        context: OpenedSessionsStreamContext?
    ) async -> any Error {
        await tunnels.classifyStreamError(
            deviceID: deviceID,
            error: error,
            tunnelID: context?.tunnelID,
            wasEncrypted: context?.wasEncrypted,
            pinnedPub: context?.pinnedPub
        )
    }

    func invalidateTunnel(deviceID: String, ifMatching: UUID?) async {
        await tunnels.invalidate(deviceID: deviceID, ifMatching: ifMatching)
    }

    func updateTunnelModeHints(_ devices: [ListDevicesResponseDeviceRecord]) async {
        await tunnels.updateModeHints(devices)
    }

    func updateTunnelModeHint(deviceID: String, modeHint: String?, e2ePublicKeyHint: String?) async {
        await tunnels.updateModeHint(
            deviceID: deviceID,
            modeHint: modeHint ?? "normal",
            e2ePublicKeyHint: e2ePublicKeyHint
        )
    }

    func fetchDeviceMetadata(
        deviceID: String
    ) async throws -> (info: DeviceInfo?, projects: [ProjectsListResponseProjectRecord], agents: [AgentsListResponseAgentInfo]?) {
        try await tunnels.withTunnel(for: deviceID) { pooled in
            let deviceClient = DeviceClient(pooled.rpc, instance: deviceID)
            let agentsClient = AgentsClient(pooled.rpc, instance: deviceID)
            async let infoTask = deviceClient.info()
            async let projectsTask = deviceClient.listProjects(includeArchived: true)
            async let agentsTask = agentsClient.list()
            return (try? await infoTask, try await projectsTask.projects, try? await agentsTask.agents)
        }
    }

    func listDeviceProjects(deviceID: String) async throws -> [ProjectsListResponseProjectRecord] {
        try await scopedDeviceClient(for: deviceID).listProjects(includeArchived: true).projects
    }

    func listDeviceAgents(deviceID: String) async throws -> [AgentsListResponseAgentInfo] {
        try await tunnels.withAgentsClient(for: deviceID) { client in
            try await client.list().agents
        }
    }

    func getAgentIcons(deviceID: String, agentIDs: [String]) async throws -> [String: AgentIconEntry] {
        guard !agentIDs.isEmpty else { return [:] }
        return try await scopedAgentsClient(for: deviceID).getAgentIcons(agentIds: agentIDs).icons
    }

    func getDeviceSessions(deviceID: String) async throws -> [AAPSession] {
        let (sessions, _) = try await tunnels.withAAPSessions(for: deviceID) { client in
            try await client.getSessions(summaryOnly: true)
        }
        return sessions
    }

    func updateDeviceSettingsName(deviceID: String, name: String) async throws {
        if let client = try? await tunnels.deviceClient(for: deviceID) {
            _ = try? await client.updateSettings(deviceName: name)
        }
    }

    func updateDeviceSettingsColor(deviceID: String, color: String?) async throws {
        _ = try? await tunnels.invokeWhitelistedUnary(
            deviceID: deviceID,
            service: "aa.v3.Device",
            method: "update_settings",
            payload: .object(["device_color": color.map(JSONValue.string) ?? .null])
        )
    }

    func updateDeviceSortMode(deviceID: String, sortMode: String) async throws {
        _ = try await scopedDeviceClient(for: deviceID).updateSettings(sortMode: sortMode)
    }

    func updateDeviceTelemetry(deviceID: String, enabled: Bool) async throws -> DeviceSettings {
        try await tunnels.withDeviceClient(for: deviceID) { client in
            try await client.updateSettings(telemetryEnabled: enabled)
        }
    }

    func ensureProject(deviceID: String, cwd: String, name: String?) async throws -> ProjectRecord {
        try await scopedDeviceClient(for: deviceID).ensureProject(cwd: cwd, name: name)
    }

    func updateProject(
        deviceID: String,
        id: String,
        name: String?,
        pinned: Bool?,
        archived: Bool?
    ) async throws -> ProjectRecord {
        try await scopedDeviceClient(for: deviceID).updateProject(id: id, name: name, pinned: pinned, archived: archived)
    }

    func reorderProject(deviceID: String, id: String, prevID: String?, nextID: String?) async throws -> ProjectRecord {
        try await scopedDeviceClient(for: deviceID).reorderProject(id: id, prevID: prevID, nextID: nextID)
    }

    func deleteProject(deviceID: String, id: String) async throws {
        _ = try await scopedDeviceClient(for: deviceID).deleteProject(id: id)
    }

    func setSessionPinned(deviceID: String, sessionID: String, pinned: Bool) async throws {
        _ = try await scopedDeviceClient(for: deviceID).setSessionPinned(sessionID: sessionID, pinned: pinned)
    }

    func reorderSession(deviceID: String, sessionID: String, prevID: String?, nextID: String?) async throws {
        _ = try await scopedDeviceClient(for: deviceID).reorderSession(sessionID: sessionID, prevID: prevID, nextID: nextID)
    }

    func markSessionRead(deviceID: String, sessionID: String, unread: Bool) async throws {
        _ = try await scopedDeviceClient(for: deviceID).markSessionRead(sessionID: sessionID, unread: unread)
    }

    func renameSession(deviceID: String, sessionID: String, title: String) async throws {
        _ = try await scopedDeviceClient(for: deviceID).renameSession(sessionID: sessionID, title: title, alsoAgent: true)
    }

    func setSessionArchived(deviceID: String, sessionID: String, archived: Bool) async throws {
        _ = try await scopedDeviceClient(for: deviceID).setSessionArchived(sessionID: sessionID, archived: archived, alsoAgent: false)
    }

    func deleteSession(deviceID: String, sessionID: String) async throws {
        try await tunnels.withAAPSessions(for: deviceID) { sessions in
            try await sessions.delete(sessionID: sessionID)
        }
    }

    func saveCachedDevices(_ devices: [ListDevicesResponseDeviceRecord]) async {
        await currentCache()?.saveDevices(devices)
    }

    func saveCachedSessionSlice(_ slice: DeviceSessionSlice, deviceID: String) async {
        await currentCache()?.saveSessionSlice(slice, deviceID: deviceID)
    }

    func deleteCachedSessionSlice(deviceID: String) async {
        await currentCache()?.deleteSessionSlice(deviceID: deviceID)
    }

    func pruneCachedSessionSlices(keeping validDeviceIDs: Set<String>) async {
        await currentCache()?.pruneSessionSlices(keeping: validDeviceIDs)
    }

    func loadCachedDevices() async -> [ListDevicesResponseDeviceRecord] {
        await currentCache()?.devices() ?? []
    }

    func loadCachedSessionSlices(deviceIDs: [String]) async -> [String: DeviceSessionSlice] {
        await currentCache()?.allSessionSlices(deviceIDs: deviceIDs) ?? [:]
    }

    func clearConversationSnapshots() async {
        await currentCache()?.clearConversationSnapshots()
    }
}
