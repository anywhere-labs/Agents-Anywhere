// MeshCall client for `aa.v3.Control` backed by generated `ControlClient`.
// Handles automatic Router token acquisition, expiry renewal, and Router-restart recovery.

import Foundation
import MeshCall

public protocol TunnelIssuer: Sendable {
    func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse
}

public actor ControlPlaneClient: TunnelIssuer, SASRelayClient {
    private struct ActiveConnection: Sendable {
        let id: UUID
        let mesh: Mesh
        let token: RouterTokenEntry
        let expiry: Date?

        func isFresh(margin: TimeInterval = 60, now: Date) -> Bool {
            guard let expiry else { return true }
            return expiry.timeIntervalSince(now) > margin
        }
    }

    private let auth: AuthSession
    private let clock: any ClockService
    private let ownerScope: Scope
    private let connectScope: Scope
    private let accessTokenProvider: (@Sendable (Bool) async throws -> String)?
    private var active: ActiveConnection?
    private var opening: (id: UUID, task: Task<ActiveConnection, Error>)?
    private var lifecycleGeneration: UInt64 = 0

    public init(
        ownerScope: Scope,
        auth: AuthSession,
        clock: any ClockService,
        accessTokenProvider: (@Sendable (Bool) async throws -> String)? = nil
    ) {
        self.auth = auth
        self.clock = clock
        self.ownerScope = ownerScope
        self.connectScope = (try? ownerScope.fork("control-plane")) ?? ownerScope
        self.accessTokenProvider = accessTokenProvider
        _ = ownerScope.effect { [weak self] in
            await self?.close()
        }
    }

    private static let isoLock = NSLock()
    private nonisolated(unsafe) static let isoWithFrac: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private nonisolated(unsafe) static let isoBasic: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    private static func parseISO8601Date(_ raw: String) -> Date? {
        isoLock.withLock {
            isoWithFrac.date(from: raw) ?? isoBasic.date(from: raw)
        }
    }

    private func openConnection() async throws -> ActiveConnection {
        let http = try await auth.httpClient()
        let fetchToken: @Sendable (Bool) async throws -> String = accessTokenProvider ?? { [auth] force in
            try await auth.validAccessToken(forceRefresh: force)
        }
        let accessToken = try await fetchToken(false)
        let clientID = try await auth.clientID()
        let tokenResponse: ClientRouterTokenResponse
        do {
            tokenResponse = try await http.issueRouterToken(accessToken: accessToken, clientID: clientID, platform: "ios")
        } catch let err as ControlHTTPError where err.isAuthFailure {
            let refreshed = try await fetchToken(true)
            tokenResponse = try await http.issueRouterToken(accessToken: refreshed, clientID: clientID, platform: "ios")
        }
        guard let first = tokenResponse.tokens.first else {
            throw ControlHTTPError.serverError(status: 503, code: "no_router_token", message: "服务器暂未返回可用连接节点，请稍后重试。")
        }

        let urls = tokenResponse.tokens.map { Self.toWebSocketURL($0.routerURL) }
        let router = try Router(urls: urls)
        let newMesh = try Mesh(router, options: MeshOptions(credentials: .bearer(first.token)))
        return ActiveConnection(
            id: UUID(),
            mesh: newMesh,
            token: first,
            expiry: Self.parseISO8601Date(first.expiresAt)
        )
    }

    private func acquireConnection() async throws -> ActiveConnection {
        if connectScope.isDisposed {
            throw CancellationError()
        }
        let now = clock.nowDate()
        if let active, active.isFresh(now: now) {
            return active
        }
        if let existing = active, !existing.isFresh(now: now) {
            // Detach expired connection; retire asynchronously so concurrent callers still finish or cleanly retry.
            self.active = nil
            connectScope.scheduleCleanup { await existing.mesh.close() }
        }
        if let inFlight = opening {
            return try await inFlight.task.value
        }

        let opID = UUID()
        let startGen = lifecycleGeneration
        guard let task = try? connectScope.launchThrowing({
            try await self.openConnection()
        }) else {
            throw CancellationError()
        }
        opening = (id: opID, task: task)
        defer {
            if opening?.id == opID {
                opening = nil
            }
        }
        let opened = try await task.value
        if lifecycleGeneration != startGen || connectScope.isDisposed {
            await opened.mesh.close()
            throw MeshCallError(.unavailable, "Client is closed")
        }
        if let previous = active, previous.id != opened.id {
            connectScope.scheduleCleanup { await previous.mesh.close() }
        }
        active = opened
        return opened
    }

    private func invalidate(ifMatching connectionID: UUID) async {
        guard let current = active, current.id == connectionID else { return }
        active = nil
        await current.mesh.close()
    }

    private func shouldRefresh(on error: Error) -> Bool {
        guard let mc = error as? MeshCallError else { return false }
        switch mc.code {
        case .unauthenticated, .unavailable, .deadlineExceeded:
            return true
        default:
            return false
        }
    }

    private func withAutoRefresh<T: Sendable>(_ operation: (ControlClient) async throws -> T) async throws -> T {
        let first = try await acquireConnection()
        do {
            return try await operation(ControlClient(first.mesh))
        } catch {
            guard shouldRefresh(on: error) else { throw error }
            await invalidate(ifMatching: first.id)
            let refreshed = try await acquireConnection()
            return try await operation(ControlClient(refreshed.mesh))
        }
    }

    // MARK: - Devices & Sessions

    public func listDevices() async throws -> [ListDevicesResponseDeviceRecord] {
        try await withAutoRefresh { try await $0.listDevices().devices }
    }

    public func watchDevices() async throws -> ServerStream<WatchDevicesEvent> {
        try await withAutoRefresh { try await $0.watchDevices() }
    }

    public func listSessions(deviceIDs: [String]? = nil, limitPerDevice: Int? = nil) async throws -> ServerStream<DeviceSessionResult> {
        try await withAutoRefresh { try await $0.listSessions(deviceIds: deviceIDs, limitPerDevice: limitPerDevice) }
    }

    public func listSessionsOnce(deviceIDs: [String]? = nil, limitPerDevice: Int? = nil) async throws -> [ListSessionsOnceResponseDeviceSessionResult] {
        try await withAutoRefresh { try await $0.listSessionsOnce(deviceIds: deviceIDs, limitPerDevice: limitPerDevice).results }
    }

    public func renameDevice(deviceID: String, name: String) async throws -> DeviceRecord {
        try await withAutoRefresh { try await $0.renameDevice(deviceID: deviceID, name: name) }
    }

    public func setDeviceColor(deviceID: String, color: String?) async throws -> DeviceRecord {
        try await withAutoRefresh { try await $0.setDeviceColor(deviceID: deviceID, color: color) }
    }

    public func deleteDevice(deviceID: String) async throws {
        _ = try await withAutoRefresh { try await $0.deleteDevice(deviceID: deviceID) }
    }

    // MARK: - TunnelIssuer

    public func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
        let clientID = try await auth.clientID()
        return try await withAutoRefresh {
            try await $0.openTunnel(deviceID: deviceID, clientID: clientID, e2eKey: e2eKey)
        }
    }

    public func revokeTunnel(deviceID: String, tunnelID: String) async throws -> RevokeTunnelResponse {
        try await withAutoRefresh { try await $0.revokeTunnel(deviceID: deviceID, tunnelID: tunnelID) }
    }

    // MARK: - SASRelayClient

    public func pairingStart(
        deviceID: String,
        pairingID: String,
        clientPub: String,
        clientLabel: String,
        commit: String,
        platform: String
    ) async throws -> PairingStartResponse {
        try await withAutoRefresh {
            try await $0.pairingStart(
                deviceID: deviceID,
                pairingID: pairingID,
                cPub: clientPub,
                clientLabel: clientLabel,
                commit: commit,
                platform: platform
            )
        }
    }

    public func pairingReveal(deviceID: String, pairingID: String, nonceC: String) async throws -> PairingStatusResponse {
        try await withAutoRefresh {
            try await $0.pairingReveal(deviceID: deviceID, pairingID: pairingID, nonceC: nonceC)
        }
    }

    public func pairingStatus(deviceID: String, pairingID: String) async throws -> PairingStatusResponse {
        try await withAutoRefresh {
            try await $0.pairingStatus(deviceID: deviceID, pairingID: pairingID)
        }
    }

    // MARK: - Lifecycle

    @discardableResult
    public func checkConnection(timeout: Duration = .seconds(3)) async -> Bool {
        guard let current = active else { return false }
        if !current.isFresh(now: clock.nowDate()) {
            await invalidate(ifMatching: current.id)
            return false
        }
        let alive = await current.mesh.checkConnection(timeout: timeout)
        if !alive {
            await invalidate(ifMatching: current.id)
        }
        return alive
    }

    public func close() async {
        lifecycleGeneration &+= 1
        let current = active
        active = nil
        opening = nil
        await current?.mesh.close()
    }

    public static func toWebSocketURL(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("https://") {
            return "wss://" + trimmed.dropFirst("https://".count)
        }
        if trimmed.hasPrefix("http://") {
            return "ws://" + trimmed.dropFirst("http://".count)
        }
        return trimmed
    }
}
