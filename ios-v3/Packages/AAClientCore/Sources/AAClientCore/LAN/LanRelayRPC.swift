// Strict 1-Hop Jump Relay RPC adapter (`LanRelayedMeshCallRPC`) and unified `DeviceEventStream`.
//
// Spec §6 invariants enforced locally AND on both Connectors:
//   - A relayed device B (reached via jump host A) may ONLY invoke business methods in:
//     `aap.v1.Agents`, `aap.v1.Sessions`, `aa.v3.Agents`, `aa.v3.Terminals`, `aa.v3.Logs`,
//     and the non-cloud / non-relay subset of `aa.v3.Device`.
//   - Chained relay methods (`lan_list_peers`, `lan_relay_unary`, `lan_relay_stream`,
//     `lan_relay_terminal_attach`) are HARD-BLOCKED (`lan_relay_hop_limit`).
//   - Cloud/Admin methods (`aa.v3.LocalAdmin`, `aa.v3.DeviceAdmin`, `aa.v3.Previews`,
//     `fetch_drive_file`, `push_drive_file`, `list_paired_clients`, `revoke_paired_client`,
//     remote host update methods) are HARD-BLOCKED (`lan_scope_forbidden`).

import Foundation
import MeshCall

// MARK: - Unified Direct / Relayed Server Stream

/// Credit-preserving async stream wrapping either a direct `ServerStream<Item>` or a 1-hop
/// relayed `ServerStream<LanRelayPayload>` whose `.payload` dictionaries decode into `Item`.
public struct DeviceEventStream<Item: Decodable & Sendable>: AsyncSequence, Sendable {
    public typealias Element = Item

    fileprivate enum Backing: @unchecked Sendable {
        case direct(ServerStream<Item>)
        case relayed(ServerStream<LanRelayPayload>)
    }

    private let backing: Backing

    public init(direct stream: ServerStream<Item>) {
        self.backing = .direct(stream)
    }

    public init(relayed stream: ServerStream<LanRelayPayload>) {
        self.backing = .relayed(stream)
    }

    public func cancel() async {
        switch backing {
        case .direct(let stream):
            await stream.cancel()
        case .relayed(let stream):
            await stream.cancel()
        }
    }

    public struct AsyncIterator: AsyncIteratorProtocol {
        private enum IteratorBacking {
            case direct(ServerStream<Item>.AsyncIterator)
            case relayed(ServerStream<LanRelayPayload>.AsyncIterator)
        }

        private var iterator: IteratorBacking

        fileprivate init(_ backing: Backing) {
            switch backing {
            case .direct(let s):
                self.iterator = .direct(s.makeAsyncIterator())
            case .relayed(let s):
                self.iterator = .relayed(s.makeAsyncIterator())
            }
        }

        public mutating func next() async throws -> Item? {
            switch iterator {
            case .direct(let it):
                return try await it.next()
            case .relayed(let it):
                guard let envelope = try await it.next() else { return nil }
                return try LanRelayCodec.decodePayload(envelope.payload, as: Item.self)
            }
        }
    }

    public func makeAsyncIterator() -> AsyncIterator {
        AsyncIterator(backing)
    }
}

// MARK: - Strict 1-Hop Relay Policy & Codec

public enum LanRelayPolicy {
    public static let chainedRelayMethods: Set<String> = [
        "lan_list_peers",
        "lan_set_peer_relay",
        "lan_relay_unary",
        "lan_relay_stream",
        "lan_relay_terminal_attach",
    ]

    public static let forbiddenDeviceMethods: Set<String> = [
        "fetch_drive_file",
        "push_drive_file",
        "list_paired_clients",
        "revoke_paired_client",
        "get_update_state",
        "check_update",
        "start_update",
        "cancel_update",
        "install_update",
    ]

    public static let allowedRelayedServices: Set<String> = [
        "aap.v1.Agents",
        "aap.v1.Sessions",
        "aa.v3.Agents",
        "aa.v3.Device",
        "aa.v3.Terminals",
        "aa.v3.Logs",
    ]

    /// Validates that `(service, method)` is permitted over a 1-hop jump relay.
    public static func validateTarget(service: String, method: String) throws {
        if service == "aa.v3.Device" && chainedRelayMethods.contains(method) {
            throw MeshCallError(
                .permissionDenied,
                "跳板设备不支持多级跳转（仅允许单跳连接）。",
                details: [
                    "source": .string("client"),
                    "reason": .string(LanErrorCode.relayHopLimit.rawValue),
                ]
            )
        }
        guard allowedRelayedServices.contains(service) else {
            throw MeshCallError(
                .permissionDenied,
                "内网跳板不支持调用服务 \(service)。",
                details: [
                    "source": .string("client"),
                    "reason": .string(LanErrorCode.lanScopeForbidden.rawValue),
                ]
            )
        }
        if service == "aa.v3.Device" && forbiddenDeviceMethods.contains(method) {
            throw MeshCallError(
                .permissionDenied,
                "内网模式不支持此云端或管理操作（\(method)）。",
                details: [
                    "source": .string("client"),
                    "reason": .string(LanErrorCode.lanScopeForbidden.rawValue),
                ]
            )
        }
    }
}

public enum LanRelayCodec {
    public static func encodeRequestObject<Request: Encodable>(_ request: Request) throws -> [String: JSONValue] {
        let value = try JSONValue(encoding: request)
        if case .object(let dict) = value {
            return dict
        }
        return [:]
    }

    public static func decodePayload<T: Decodable>(_ dict: [String: JSONValue], as type: T.Type) throws -> T {
        let obj = JSONValue.object(dict)
        if type == JSONValue.self, let cast = obj as? T {
            return cast
        }
        return try obj.decode(as: type)
    }
}

// MARK: - 1-Hop Relayed `MeshCallRPC` Adapter

/// Implements `MeshCallRPC` for a 1-hop relayed peer B by transparently forwarding all allowed
/// unary, server-stream, and terminal duplex calls through jump host A's `aa.v3.Device/lan_relay_*` RPCs.
public final class LanRelayedMeshCallRPC: MeshCallRPC, @unchecked Sendable {
    public let hostDeviceID: String
    public let hostDeviceName: String
    public let peerDeviceID: String
    private let hostRPCProvider: @Sendable () async throws -> any MeshCallRPC
    private let defaultOptions: CallOptions

    public init(
        hostDeviceID: String,
        hostDeviceName: String,
        peerDeviceID: String,
        defaultOptions: CallOptions = CallOptions(),
        hostRPCProvider: @escaping @Sendable () async throws -> any MeshCallRPC
    ) {
        self.hostDeviceID = hostDeviceID
        self.hostDeviceName = hostDeviceName
        self.peerDeviceID = peerDeviceID
        self.defaultOptions = defaultOptions
        self.hostRPCProvider = hostRPCProvider
    }

    public func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        LanRelayedMeshCallRPC(
            hostDeviceID: hostDeviceID,
            hostDeviceName: hostDeviceName,
            peerDeviceID: peerDeviceID,
            defaultOptions: defaultOptions.merged(with: options),
            hostRPCProvider: hostRPCProvider
        )
    }

    public func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        try LanRelayPolicy.validateTarget(service: service, method: method)
        let merged = defaultOptions.merged(with: options)
        let payload = try LanRelayCodec.encodeRequestObject(request)
        let timeoutMs = merged.timeout.map { duration -> Int in
            let secs = duration.components.seconds
            let ms = secs * 1000 + duration.components.attoseconds / 1_000_000_000_000_000
            return max(1_000, Int(ms))
        }
        let hostRPC = try await hostRPCProvider()
        var hostCallOptions = CallOptions(
            timeout: merged.timeout.map { $0 + .seconds(5) },
            metadata: merged.metadata
        )
        hostCallOptions.instance = hostDeviceID
        let deviceClient = DeviceClient(hostRPC, instance: hostDeviceID)
        let response = try await deviceClient.lanRelayUnary(
            peerDeviceID: peerDeviceID,
            service: service,
            method: method,
            payload: payload,
            timeoutMs: timeoutMs,
            options: hostCallOptions
        )
        return try LanRelayCodec.decodePayload(response.payload, as: responseType)
    }

    /// Opens a relayed server stream returning `DeviceEventStream<Item>`.
    public func openRelayedServerStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions = CallOptions()
    ) async throws -> DeviceEventStream<Item> {
        try LanRelayPolicy.validateTarget(service: service, method: method)
        let merged = defaultOptions.merged(with: options)
        let payload = try LanRelayCodec.encodeRequestObject(request)
        let hostRPC = try await hostRPCProvider()
        var hostCallOptions = CallOptions(
            timeout: merged.timeout,
            metadata: merged.metadata
        )
        hostCallOptions.instance = hostDeviceID
        let deviceClient = DeviceClient(hostRPC, instance: hostDeviceID)
        let rawStream = try await deviceClient.lanRelayStream(
            peerDeviceID: peerDeviceID,
            service: service,
            method: method,
            payload: payload,
            options: hostCallOptions
        )
        return DeviceEventStream<Item>(relayed: rawStream)
    }

    public func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        // `MeshCall.ServerStream` has an internal initializer, so callers opening server streams
        // on potentially relayed devices use `DeviceTunnelPool.open*Stream` / `openRelayedServerStream`
        // which returns `DeviceEventStream<Item>`.
        throw MeshCallError(
            .methodNotFound,
            "请通过 DeviceTunnelPool 的流式接口订阅跳板设备事件流。",
            details: [
                "source": .string("client"),
                "reason": .string("use_device_event_stream"),
            ]
        )
    }

    public func clientStream<Request: Encodable & Sendable, Items: AsyncSequence & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        items: Items,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        throw MeshCallError(.methodNotFound, "内网跳板暂不支持客户端流式调用。")
    }

    public func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        try LanRelayPolicy.validateTarget(service: service, method: method)
        guard service == "aa.v3.Terminals", method == "attach" else {
            throw MeshCallError(.methodNotFound, "内网跳板双向流仅支持终端会话（aa.v3.Terminals/attach）。")
        }
        let payload = try LanRelayCodec.encodeRequestObject(request)
        guard let terminalID = payload["terminal_id"]?.stringValue, !terminalID.isEmpty else {
            throw MeshCallError(.invalidArgument, "缺少 terminal_id")
        }
        let hostRPC = try await hostRPCProvider()
        var hostOptions = options
        hostOptions.instance = hostDeviceID
        let attachReq = DeviceServiceLanRelayTerminalAttachRequest(
            peerDeviceID: peerDeviceID,
            terminalID: terminalID,
            mode: payload["mode"]?.stringValue,
            cols: payload["cols"]?.intValue.map(Int.init),
            rows: payload["rows"]?.intValue.map(Int.init),
            resumeSeq: payload["resume_seq"]?.intValue.map(Int.init),
            label: payload["label"]?.stringValue
        )
        return try await hostRPC.duplex(
            DeviceClient.serviceName,
            "lan_relay_terminal_attach",
            attachReq,
            input: Input.self,
            output: Output.self,
            options: hostOptions
        )
    }
}
