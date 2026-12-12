// MeshCall client for `aa.v3.Control` backed by generated `ControlClient`.
// Handles automatic Router token acquisition, expiry renewal, and Router-restart recovery.

import Foundation
import MeshCall

public protocol TunnelIssuer: Sendable {
    func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse
}

public actor ControlPlaneClient: TunnelIssuer, SASRelayClient {
    private let auth: AuthSession
    private var mesh: Mesh?
    private var activeToken: RouterTokenEntry?
    private var activeTokenExpiry: Date?

    public init(auth: AuthSession) {
        self.auth = auth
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

    private func isTokenFresh() -> Bool {
        guard let exp = activeTokenExpiry else { return activeToken != nil }
        return exp.timeIntervalSinceNow > 60
    }

    private func client(forceRefresh: Bool = false) async throws -> ControlClient {
        if !forceRefresh, let mesh, isTokenFresh() {
            return ControlClient(mesh)
        }
        if let old = mesh {
            self.mesh = nil
            await old.close()
        }

        let http = try await auth.httpClient()
        let accessToken = try await auth.validAccessToken()
        let clientID = try await auth.clientID()
        let tokenResponse = try await http.issueRouterToken(accessToken: accessToken, clientID: clientID, platform: "ios")
        guard let first = tokenResponse.tokens.first else {
            throw ControlHTTPError.serverError(status: 503, code: "no_router_token", message: "控制面未返回可用的 Router 节点")
        }

        let urls = tokenResponse.tokens.map { Self.toWebSocketURL($0.routerURL) }
        let router = try Router(urls: urls)
        let newMesh = try Mesh(router, options: MeshOptions(credentials: .bearer(first.token)))
        self.mesh = newMesh
        self.activeToken = first
        self.activeTokenExpiry = Self.parseISO8601Date(first.expiresAt)
        return ControlClient(newMesh)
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
        let current = try await client(forceRefresh: false)
        do {
            return try await operation(current)
        } catch {
            guard shouldRefresh(on: error) else { throw error }
            let refreshed = try await client(forceRefresh: true)
            return try await operation(refreshed)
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
        guard let current = mesh else { return false }
        if !isTokenFresh() {
            mesh = nil
            activeToken = nil
            activeTokenExpiry = nil
            await current.close()
            return false
        }
        let alive = await current.checkConnection(timeout: timeout)
        if !alive {
            if mesh === current {
                mesh = nil
                activeToken = nil
                activeTokenExpiry = nil
            }
            await current.close()
        }
        return alive
    }

    public func close() async {
        let current = mesh
        mesh = nil
        activeToken = nil
        activeTokenExpiry = nil
        await current?.close()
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
