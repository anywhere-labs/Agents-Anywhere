// One pooled MeshCall tunnel per device covering the 7 v3 business services:
// `aap.v1.Agents`, `aap.v1.Sessions`, `aa.v3.Agents`, `aa.v3.Device`, `aa.v3.Terminals`, `aa.v3.Logs`, `aa.v3.Previews`.
//
// Security invariants (docs/v3/next-architecture-proposal.md):
//   1. Single-device business operations ALWAYS go over a device tunnel (never via Control Plane).
//   2. A device pinned locally (`requireE2EE`) or hinted `encrypted` is ONLY reached via `Noise_IK`
//      with the pinned `device_pub` and this installation's Keychain X25519 key (no `IKpsk2`, no plaintext fallback).
//   3. Generic bridge RPC forwarding strictly whitelists only the 7 device business services.

import Foundation
import MeshCall

public struct DeviceTunnelInfo: Sendable, Hashable {
    public let deviceID: String
    public let encrypted: Bool
    public let tunnelID: String

    public init(deviceID: String, encrypted: Bool, tunnelID: String) {
        self.deviceID = deviceID
        self.encrypted = encrypted
        self.tunnelID = tunnelID
    }
}

public enum DeviceBusinessServices {
    public static let allowed: Set<String> = [
        "aap.v1.Agents",
        "aap.v1.Sessions",
        "aa.v3.Agents",
        "aa.v3.Device",
        "aa.v3.Terminals",
        "aa.v3.Logs",
        "aa.v3.Previews",
    ]

    public static func isAllowed(_ service: String) -> Bool {
        allowed.contains(service)
    }
}

public actor DeviceTunnelPool {
    public struct PooledTunnel: Sendable {
        public let mesh: Mesh
        public let info: DeviceTunnelInfo
        public let expiresAt: Date?

        public func isExpiringSoon(margin: TimeInterval = 60, now: Date = Date()) -> Bool {
            guard let expiresAt else { return false }
            return expiresAt.timeIntervalSince(now) <= margin
        }
    }

    public static let clientPlatformMetadataKey = "aa-client-platform"
    public static let clientPlatformMetadataValue = "ios"

    private static var defaultMeshOptions: MeshOptions {
        MeshOptions(
            callOptions: CallOptions(
                metadata: [clientPlatformMetadataKey: clientPlatformMetadataValue]
            )
        )
    }

    private let issuer: any TunnelIssuer
    private let trust: TrustStore
    private let identity: ClientIdentityStore
    private var pool: [String: PooledTunnel] = [:]
    private var opening: [String: Task<PooledTunnel, Error>] = [:]
    private var modeHints: [String: String] = [:]

    public init(issuer: any TunnelIssuer, trust: TrustStore, identity: ClientIdentityStore) {
        self.issuer = issuer
        self.trust = trust
        self.identity = identity
    }

    /// Record server-advertised mode hints (can only tighten enforcement, never loosen a locally pinned E2EE device).
    public func updateModeHints(_ devices: [ListDevicesResponseDeviceRecord]) {
        for device in devices {
            modeHints[device.id] = device.modeHint
        }
    }

    public func updateModeHint(deviceID: String, modeHint: String) {
        modeHints[deviceID] = modeHint
    }

    public func requiresE2EE(_ deviceID: String) -> Bool {
        trust.record(for: deviceID)?.requireE2EE == true || modeHints[deviceID] == "encrypted"
    }

    public func tunnelInfo(_ deviceID: String) -> DeviceTunnelInfo? {
        pool[deviceID]?.info
    }

    // MARK: - Pooled Connections

    public func tunnel(for deviceID: String, forceRefresh: Bool = false) async throws -> PooledTunnel {
        let needsRefresh: Bool
        if forceRefresh {
            needsRefresh = true
        } else if let existing = pool[deviceID] {
            needsRefresh = existing.isExpiringSoon()
        } else {
            needsRefresh = false
        }
        if !needsRefresh, let existing = pool[deviceID] {
            return existing
        }
        if !needsRefresh, let inFlight = opening[deviceID] {
            return try await inFlight.value
        }
        let stale = needsRefresh ? pool.removeValue(forKey: deviceID) : nil
        let task = Task<PooledTunnel, Error> {
            if let stale {
                await stale.mesh.close()
            }
            return try await self.openTunnel(deviceID: deviceID)
        }
        opening[deviceID] = task
        defer { opening[deviceID] = nil }
        let opened = try await task.value
        pool[deviceID] = opened
        return opened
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

    private static func isRefreshableTunnelError(_ error: Error, pooled: PooledTunnel) -> Bool {
        guard let mc = error as? MeshCallError else { return false }
        switch mc.code {
        case .unauthenticated, .unavailable:
            return true
        case .deadlineExceeded:
            return pooled.isExpiringSoon()
        default:
            return false
        }
    }

    /// Verify a freshly pinned SAS pairing by opening a `Noise_IK` tunnel and issuing `aa.v3.Device/info`.
    public func verifyPairedConnection(deviceID: String) async throws -> DeviceTunnelInfo {
        let pooled = try await tunnel(for: deviceID, forceRefresh: true)
        do {
            _ = try await DeviceClient(pooled.mesh, instance: deviceID).info()
            return pooled.info
        } catch {
            await invalidate(deviceID: deviceID)
            throw PairingError(.e2eHandshakeFailed, "端到端加密握手或身份校验失败：\(error.localizedDescription)")
        }
    }

    private func openTunnel(deviceID: String) async throws -> PooledTunnel {
        let pinned = trust.record(for: deviceID)
        let requireE2EE = pinned?.requireE2EE == true || modeHints[deviceID] == "encrypted"

        if requireE2EE && pinned == nil {
            throw PairingError(.e2eNotPaired, "这台加密设备尚未与本机配对，请先通过 8 位安全核对码完成配对。")
        }

        let response = try await issuer.openTunnel(deviceID: deviceID, e2eKey: pinned?.devicePub)
        let expiresAt = Self.parseISO8601Date(response.expiresAt)
        let isE2ECredential = response.credential.hasPrefix("mtun_e2e.")

        if requireE2EE {
            guard let pinned else {
                throw PairingError(.e2eNotPaired, "缺少已钉扎的设备加密公钥")
            }
            guard isE2ECredential else {
                throw PairingError(.e2eRequiredLocally, "服务端为加密设备返回了明文隧道，已拒绝连接以防止降级。")
            }
            let privateKey = try identity.privateKey()
            let grant = TunnelGrant(
                routerURL: ControlPlaneClient.toWebSocketURL(response.routerURL),
                credential: response.credential,
                instanceID: deviceID,
                tunnelID: response.tunnelID,
                e2eKey: pinned.devicePub
            )
            // Pure Noise_IK mutual authentication (IKpsk2 is permanently retired in v3).
            let e2eIdentity = E2EIdentity(privateKey: privateKey, instanceID: deviceID)
            do {
                let mesh = try Mesh(tunnel: grant, identity: e2eIdentity, options: Self.defaultMeshOptions)
                try await mesh.connect()
                return PooledTunnel(
                    mesh: mesh,
                    info: DeviceTunnelInfo(deviceID: deviceID, encrypted: true, tunnelID: response.tunnelID),
                    expiresAt: expiresAt
                )
            } catch {
                throw PairingError(.e2eHandshakeFailed, "端到端加密隧道建立失败：\(error.localizedDescription)")
            }
        }

        let grant = TunnelGrant(
            routerURL: ControlPlaneClient.toWebSocketURL(response.routerURL),
            credential: response.credential,
            instanceID: deviceID,
            tunnelID: response.tunnelID,
            e2eKey: nil
        )
        let mesh = try Mesh(tunnel: grant, options: Self.defaultMeshOptions)
        return PooledTunnel(
            mesh: mesh,
            info: DeviceTunnelInfo(deviceID: deviceID, encrypted: false, tunnelID: response.tunnelID),
            expiresAt: expiresAt
        )
    }

    // MARK: - Typed Business Service Accessors

    public func aapAgents(for deviceID: String) async throws -> AAPAgentsClient {
        let mesh = try await tunnel(for: deviceID).mesh
        return AAPAgentsClient(mesh.withCallOptions(CallOptions(instance: deviceID)))
    }

    public func aapSessions(for deviceID: String) async throws -> AAPSessionsClient {
        let mesh = try await tunnel(for: deviceID).mesh
        return AAPSessionsClient(mesh.withCallOptions(CallOptions(instance: deviceID)))
    }

    public func deviceClient(for deviceID: String) async throws -> DeviceClient {
        DeviceClient(try await tunnel(for: deviceID).mesh, instance: deviceID)
    }

    public func agentsClient(for deviceID: String) async throws -> AgentsClient {
        AgentsClient(try await tunnel(for: deviceID).mesh, instance: deviceID)
    }

    public func terminalsClient(for deviceID: String) async throws -> TerminalsClient {
        TerminalsClient(try await tunnel(for: deviceID).mesh, instance: deviceID)
    }

    public func logsClient(for deviceID: String) async throws -> LogsClient {
        LogsClient(try await tunnel(for: deviceID).mesh, instance: deviceID)
    }

    public func previewsClient(for deviceID: String) async throws -> PreviewsClient {
        PreviewsClient(try await tunnel(for: deviceID).mesh, instance: deviceID)
    }

    // MARK: - Whitelisted Generic Bridge Forwarding (`aa.native/3`)

    public func invokeWhitelistedUnary(
        deviceID: String,
        service: String,
        method: String,
        payload: JSONValue,
        options: CallOptions = CallOptions()
    ) async throws -> JSONValue {
        guard DeviceBusinessServices.isAllowed(service) else {
            throw MeshCallError(.permissionDenied, "Service \(service) is not permitted over the mobile bridge")
        }
        var callOptions = options
        if callOptions.instance == nil { callOptions.instance = deviceID }
        let pooled = try await tunnel(for: deviceID)
        do {
            return try await pooled.mesh.unary(service, method, payload, as: JSONValue.self, options: callOptions)
        } catch {
            guard Self.isRefreshableTunnelError(error, pooled: pooled) else { throw error }
            let fresh = try await tunnel(for: deviceID, forceRefresh: true)
            return try await fresh.mesh.unary(service, method, payload, as: JSONValue.self, options: callOptions)
        }
    }

    public func openWhitelistedServerStream(
        deviceID: String,
        service: String,
        method: String,
        payload: JSONValue,
        options: CallOptions = CallOptions()
    ) async throws -> ServerStream<JSONValue> {
        guard DeviceBusinessServices.isAllowed(service) else {
            throw MeshCallError(.permissionDenied, "Service \(service) is not permitted over the mobile bridge")
        }
        var callOptions = options
        if callOptions.instance == nil { callOptions.instance = deviceID }
        let pooled = try await tunnel(for: deviceID)
        do {
            return try await pooled.mesh.serverStream(service, method, payload, of: JSONValue.self, options: callOptions)
        } catch {
            guard Self.isRefreshableTunnelError(error, pooled: pooled) else { throw error }
            let fresh = try await tunnel(for: deviceID, forceRefresh: true)
            return try await fresh.mesh.serverStream(service, method, payload, of: JSONValue.self, options: callOptions)
        }
    }

    // MARK: - Lifecycle

    /// Probes every pooled tunnel, pruning any expired or dead connections so callers immediately
    /// re-open a fresh tunnel on the next RPC / stream retry. Returns pruned device IDs.
    @discardableResult
    public func checkAllConnections(timeout: Duration = .seconds(3)) async -> Set<String> {
        let entries = Array(pool)
        var pruned: Set<String> = []
        await withTaskGroup(of: (String, Bool).self) { group in
            for (deviceID, entry) in entries {
                group.addTask {
                    if entry.isExpiringSoon() {
                        return (deviceID, false)
                    }
                    let alive = await entry.mesh.checkConnection(timeout: timeout)
                    return (deviceID, alive)
                }
            }
            for await (deviceID, alive) in group where !alive {
                pruned.insert(deviceID)
            }
        }
        for deviceID in pruned {
            if let existing = pool.removeValue(forKey: deviceID) {
                await existing.mesh.close()
            }
        }
        return pruned
    }

    public func invalidate(deviceID: String) async {
        if let existing = pool.removeValue(forKey: deviceID) {
            await existing.mesh.close()
        }
    }

    public func closeAll() async {
        let all = Array(pool.values)
        pool.removeAll()
        for entry in all {
            await entry.mesh.close()
        }
    }
}
