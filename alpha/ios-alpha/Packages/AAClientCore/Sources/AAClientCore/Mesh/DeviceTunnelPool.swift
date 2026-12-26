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
    public let isLan: Bool
    public let isRelayed: Bool
    public let isCloudRelayed: Bool
    public let activeEndpoint: String?
    public let activeEndpointKind: String?
    public let relayHostDeviceID: String?

    public init(
        deviceID: String,
        encrypted: Bool,
        tunnelID: String,
        isLan: Bool = false,
        isRelayed: Bool = false,
        isCloudRelayed: Bool = false,
        activeEndpoint: String? = nil,
        activeEndpointKind: String? = nil,
        relayHostDeviceID: String? = nil
    ) {
        self.deviceID = deviceID
        self.encrypted = encrypted
        self.tunnelID = tunnelID
        self.isLan = isLan
        self.isRelayed = isRelayed
        self.isCloudRelayed = isCloudRelayed
        self.activeEndpoint = activeEndpoint
        self.activeEndpointKind = activeEndpointKind
        self.relayHostDeviceID = relayHostDeviceID
    }
}

public struct LanPeersListResult: Sendable, Hashable {
    public let supported: Bool
    public let peers: [LanRelayedPeerInfo]

    public init(supported: Bool, peers: [LanRelayedPeerInfo]) {
        self.supported = supported
        self.peers = peers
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

    private static let idempotentMethodsByService: [String: Set<String>] = [
        "aap.v1.Agents": [
            "get_agents",
            "inspect_context",
        ],
        "aap.v1.Sessions": [
            "get_sessions",
            "get_session",
            "get_snapshot",
            "get_timeline",
            "get_commands",
            "get_slot",
            "rename",
            "delete",
            "cancel_queued",
            "set_selections",
        ],
        "aa.v3.Device": [
            "info",
            "list_projects",
            "ensure_project",
            "update_project",
            "reorder_project",
            "delete_project",
            "update_settings",
            "set_session_pinned",
            "reorder_session",
            "mark_session_read",
            "set_session_layout",
            "update_session_tab",
            "close_session_tabs",
            "reorder_session_tabs",
            "rename_session",
            "set_session_archived",
            "export_session_context",
            "fs_list",
            "fs_search",
            "fs_stat",
            "fs_read",
            "git_status",
            "git_diff",
            "lan_list_peers",
            "lan_set_peer_relay",
            "lan_get_info",
            "lan_list_paired_clients",
            "list_paired_clients",
        ],
        "aa.v3.Agents": [
            "list",
            "get_config",
            "subscription_usage",
            "check_updates",
            "probe_models",
        ],
        "aa.v3.Logs": [
            "list",
            "read",
            "tail",
            "get",
            "query",
        ],
        "aa.v3.Previews": [
            "list",
            "get",
        ],
        "aa.v3.Terminals": [
            "list",
            "get",
            "resize",
        ],
    ]

    /// Single source of truth for whether a generic unary device RPC is safe to auto-retry after
    /// transport dispatch on `.unavailable`. Defaults to `false` (pre-dispatch retry only) so
    /// non-idempotent mutations (`fork`, `run_action`, `run_command`, `promote_queued`, `interact`,
    /// `interrupt`, `create`, `Terminals/exec`, `Device/fs_mkdir`, etc.) are never blindly executed twice.
    public static func isPostDispatchRetrySafe(
        service: String,
        method: String,
        payload: JSONValue? = nil,
        options: CallOptions = CallOptions()
    ) -> Bool {
        if options.idempotent || options.idempotencyKey != nil {
            return true
        }
        if service == AAPServiceName.sessions && method == "send" {
            if let raw = payload?["client_msg_id"]?.stringValue,
               !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
            return false
        }
        return idempotentMethodsByService[service]?.contains(method) ?? false
    }
}

public actor DeviceTunnelPool {
    public struct PooledTunnel: Sendable {
        public let id: UUID
        public let rpc: any MeshCallRPC
        public let mesh: Mesh?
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
            self.rpc = mesh
            self.mesh = mesh
            self.info = info
            self.expiresAt = expiresAt
            self.pinnedPub = pinnedPub
        }

        public init(
            id: UUID = UUID(),
            rpc: any MeshCallRPC,
            mesh: Mesh? = nil,
            info: DeviceTunnelInfo,
            expiresAt: Date?,
            pinnedPub: String? = nil
        ) {
            self.id = id
            self.rpc = rpc
            self.mesh = mesh
            self.info = info
            self.expiresAt = expiresAt
            self.pinnedPub = pinnedPub
        }

        public func isExpiringSoon(margin: TimeInterval = 60, now: Date) -> Bool {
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
    internal let clock: any ClockService
    private let lanHTTP: LanHTTPClient
    private let lanProber: LanEndpointProber
    private let tunnelOpenerOverride: (@Sendable (String) async throws -> PooledTunnel)?
    private var pool: [String: PooledTunnel] = [:]
    private var opening: [String: (id: UUID, task: Task<PooledTunnel, Error>)] = [:]
    private var generation: [String: UInt64] = [:]
    private var modeHints: [String: String] = [:]
    private var e2ePublicKeyHints: [String: String] = [:]
    private var lanDirectDevices: [String: LanDirectDeviceRecord] = [:]
    private var lanRelayedPeers: [String: LanRelayedDeviceMeta] = [:]
    private var lanClockOffsetsMs: [String: Int64] = [:]
    private var clientUserName: String?
    private var clientRevokedHandler: (@Sendable (String) -> Void)?
    private var lanEndpointConnectedHandler: (@Sendable (String, LanEndpointSpec, [LanEndpointSpec], LanHelloPayload, Int) -> Void)?
    private var lanConnectionFailedHandler: (@Sendable (String, String) -> Void)?
    private var connectionResultHandler: (@Sendable (TelemetryConnection, TelemetryOutcome, Double, String?) -> Void)?

    public init(
        issuer: any TunnelIssuer,
        trust: TrustStore,
        identity: ClientIdentityStore,
        lanTransport: any LanHTTPTransport,
        clock: any ClockService
    ) {
        self.issuer = issuer
        self.trust = trust
        self.identity = identity
        self.clock = clock
        let lanClient = LanHTTPClient(transport: lanTransport, clock: clock)
        self.lanHTTP = lanClient
        self.lanProber = LanEndpointProber(client: lanClient)
        self.tunnelOpenerOverride = nil
    }

    public init(
        issuer: any TunnelIssuer,
        trust: TrustStore,
        identity: ClientIdentityStore,
        lanHttpService: any HttpService,
        clock: any ClockService
    ) {
        self.init(
            issuer: issuer,
            trust: trust,
            identity: identity,
            lanTransport: HttpServiceLanHTTPTransport(httpService: lanHttpService, clock: clock),
            clock: clock
        )
    }

    internal init(
        issuer: any TunnelIssuer,
        trust: TrustStore,
        identity: ClientIdentityStore,
        lanTransport: any LanHTTPTransport,
        clock: any ClockService,
        tunnelOpener: @escaping @Sendable (String) async throws -> PooledTunnel
    ) {
        self.issuer = issuer
        self.trust = trust
        self.identity = identity
        self.clock = clock
        let lanClient = LanHTTPClient(transport: lanTransport, clock: clock)
        self.lanHTTP = lanClient
        self.lanProber = LanEndpointProber(client: lanClient)
        self.tunnelOpenerOverride = tunnelOpener
    }

    public func setLanEndpointConnectedHandler(
        _ handler: (@Sendable (String, LanEndpointSpec, [LanEndpointSpec], LanHelloPayload, Int) -> Void)?
    ) {
        self.lanEndpointConnectedHandler = handler
    }

    public func setLanConnectionFailedHandler(_ handler: (@Sendable (String, String) -> Void)?) {
        self.lanConnectionFailedHandler = handler
    }

    public func setConnectionResultHandler(
        _ handler: (@Sendable (TelemetryConnection, TelemetryOutcome, Double, String?) -> Void)?
    ) {
        self.connectionResultHandler = handler
    }

    public func registerLanDirectDevice(_ record: LanDirectDeviceRecord) {
        let previous = lanDirectDevices[record.deviceID]
        lanDirectDevices[record.deviceID] = record
        modeHints[record.deviceID] = "encrypted"
        e2ePublicKeyHints[record.deviceID] = record.e2ePublicKey
        // If user pinned/unpinned an endpoint and it differs from the currently active socket, drop pooled tunnel.
        if let previous, previous.pinnedEndpoint != record.pinnedEndpoint {
            if let existing = pool.removeValue(forKey: record.deviceID) {
                generation[record.deviceID, default: 0] &+= 1
                Task { await existing.mesh?.close() }
            }
        }
    }

    public func unregisterLanDirectDevice(deviceID: String) async {
        lanDirectDevices.removeValue(forKey: deviceID)
        lanClockOffsetsMs.removeValue(forKey: deviceID)
        await invalidate(deviceID: deviceID)
        await unregisterLanRelayedPeers(hostedBy: deviceID)
    }

    public func registerLanRelayedPeer(_ peer: LanRelayedDeviceMeta) {
        // Strict 1-hop invariant: never register a relayed peer if it duplicates a direct device or points to itself.
        guard lanDirectDevices[peer.peerDeviceID] == nil,
              peer.relayHostDeviceID != peer.peerDeviceID
        else { return }
        if let existing = lanRelayedPeers[peer.peerDeviceID],
           (existing.relayHostDeviceID != peer.relayHostDeviceID || existing.viaCloud != peer.viaCloud) {
            generation[peer.peerDeviceID, default: 0] &+= 1
            pool.removeValue(forKey: peer.peerDeviceID)
        }
        lanRelayedPeers[peer.peerDeviceID] = peer
        modeHints[peer.peerDeviceID] = "encrypted"
    }

    public func unregisterLanRelayedPeer(deviceID: String) async {
        lanRelayedPeers.removeValue(forKey: deviceID)
        await invalidate(deviceID: deviceID)
    }

    public func unregisterLanRelayedPeers(hostedBy hostDeviceID: String) async {
        let victims = lanRelayedPeers.values
            .filter { $0.relayHostDeviceID == hostDeviceID }
            .map(\.peerDeviceID)
        for peerID in victims {
            lanRelayedPeers.removeValue(forKey: peerID)
            await invalidate(deviceID: peerID)
        }
    }

    public func isLanDirectDevice(_ deviceID: String) -> Bool {
        lanDirectDevices[deviceID] != nil
    }

    public func isLanRelayedDevice(_ deviceID: String) -> Bool {
        lanRelayedPeers[deviceID] != nil
    }

    public func isCloudRelayedDevice(_ deviceID: String) -> Bool {
        lanRelayedPeers[deviceID]?.viaCloud == true
    }

    public func isLanDevice(_ deviceID: String) -> Bool {
        lanDirectDevices[deviceID] != nil || lanRelayedPeers[deviceID] != nil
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
        lanDirectDevices[deviceID] != nil
            || lanRelayedPeers[deviceID] != nil
            || trust.record(for: deviceID)?.requireE2EE == true
            || modeHints[deviceID] == "encrypted"
    }

    public func tunnelInfo(_ deviceID: String) -> DeviceTunnelInfo? {
        pool[deviceID]?.info
    }

    // MARK: - Pooled Connections

    public func tunnel(for deviceID: String, forceRefresh: Bool = false) async throws -> PooledTunnel {
        if !forceRefresh, let existing = pool[deviceID], !existing.isExpiringSoon(now: clock.nowDate()) {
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
                Task { await stale.mesh?.close() }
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
            await opened.mesh?.close()
            // A concurrent invalidation or newer refresh superseded us; return the active/fresh tunnel instead.
            return try await tunnel(for: deviceID, forceRefresh: false)
        }
        if let previous = pool[deviceID], previous.id != opened.id {
            Task { await previous.mesh?.close() }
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

    internal static func isRefreshableTunnelError(_ error: Error, pooled: PooledTunnel, now: Date) -> Bool {
        guard let mc = error as? MeshCallError else { return false }
        // Never refresh/retry an explicit client revocation; let revocation handling clear local trust cleanly.
        if mc.reason == "client_revoked" || mc.reason == "client_not_paired" {
            return false
        }
        switch mc.code {
        case .unauthenticated, .unavailable:
            return true
        case .deadlineExceeded:
            return pooled.isExpiringSoon(now: now)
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
        if mc.code == .unavailable {
            let msg = mc.message.lowercased()
            if msg.contains("client is closed")
                || msg.contains("client is not connected")
                || msg.contains("could not connect") {
                return true
            }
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
            _ = try await DeviceClient(pooled.rpc, instance: deviceID).info()
            return pooled.info
        } catch {
            await invalidate(deviceID: deviceID)
            throw PairingError(.e2eHandshakeFailed, "端到端加密握手或身份校验失败：\(error.localizedDescription)")
        }
    }

    private func openTunnel(deviceID: String) async throws -> PooledTunnel {
        let connection: TelemetryConnection =
            if lanRelayedPeers[deviceID] != nil {
                .lanRelay
            } else if lanDirectDevices[deviceID] != nil {
                .lan
            } else {
                .cloud
            }
        let startedMs = clock.monotonicMs()
        do {
            let opened = try await openTunnelCore(deviceID: deviceID)
            let ms = Double(max(0, clock.monotonicMs() - startedMs))
            connectionResultHandler?(connection, .ok, ms, nil)
            return opened
        } catch {
            if !(error is CancellationError) {
                let ms = Double(max(0, clock.monotonicMs() - startedMs))
                let code = TelemetryReporter.classifyError(error)
                connectionResultHandler?(connection, .error, ms, code)
            }
            throw error
        }
    }

    private func openTunnelCore(deviceID: String) async throws -> PooledTunnel {
        if let tunnelOpenerOverride {
            return try await tunnelOpenerOverride(deviceID)
        }
        if let relayed = lanRelayedPeers[deviceID] {
            return try await openLanRelayedTunnel(peer: relayed)
        }
        if let directLan = lanDirectDevices[deviceID] {
            return try await openLanDirectTunnel(record: directLan)
        }

        let pinned = trust.record(for: deviceID)
        if pinned?.requireE2EE == true && modeHints[deviceID] == "normal" {
            throw PairingError(
                .e2eRequiredLocally,
                "该设备当前报告为标准保护，但此应用仍要求端到端加密连接。请确认以标准保护重新连接后再试。"
            )
        }
        let requireE2EE = pinned?.requireE2EE == true || modeHints[deviceID] == "encrypted"

        if requireE2EE && pinned == nil {
            throw PairingError(.e2eNotPaired, "这台加密设备尚未与本机配对，请先核对 8 位安全码完成配对。")
        }

        let response = try await issuer.openTunnel(deviceID: deviceID, e2eKey: pinned?.devicePub)
        let expiresAt = Self.parseISO8601Date(response.expiresAt)
        let isE2ECredential = response.credential.hasPrefix("mtun_e2e.")

        if requireE2EE {
            guard let pinned else {
                throw PairingError(.e2eNotPaired, "缺少这台设备的加密信任记录，请重新配对。")
            }
            guard isE2ECredential else {
                throw PairingError(.e2eRequiredLocally, "服务器返回了非加密连接，为保障安全已拒绝连接。")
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

    // MARK: - Direct LAN & Strict 1-Hop Relayed Tunnel Openers

    private func openLanDirectTunnel(record: LanDirectDeviceRecord) async throws -> PooledTunnel {
        let deviceID = record.deviceID
        let pinnedPub = trust.record(for: deviceID)?.devicePub ?? record.e2ePublicKey
        guard !pinnedPub.isEmpty else {
            throw PairingError(.e2eNotPaired, "缺少这台设备的加密配对记录，请重新配对。")
        }

        let probeResult = await lanProber.probe(
            endpoints: record.endpoints,
            options: LanProbeOptions(
                lastGoodEndpoint: record.lastGoodEndpoint,
                pinnedEndpoint: record.pinnedEndpoint,
                expectedDeviceID: deviceID,
                expectedE2EPublicKey: pinnedPub
            )
        )
        let match: LanProbeMatch
        switch probeResult {
        case .matched(let found):
            match = found
        case .failed(let code, let message, _):
            lanConnectionFailedHandler?(deviceID, message)
            throw LanError(code, message)
        }

        let privateKey = try identity.privateKey()
        let publicKey = try identity.publicKey()
        let initialOffset = lanClockOffsetsMs[deviceID] ?? 0

        let openResponse: LanTunnelOpenResponse
        let updatedOffset: Int64
        do {
            let opened = try await lanHTTP.openTunnel(
                endpoint: match.endpoint,
                deviceID: deviceID,
                hostE2EPublicKey: pinnedPub,
                clientPrivateKey: privateKey,
                clientPublicKey: publicKey,
                initialClockOffsetMs: initialOffset
            )
            openResponse = opened.response
            updatedOffset = opened.updatedClockOffsetMs
        } catch let lanErr as LanError where lanErr.code == .clientNotPaired {
            emitClientRevoked(deviceID: deviceID)
            throw PairingError(.tunnelRevoked, lanErr.message)
        } catch {
            lanConnectionFailedHandler?(deviceID, error.localizedDescription)
            throw error
        }

        lanClockOffsetsMs[deviceID] = updatedOffset
        let expiresAt = Self.parseISO8601Date(openResponse.expiresAt)
        let wsURL = LanCrypto.formatWSMeshURL(
            host: match.endpoint.host,
            port: match.endpoint.port,
            wsPath: openResponse.wsPath ?? "/mesh"
        )
        let grant = TunnelGrant(
            routerURL: wsURL,
            credential: openResponse.credential,
            instanceID: deviceID,
            tunnelID: openResponse.tunnelID,
            e2eKey: pinnedPub
        )
        let e2eIdentity = E2EIdentity(privateKey: privateKey, instanceID: deviceID)
        do {
            let mesh = try Mesh(tunnel: grant, identity: e2eIdentity, options: currentMeshOptions())
            try await mesh.connect()
            let refreshedEndpoints = openResponse.endpoints ?? match.hello.endpoints
            var updatedRecord = record
            updatedRecord.lastGoodEndpoint = match.endpointKey
            updatedRecord.endpoints = LanCrypto.mergeEndpoints(
                existing: record.endpoints,
                discovered: refreshedEndpoints,
                winning: match.endpoint
            )
            lanDirectDevices[deviceID] = updatedRecord
            lanEndpointConnectedHandler?(deviceID, match.endpoint, refreshedEndpoints, match.hello, match.latencyMs)
            return PooledTunnel(
                mesh: mesh,
                info: DeviceTunnelInfo(
                    deviceID: deviceID,
                    encrypted: true,
                    tunnelID: openResponse.tunnelID,
                    isLan: true,
                    isRelayed: false,
                    activeEndpoint: match.endpointKey,
                    activeEndpointKind: match.endpoint.kind
                ),
                expiresAt: expiresAt,
                pinnedPub: pinnedPub
            )
        } catch {
            if Self.isClientRevokedError(
                error,
                devicePubHint: pinnedPub,
                pinnedPub: pinnedPub,
                modeHint: "encrypted"
            ) {
                emitClientRevoked(deviceID: deviceID)
                let msg = (error as? MeshCallError)?.message ?? "此客户端的配对已被设备移除，请重新配对。"
                throw PairingError(.tunnelRevoked, msg.isEmpty ? "此客户端的配对已被设备移除，请重新配对。" : msg)
            }
            lanConnectionFailedHandler?(deviceID, error.localizedDescription)
            throw PairingError(.e2eHandshakeFailed, "建立本地端到端加密连接失败：\(error.localizedDescription)")
        }
    }

    private func openLanRelayedTunnel(peer: LanRelayedDeviceMeta) async throws -> PooledTunnel {
        let hostID = peer.relayHostDeviceID
        // Strict 1-hop invariant: never chain through another relayed peer.
        guard lanRelayedPeers[hostID] == nil else {
            throw LanError(.relayHopLimit, "中转设备暂不支持继续中转其他设备。")
        }
        if !peer.viaCloud {
            guard lanDirectDevices[hostID] != nil else {
                throw LanError(.relayHostOffline, "中转主机「\(peer.relayHostName)」当前未连接，暂无法访问「\(peer.name)」。")
            }
        }
        // Eagerly verify jump host A (direct LAN or owned cloud host) is reachable so callers
        // receive a clear relay-host-offline or pairing error immediately.
        let hostPooled: PooledTunnel
        do {
            hostPooled = try await tunnel(for: hostID)
        } catch {
            if error is PairingError {
                throw error
            }
            throw LanError(.relayHostOffline, "中转主机「\(peer.relayHostName)」当前离线或无法连接，暂无法访问「\(peer.name)」。")
        }

        let relayedRPC = LanRelayedMeshCallRPC(
            hostDeviceID: hostID,
            hostDeviceName: peer.relayHostName,
            peerDeviceID: peer.peerDeviceID
        ) { [weak self] in
            guard let self else {
                throw MeshCallError(.unavailable, "隧道池已释放")
            }
            return try await self.tunnel(for: hostID).rpc
        }
        let tunnelID = peer.viaCloud
            ? "cloud-lan:\(hostID):\(peer.peerDeviceID)"
            : "relay:\(hostID):\(peer.peerDeviceID)"
        return PooledTunnel(
            rpc: relayedRPC,
            mesh: nil,
            info: DeviceTunnelInfo(
                deviceID: peer.peerDeviceID,
                encrypted: true,
                tunnelID: tunnelID,
                isLan: true,
                isRelayed: true,
                isCloudRelayed: peer.viaCloud,
                activeEndpoint: peer.activeEndpoint,
                activeEndpointKind: peer.activeEndpointKind,
                relayHostDeviceID: hostID
            ),
            expiresAt: hostPooled.expiresAt,
            pinnedPub: peer.e2ePublicKey
        )
    }

    /// True when an error from `aa.v3.Device/lan_list_peers` indicates an older `<= 3.0.0-beta.8`
    /// Connector or a policy-denied surface (collaborator / chained hop / forbidden scope) that
    /// should gracefully degrade to an empty relayed peer list instead of failing the device page.
    public static func isUnsupportedLanPeersError(_ error: Error) -> Bool {
        if let lan = error as? LanError {
            return lan.code == .relayHopLimit || lan.code == .lanScopeForbidden
        }
        guard let mc = error as? MeshCallError else { return false }
        if mc.code == .methodNotFound
            || mc.code.rawValue == "unimplemented"
            || mc.code.rawValue == "not_found" {
            return true
        }
        if let reason = mc.reason,
           reason == "collaborator_forbidden"
            || reason == "lan_scope_forbidden"
            || reason == "lan_relay_hop_limit" {
            return true
        }
        let msg = mc.message.lowercased()
        if msg.contains("unknown method")
            || msg.contains("unknown unary method")
            || msg.contains("unknown stream method")
            || msg.contains("unimplemented")
            || msg.contains("method not found")
            || msg.contains("not found") {
            return true
        }
        return false
    }

    /// Queries local direct peers attached to an owned cloud host or direct LAN host (`aa.v3.Device/lan_list_peers`).
    /// Gracefully degrades to `(supported: false, peers: [])` when talking to older `<= 3.0.0-beta.8` Connectors.
    public nonisolated func listDeviceLanPeers(
        hostDeviceID: String,
        includeDisabled: Bool = false
    ) async throws -> LanPeersListResult {
        do {
            let response = try await withDeviceClient(for: hostDeviceID) { client in
                try await client.lanListPeers(includeDisabled: includeDisabled ? true : nil)
            }
            return LanPeersListResult(supported: true, peers: response.peers)
        } catch {
            if Self.isUnsupportedLanPeersError(error) {
                return LanPeersListResult(supported: false, peers: [])
            }
            throw error
        }
    }

    // MARK: - Typed Business Service Accessors

    /// Returns a standard `MeshCallRPC` bound to `deviceID` backed by this tunnel pool
    /// (with transparent stale-tunnel refresh, single-flight caller cancellation isolation,
    /// anti-downgrade protection, and remote revocation eviction).
    public nonisolated func deviceRPC(for deviceID: String) -> any MeshCallRPC {
        TunnelDeviceRPC(pool: self, deviceID: deviceID)
    }

    public func aapAgents(for deviceID: String) async throws -> AAPAgentsClient {
        let rpc = try await tunnel(for: deviceID).rpc
        return AAPAgentsClient(rpc.withCallOptions(CallOptions(instance: deviceID)))
    }

    public func aapSessions(for deviceID: String) async throws -> AAPSessionsClient {
        let rpc = try await tunnel(for: deviceID).rpc
        return AAPSessionsClient(rpc.withCallOptions(CallOptions(instance: deviceID)))
    }

    public func deviceClient(for deviceID: String) async throws -> DeviceClient {
        DeviceClient(try await tunnel(for: deviceID).rpc, instance: deviceID)
    }

    public func agentsClient(for deviceID: String) async throws -> AgentsClient {
        AgentsClient(try await tunnel(for: deviceID).rpc, instance: deviceID)
    }

    public func terminalsClient(for deviceID: String) async throws -> TerminalsClient {
        TerminalsClient(try await tunnel(for: deviceID).rpc, instance: deviceID)
    }

    public func logsClient(for deviceID: String) async throws -> LogsClient {
        LogsClient(try await tunnel(for: deviceID).rpc, instance: deviceID)
    }

    public func previewsClient(for deviceID: String) async throws -> PreviewsClient {
        PreviewsClient(try await tunnel(for: deviceID).rpc, instance: deviceID)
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
            let isRefreshable = Self.isRefreshableTunnelError(classifiedFirst, pooled: first, now: clock.nowDate())
            let shouldRetry = preDispatchOnly
                ? Self.isPreDispatchTunnelError(classifiedFirst)
                : isRefreshable
            guard shouldRetry else {
                // Even when a non-idempotent RPC must NOT be re-dispatched after `.unavailable`,
                // still evict the dead tunnel instance so subsequent operations open a healthy one.
                if isRefreshable {
                    await invalidate(deviceID: deviceID, ifMatching: first.id)
                }
                throw classifiedFirst
            }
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
            let client = AAPAgentsClient(pooled.rpc.withCallOptions(CallOptions(instance: deviceID)))
            return try await operation(client)
        }
    }

    public nonisolated func withAAPSessions<T: Sendable>(
        for deviceID: String,
        preDispatchOnly: Bool = false,
        operation: @Sendable (AAPSessionsClient) async throws -> T
    ) async throws -> T {
        try await withTunnel(for: deviceID, preDispatchOnly: preDispatchOnly) { pooled in
            let client = AAPSessionsClient(pooled.rpc.withCallOptions(CallOptions(instance: deviceID)))
            return try await operation(client)
        }
    }

    /// Sends an AAP user message with a SINGLE stable `clientMsgID` frozen BEFORE entering the
    /// tunnel retry closure so retries after `.unavailable` always hit Connector's `client_msg_id`
    /// deduplication instead of delivering duplicate messages.
    public nonisolated func sendSessionMessage(
        deviceID: String,
        sessionID: String,
        slotID: String? = nil,
        clientMsgID: String = UUID().uuidString,
        parts: [AAPContentPart],
        command: AAPCommandInvocation? = nil,
        delivery: String = "auto",
        options: CallOptions = CallOptions()
    ) async throws -> AAPSendResult {
        let stableClientMsgID = clientMsgID
        return try await withAAPSessions(for: deviceID, preDispatchOnly: false) { sessions in
            try await sessions.send(
                sessionID: sessionID,
                slotID: slotID,
                clientMsgID: stableClientMsgID,
                parts: parts,
                command: command,
                delivery: delivery,
                options: options
            )
        }
    }

    /// Creates an AAP session with a SINGLE stable `clientRequestID` (and `initialClientMsgID` when
    /// sending initial parts) frozen BEFORE entering the retry closure, restricted to pre-dispatch
    /// retries only so non-idempotent/partial failures never create duplicate sessions.
    public nonisolated func createSession(
        deviceID: String,
        clientRequestID: String = UUID().uuidString,
        agent: String? = nil,
        cwd: String? = nil,
        title: String? = nil,
        selections: [String: JSONValue]? = nil,
        initialSendParts: [AAPContentPart]? = nil,
        initialClientMsgID: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> AAPCreateSessionResponse {
        let stableRequestID = clientRequestID
        let stableInitialMsgID = initialSendParts != nil ? (initialClientMsgID ?? UUID().uuidString) : nil
        return try await withAAPSessions(for: deviceID, preDispatchOnly: true) { sessions in
            try await sessions.create(
                clientRequestID: stableRequestID,
                agent: agent,
                cwd: cwd,
                title: title,
                selections: selections,
                initialSendParts: initialSendParts,
                initialClientMsgID: stableInitialMsgID,
                options: options
            )
        }
    }

    /// Forks a session (non-idempotent: pre-dispatch retry only, never re-dispatched after `.unavailable`).
    public nonisolated func forkSession(
        deviceID: String,
        sessionID: String,
        uptoTurnID: String? = nil,
        title: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> AAPSession {
        try await withAAPSessions(for: deviceID, preDispatchOnly: true) { sessions in
            try await sessions.fork(
                sessionID: sessionID,
                uptoTurnID: uptoTurnID,
                title: title,
                options: options
            )
        }
    }

    /// Executes a session action such as `continue_with_provider` or `reload` (non-idempotent: pre-dispatch retry only).
    public nonisolated func runSessionAction(
        deviceID: String,
        sessionID: String,
        actionID: String,
        input: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> JSONValue {
        try await withAAPSessions(for: deviceID, preDispatchOnly: true) { sessions in
            try await sessions.runAction(
                sessionID: sessionID,
                actionID: actionID,
                input: input,
                options: options
            )
        }
    }

    /// Executes a session slash action command such as `/compact` (non-idempotent: pre-dispatch retry only).
    public nonisolated func runSessionCommand(
        deviceID: String,
        sessionID: String,
        commandID: String,
        args: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> String? {
        try await withAAPSessions(for: deviceID, preDispatchOnly: true) { sessions in
            try await sessions.runCommand(
                sessionID: sessionID,
                commandID: commandID,
                args: args,
                options: options
            )
        }
    }

    /// Promotes a queued message (non-idempotent: pre-dispatch retry only).
    public nonisolated func promoteQueuedMessage(
        deviceID: String,
        sessionID: String,
        queueID: String,
        mode: String,
        options: CallOptions = CallOptions()
    ) async throws -> AAPSendResult {
        try await withAAPSessions(for: deviceID, preDispatchOnly: true) { sessions in
            try await sessions.promoteQueued(
                sessionID: sessionID,
                queueID: queueID,
                mode: mode,
                options: options
            )
        }
    }

    /// Resolves a pending session interaction (non-idempotent: pre-dispatch retry only).
    public nonisolated func interactSession(
        deviceID: String,
        sessionID: String,
        interactionID: String,
        actionID: String,
        input: JSONValue? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> Bool {
        try await withAAPSessions(for: deviceID, preDispatchOnly: true) { sessions in
            try await sessions.interact(
                sessionID: sessionID,
                interactionID: interactionID,
                actionID: actionID,
                input: input,
                options: options
            )
        }
    }

    /// Interrupts the active turn of a session (strictly pre-dispatch retry only: session-ID-only
    /// `interrupt` must never be re-dispatched after `.unavailable` because a subsequent or queued
    /// turn may have already started if the first interrupt succeeded before disconnect).
    public nonisolated func interruptSession(
        deviceID: String,
        sessionID: String,
        slotID: String? = nil,
        options: CallOptions = CallOptions()
    ) async throws {
        try await withAAPSessions(for: deviceID, preDispatchOnly: true) { sessions in
            try await sessions.interrupt(
                sessionID: sessionID,
                slotID: slotID,
                options: options
            )
        }
    }

    public nonisolated func withDeviceClient<T: Sendable>(
        for deviceID: String,
        preDispatchOnly: Bool = false,
        operation: @Sendable (DeviceClient) async throws -> T
    ) async throws -> T {
        try await withTunnel(for: deviceID, preDispatchOnly: preDispatchOnly) { pooled in
            let client = DeviceClient(pooled.rpc, instance: deviceID)
            return try await operation(client)
        }
    }

    public nonisolated func withAgentsClient<T: Sendable>(
        for deviceID: String,
        preDispatchOnly: Bool = false,
        operation: @Sendable (AgentsClient) async throws -> T
    ) async throws -> T {
        try await withTunnel(for: deviceID, preDispatchOnly: preDispatchOnly) { pooled in
            let client = AgentsClient(pooled.rpc, instance: deviceID)
            return try await operation(client)
        }
    }

    // MARK: - Unified Direct + 1-Hop Relayed Event Streams

    public func openServerStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        deviceID: String,
        service: String,
        method: String,
        request: Request,
        of itemType: Item.Type,
        options: CallOptions = CallOptions()
    ) async throws -> (tunnel: PooledTunnel, stream: DeviceEventStream<Item>) {
        var callOptions = options
        if callOptions.instance == nil { callOptions.instance = deviceID }
        let finalOptions = callOptions
        return try await withTunnel(for: deviceID) { pooled in
            if let relayed = pooled.rpc as? LanRelayedMeshCallRPC {
                let s = try await relayed.openRelayedServerStream(service, method, request, of: itemType, options: finalOptions)
                return (pooled, s)
            }
            let s = try await pooled.rpc.serverStream(service, method, request, of: itemType, options: finalOptions)
            return (pooled, DeviceEventStream(direct: s))
        }
    }

    public func openDeviceWatchStream(
        for deviceID: String
    ) async throws -> (tunnel: PooledTunnel, stream: DeviceEventStream<DeviceWatchEvent>) {
        try await openServerStream(
            deviceID: deviceID,
            service: DeviceClient.serviceName,
            method: "watch",
            request: DeviceServiceWatchRequest(),
            of: DeviceWatchEvent.self
        )
    }

    public func openSessionsWatchStream(
        for deviceID: String,
        summaryOnly: Bool = true
    ) async throws -> (tunnel: PooledTunnel, stream: DeviceEventStream<AAPSessionsWatchEvent>) {
        struct Request: Encodable, Sendable {
            let summary_only: Bool
        }
        return try await openServerStream(
            deviceID: deviceID,
            service: AAPServiceName.sessions,
            method: "watch_sessions",
            request: Request(summary_only: summaryOnly),
            of: AAPSessionsWatchEvent.self,
            options: CallOptions(idempotent: true)
        )
    }

    public func openAgentsWatchStream(
        for deviceID: String
    ) async throws -> (tunnel: PooledTunnel, stream: DeviceEventStream<AgentsEvent>) {
        try await openServerStream(
            deviceID: deviceID,
            service: AgentsClient.serviceName,
            method: "watch",
            request: AgentsServiceWatchRequest(),
            of: AgentsEvent.self
        )
    }

    public func openConversationWatchStream(
        for deviceID: String,
        sessionID: String,
        maxTurns: Int? = nil,
        includeCommands: Bool? = nil,
        slotKinds: [String]? = nil,
        options: CallOptions = CallOptions()
    ) async throws -> (tunnel: PooledTunnel, stream: DeviceEventStream<JSONValue>) {
        struct Request: Encodable, Sendable {
            let session_id: String
            let max_turns: Int?
            let include_commands: Bool?
            let slot_kinds: [String]?
        }
        return try await openServerStream(
            deviceID: deviceID,
            service: AAPServiceName.sessions,
            method: "watch",
            request: Request(
                session_id: sessionID,
                max_turns: maxTurns,
                include_commands: includeCommands,
                slot_kinds: slotKinds
            ),
            of: JSONValue.self,
            options: CallOptions(idempotent: true).merged(with: options)
        )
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
        if lanRelayedPeers[deviceID] != nil {
            try LanRelayPolicy.validateTarget(service: service, method: method)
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
        let preDispatchOnly = !DeviceBusinessServices.isPostDispatchRetrySafe(
            service: service,
            method: method,
            payload: payload,
            options: finalOptions
        )
        return try await withTunnel(for: deviceID, preDispatchOnly: preDispatchOnly) { pooled in
            try await pooled.rpc.unary(service, method, payload, as: JSONValue.self, options: finalOptions)
        }
    }

    public func openWhitelistedServerStream(
        deviceID: String,
        service: String,
        method: String,
        payload: JSONValue,
        options: CallOptions = CallOptions()
    ) async throws -> DeviceEventStream<JSONValue> {
        guard DeviceBusinessServices.isAllowed(service) else {
            throw MeshCallError(.permissionDenied, "Service \(service) is not permitted over the mobile bridge")
        }
        if lanRelayedPeers[deviceID] != nil {
            try LanRelayPolicy.validateTarget(service: service, method: method)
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
        let (_, stream) = try await openServerStream(
            deviceID: deviceID,
            service: service,
            method: method,
            request: payload,
            of: JSONValue.self,
            options: callOptions
        )
        return stream
    }

    // MARK: - Lifecycle

    /// Probes every pooled tunnel, pruning ONLY the exact tunnel instance that failed or is expiring soon so a
    /// replacement tunnel opened concurrently during the probe is never closed out from under active callers.
    @discardableResult
    public func checkAllConnections(timeout: Duration = .seconds(3)) async -> Set<String> {
        let entries = Array(pool)
        let checkNow = clock.nowDate()
        var pruned: [(deviceID: String, tunnelID: UUID)] = []
        await withTaskGroup(of: (String, UUID, Bool).self) { group in
            for (deviceID, entry) in entries {
                guard let mesh = entry.mesh else { continue }
                group.addTask {
                    if entry.isExpiringSoon(now: checkNow) {
                        return (deviceID, entry.id, false)
                    }
                    let alive = await mesh.checkConnection(timeout: timeout)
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
            await existing.mesh?.close()
            invalidateRelayedDependents(ofHost: deviceID)
            return true
        }
        generation[deviceID, default: 0] &+= 1
        opening.removeValue(forKey: deviceID)
        if let existing = pool.removeValue(forKey: deviceID) {
            await existing.mesh?.close()
            invalidateRelayedDependents(ofHost: deviceID)
            return true
        }
        invalidateRelayedDependents(ofHost: deviceID)
        return false
    }

    private func invalidateRelayedDependents(ofHost hostDeviceID: String) {
        let dependentIDs = pool.values
            .filter { $0.info.relayHostDeviceID == hostDeviceID }
            .map(\.info.deviceID)
        for peerID in dependentIDs {
            generation[peerID, default: 0] &+= 1
            pool.removeValue(forKey: peerID)
        }
    }

    public func closeAll() async {
        for deviceID in Set(pool.keys).union(opening.keys) {
            generation[deviceID, default: 0] &+= 1
        }
        opening.removeAll()
        let all = Array(pool.values)
        pool.removeAll()
        for entry in all {
            await entry.mesh?.close()
        }
    }
}
