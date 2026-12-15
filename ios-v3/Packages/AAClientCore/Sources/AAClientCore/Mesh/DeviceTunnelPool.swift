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
        public let id: UUID
        public let mesh: Mesh
        public let info: DeviceTunnelInfo
        public let expiresAt: Date?
        public let pinnedPub: String?

        public init(
            id: UUID = UUID(),
            mesh: Mesh,
            info: DeviceTunnelInfo,
            expiresAt: Date?,
            pinnedPub: String? = nil
        ) {
            self.id = id
            self.mesh = mesh
            self.info = info
            self.expiresAt = expiresAt
            self.pinnedPub = pinnedPub
        }

        public func isExpiringSoon(margin: TimeInterval = 60, now: Date = Date()) -> Bool {
            guard let expiresAt else { return false }
            return expiresAt.timeIntervalSince(now) <= margin
        }
    }

    public static let clientPlatformMetadataKey = "aa-client-platform"
    public static let clientPlatformMetadataValue = "ios"
    public static let clientUserNameMetadataKey = "aa-client-user-name"
    public static let maxClientUserNameLength = 64

    public static func normalizedClientUserName(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return String(trimmed.prefix(maxClientUserNameLength))
    }

    public static func makeDefaultMetadata(userName: String?) -> [String: String] {
        var metadata = [clientPlatformMetadataKey: clientPlatformMetadataValue]
        if let normalized = normalizedClientUserName(userName) {
            metadata[clientUserNameMetadataKey] = normalized
        }
        return metadata
    }

    private func currentMeshOptions() -> MeshOptions {
        MeshOptions(
            callOptions: CallOptions(
                metadata: Self.makeDefaultMetadata(userName: clientUserName)
            )
        )
    }

    private let issuer: any TunnelIssuer
    private let trust: TrustStore
    private let identity: ClientIdentityStore
    private var pool: [String: PooledTunnel] = [:]
    private var opening: [String: (id: UUID, task: Task<PooledTunnel, Error>)] = [:]
    private var generation: [String: UInt64] = [:]
    private var modeHints: [String: String] = [:]
    private var e2ePublicKeyHints: [String: String] = [:]
    private var clientUserName: String?
    private var clientRevokedHandler: (@Sendable (String) -> Void)?

    public init(issuer: any TunnelIssuer, trust: TrustStore, identity: ClientIdentityStore) {
        self.issuer = issuer
        self.trust = trust
        self.identity = identity
    }

    public func setClientUserName(_ displayName: String?) async {
        let next = Self.normalizedClientUserName(displayName)
        guard next != clientUserName else { return }
        clientUserName = next
        // Close existing pooled tunnels so subsequent RPCs carry the updated `aa-client-user-name` metadata.
        if !pool.isEmpty {
            await closeAll()
        }
    }

    public func setClientRevokedHandler(_ handler: (@Sendable (String) -> Void)?) {
        self.clientRevokedHandler = handler
    }

    private func emitClientRevoked(deviceID: String) {
        clientRevokedHandler?(deviceID)
    }

    /// Record server-advertised mode & E2E public key hints (can only tighten enforcement,
    /// never loosen a locally pinned E2EE device).
    public func updateModeHints(_ devices: [ListDevicesResponseDeviceRecord]) {
        for device in devices {
            modeHints[device.id] = device.modeHint
            if let pubHint = device.e2ePublicKeyHint, !pubHint.isEmpty {
                e2ePublicKeyHints[device.id] = pubHint
            } else {
                e2ePublicKeyHints.removeValue(forKey: device.id)
            }
        }
    }

    public func updateModeHint(deviceID: String, modeHint: String, e2ePublicKeyHint: String? = nil) {
        modeHints[deviceID] = modeHint
        if let e2ePublicKeyHint, !e2ePublicKeyHint.isEmpty {
            e2ePublicKeyHints[deviceID] = e2ePublicKeyHint
        } else if modeHint == "normal" {
            e2ePublicKeyHints.removeValue(forKey: deviceID)
        }
    }

    public func requiresE2EE(_ deviceID: String) -> Bool {
        trust.record(for: deviceID)?.requireE2EE == true || modeHints[deviceID] == "encrypted"
    }

    public func tunnelInfo(_ deviceID: String) -> DeviceTunnelInfo? {
        pool[deviceID]?.info
    }

    // MARK: - Pooled Connections

    public func tunnel(for deviceID: String, forceRefresh: Bool = false) async throws -> PooledTunnel {
        if !forceRefresh, let existing = pool[deviceID], !existing.isExpiringSoon() {
            return existing
        }
        if !forceRefresh, let inFlight = opening[deviceID] {
            return try await inFlight.task.value
        }

        let stale = pool.removeValue(forKey: deviceID)
        if forceRefresh {
            generation[deviceID, default: 0] &+= 1
        }
        let startGen = generation[deviceID, default: 0]
        let opID = UUID()
        let task = Task<PooledTunnel, Error> {
            let opened = try await self.openTunnel(deviceID: deviceID)
            if let stale {
                Task { await stale.mesh.close() }
            }
            return opened
        }
        opening[deviceID] = (id: opID, task: task)
        defer {
            if opening[deviceID]?.id == opID {
                opening[deviceID] = nil
            }
        }
        let opened = try await task.value
        if generation[deviceID, default: 0] != startGen {
            await opened.mesh.close()
            // A concurrent invalidation or newer refresh superseded us; return the active/fresh tunnel instead.
            return try await tunnel(for: deviceID, forceRefresh: false)
        }
        if let previous = pool[deviceID], previous.id != opened.id {
            Task { await previous.mesh.close() }
        }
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

    /// True ONLY when the MeshCall Router itself refused the tunnel/router credential
    /// (`code == .unauthenticated` with `details.source == "router"`), never for application-level
    /// `client_revoked` or `client_not_paired`.
    public static func isRouterRefusal(_ error: Error) -> Bool {
        guard let mc = error as? MeshCallError else { return false }
        return mc.code == .unauthenticated && mc.source == "router"
    }

    /// 1:1 port of `isClientRevokedRpcError` in `web-v3/lib/mesh/device-tunnel.ts`:
    /// - Explicit Connector revocation signal (`details.reason == "client_revoked"` or `"client_not_paired"`);
    /// - Or server-side Noise_IK handshake refusal (`source == "server"`, `reason == "e2e_handshake_failed"`)
    ///   when the device still advertises the exact same public key (`devicePubHint == pinnedPub`).
    /// - Never fires on Router refusals or when `modeHint == "normal"` (downgrade must go through user confirmation).
    public static func isClientRevokedError(
        _ error: Error,
        devicePubHint: String?,
        pinnedPub: String?,
        modeHint: String? = nil
    ) -> Bool {
        if modeHint == "normal" { return false }
        if isRouterRefusal(error) { return false }
        guard let mc = error as? MeshCallError else { return false }
        if mc.reason == "client_revoked" || mc.reason == "client_not_paired" {
            return true
        }
        if mc.source == "server",
           mc.reason == "e2e_handshake_failed",
           let devicePubHint, !devicePubHint.isEmpty,
           let pinnedPub, !pinnedPub.isEmpty,
           devicePubHint == pinnedPub {
            return true
        }
        return false
    }

    private static func isRefreshableTunnelError(_ error: Error, pooled: PooledTunnel) -> Bool {
        guard let mc = error as? MeshCallError else { return false }
        // Never refresh/retry an explicit client revocation; let revocation handling clear local trust cleanly.
        if mc.reason == "client_revoked" || mc.reason == "client_not_paired" {
            return false
        }
        switch mc.code {
        case .unauthenticated, .unavailable:
            return true
        case .deadlineExceeded:
            return pooled.isExpiringSoon()
        default:
            return false
        }
    }

    /// Errors guaranteed to happen before the server ever received the RPC (safe to retry even for non-idempotent writes).
    public static func isPreDispatchTunnelError(_ error: Error) -> Bool {
        guard let mc = error as? MeshCallError else { return false }
        if mc.reason == "client_revoked" || mc.reason == "client_not_paired" {
            return false
        }
        if mc.code == .unauthenticated { return true }
        if mc.code == .unavailable && mc.message.localizedCaseInsensitiveContains("client is closed") {
            return true
        }
        return false
    }

    /// Inspects an RPC/stream error on `deviceID`. If it indicates that an encrypted device revoked
    /// this client's pairing, immediately evicts the tunnel, invokes the revocation callback, and
    /// returns `PairingError(.tunnelRevoked, ...)`. Otherwise returns the original error unchanged.
    public func classifyStreamError(
        deviceID: String,
        error: Error,
        tunnelID: UUID? = nil,
        wasEncrypted: Bool? = nil,
        pinnedPub: String? = nil
    ) async -> Error {
        if let pairing = error as? PairingError {
            return pairing
        }
        let pooled = pool[deviceID]
        let isEncrypted = wasEncrypted ?? pooled?.info.encrypted ?? (trust.record(for: deviceID)?.requireE2EE == true)
        guard isEncrypted else { return error }

        let resolvedPinned = pinnedPub ?? pooled?.pinnedPub ?? trust.record(for: deviceID)?.devicePub
        let pubHint = e2ePublicKeyHints[deviceID]
        let modeHint = modeHints[deviceID]

        guard Self.isClientRevokedError(
            error,
            devicePubHint: pubHint,
            pinnedPub: resolvedPinned,
            modeHint: modeHint
        ) else {
            return error
        }

        if let tunnelID {
            _ = await invalidate(deviceID: deviceID, ifMatching: tunnelID)
        } else {
            _ = await invalidate(deviceID: deviceID)
        }
        emitClientRevoked(deviceID: deviceID)
        let message = (error as? MeshCallError)?.message ?? "此客户端的配对已被设备移除，请重新配对。"
        return PairingError(.tunnelRevoked, message.isEmpty ? "此客户端的配对已被设备移除，请重新配对。" : message)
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
        if pinned?.requireE2EE == true && modeHints[deviceID] == "normal" {
            throw PairingError(
                .e2eRequiredLocally,
                "该设备当前报告为标准保护，但此应用仍要求端到端加密连接。请确认以标准保护重新连接后再试。"
            )
        }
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
                let mesh = try Mesh(tunnel: grant, identity: e2eIdentity, options: currentMeshOptions())
                try await mesh.connect()
                return PooledTunnel(
                    mesh: mesh,
                    info: DeviceTunnelInfo(deviceID: deviceID, encrypted: true, tunnelID: response.tunnelID),
                    expiresAt: expiresAt,
                    pinnedPub: pinned.devicePub
                )
            } catch {
                if Self.isClientRevokedError(
                    error,
                    devicePubHint: e2ePublicKeyHints[deviceID],
                    pinnedPub: pinned.devicePub,
                    modeHint: modeHints[deviceID]
                ) {
                    emitClientRevoked(deviceID: deviceID)
                    let msg = (error as? MeshCallError)?.message ?? "此客户端的配对已被设备移除，请重新配对。"
                    throw PairingError(.tunnelRevoked, msg.isEmpty ? "此客户端的配对已被设备移除，请重新配对。" : msg)
                }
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
        let mesh = try Mesh(tunnel: grant, options: currentMeshOptions())
        return PooledTunnel(
            mesh: mesh,
            info: DeviceTunnelInfo(deviceID: deviceID, encrypted: false, tunnelID: response.tunnelID),
            expiresAt: expiresAt,
            pinnedPub: nil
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

    // MARK: - Auto-Refreshing Tunnel Execution (Safe Concurrent Retry)

    /// Executes `operation` on a pooled tunnel, automatically rotating ONLY the failed tunnel instance and
    /// retrying once on refreshable transport errors (`unavailable` / `Client is closed` / `unauthenticated`).
    /// Concurrent callers failing on the same dead tunnel coalesce cleanly onto a single fresh tunnel without
    /// ever closing each other's newly opened replacement.
    public nonisolated func withTunnel<T: Sendable>(
        for deviceID: String,
        preDispatchOnly: Bool = false,
        operation: @Sendable (PooledTunnel) async throws -> T
    ) async throws -> T {
        let first = try await tunnel(for: deviceID)
        do {
            return try await operation(first)
        } catch {
            let classifiedFirst = await classifyStreamError(
                deviceID: deviceID,
                error: error,
                tunnelID: first.id,
                wasEncrypted: first.info.encrypted,
                pinnedPub: first.pinnedPub
            )
            if classifiedFirst is PairingError {
                throw classifiedFirst
            }
            let shouldRetry = preDispatchOnly
                ? Self.isPreDispatchTunnelError(classifiedFirst)
                : Self.isRefreshableTunnelError(classifiedFirst, pooled: first)
            guard shouldRetry else { throw classifiedFirst }
            await invalidate(deviceID: deviceID, ifMatching: first.id)
            let fresh = try await tunnel(for: deviceID)
            do {
                return try await operation(fresh)
            } catch {
                throw await classifyStreamError(
                    deviceID: deviceID,
                    error: error,
                    tunnelID: fresh.id,
                    wasEncrypted: fresh.info.encrypted,
                    pinnedPub: fresh.pinnedPub
                )
            }
        }
    }

    public nonisolated func withAAPAgents<T: Sendable>(
        for deviceID: String,
        operation: @Sendable (AAPAgentsClient) async throws -> T
    ) async throws -> T {
        try await withTunnel(for: deviceID) { pooled in
            let client = AAPAgentsClient(pooled.mesh.withCallOptions(CallOptions(instance: deviceID)))
            return try await operation(client)
        }
    }

    public nonisolated func withAAPSessions<T: Sendable>(
        for deviceID: String,
        preDispatchOnly: Bool = false,
        operation: @Sendable (AAPSessionsClient) async throws -> T
    ) async throws -> T {
        try await withTunnel(for: deviceID, preDispatchOnly: preDispatchOnly) { pooled in
            let client = AAPSessionsClient(pooled.mesh.withCallOptions(CallOptions(instance: deviceID)))
            return try await operation(client)
        }
    }

    public nonisolated func withDeviceClient<T: Sendable>(
        for deviceID: String,
        operation: @Sendable (DeviceClient) async throws -> T
    ) async throws -> T {
        try await withTunnel(for: deviceID) { pooled in
            let client = DeviceClient(pooled.mesh, instance: deviceID)
            return try await operation(client)
        }
    }

    public nonisolated func withAgentsClient<T: Sendable>(
        for deviceID: String,
        operation: @Sendable (AgentsClient) async throws -> T
    ) async throws -> T {
        try await withTunnel(for: deviceID) { pooled in
            let client = AgentsClient(pooled.mesh, instance: deviceID)
            return try await operation(client)
        }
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
        if callOptions.timeout == nil, service == "aa.v3.Agents" {
            if method == "subscription_usage" {
                callOptions.timeout = SubscriptionUsageLogic.rpcTimeout
            } else if method == "apply_agent_config" || method == "restore_agent_config" {
                callOptions.timeout = .seconds(30)
            }
        }
        let finalOptions = callOptions
        return try await withTunnel(for: deviceID) { pooled in
            try await pooled.mesh.unary(service, method, payload, as: JSONValue.self, options: finalOptions)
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
        if callOptions.timeout == nil, service == "aa.v3.Agents" {
            if method == "subscription_usage" {
                callOptions.timeout = SubscriptionUsageLogic.rpcTimeout
            } else if method == "apply_agent_config" || method == "restore_agent_config" {
                callOptions.timeout = .seconds(30)
            }
        }
        let finalOptions = callOptions
        return try await withTunnel(for: deviceID) { pooled in
            try await pooled.mesh.serverStream(service, method, payload, of: JSONValue.self, options: finalOptions)
        }
    }

    // MARK: - Lifecycle

    /// Probes every pooled tunnel, pruning ONLY the exact tunnel instance that failed or is expiring soon so a
    /// replacement tunnel opened concurrently during the probe is never closed out from under active callers.
    @discardableResult
    public func checkAllConnections(timeout: Duration = .seconds(3)) async -> Set<String> {
        let entries = Array(pool)
        var pruned: [(deviceID: String, tunnelID: UUID)] = []
        await withTaskGroup(of: (String, UUID, Bool).self) { group in
            for (deviceID, entry) in entries {
                group.addTask {
                    if entry.isExpiringSoon() {
                        return (deviceID, entry.id, false)
                    }
                    let alive = await entry.mesh.checkConnection(timeout: timeout)
                    return (deviceID, entry.id, alive)
                }
            }
            for await (deviceID, tunnelID, alive) in group where !alive {
                pruned.append((deviceID, tunnelID))
            }
        }
        var prunedDeviceIDs: Set<String> = []
        for item in pruned {
            if await invalidate(deviceID: item.deviceID, ifMatching: item.tunnelID) {
                prunedDeviceIDs.insert(item.deviceID)
            }
        }
        return prunedDeviceIDs
    }

    /// Invalidates the pooled tunnel for `deviceID`. When `ifMatching` is provided, only removes & closes the tunnel
    /// if the currently pooled instance still has that exact ID (preventing stale callers or probes from closing a
    /// freshly opened replacement tunnel). Returns `true` if a tunnel was actually evicted.
    @discardableResult
    public func invalidate(deviceID: String, ifMatching tunnelID: UUID? = nil) async -> Bool {
        if let tunnelID {
            guard let existing = pool[deviceID], existing.id == tunnelID else {
                return false
            }
            pool.removeValue(forKey: deviceID)
            await existing.mesh.close()
            return true
        }
        generation[deviceID, default: 0] &+= 1
        opening.removeValue(forKey: deviceID)
        if let existing = pool.removeValue(forKey: deviceID) {
            await existing.mesh.close()
            return true
        }
        return false
    }

    public func closeAll() async {
        for deviceID in Set(pool.keys).union(opening.keys) {
            generation[deviceID, default: 0] &+= 1
        }
        opening.removeAll()
        let all = Array(pool.values)
        pool.removeAll()
        for entry in all {
            await entry.mesh.close()
        }
    }
}
