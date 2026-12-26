import Foundation
import MeshCall
import Network
import Testing
@testable import AAClientCore

private struct RecordedPluginCall: Sendable, Equatable {
    let tag: String
    let service: String
    let method: String
    let instance: String?
}

private final class PluginTestSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var done = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
            guard !done else { return [] }
            done = true
            let copy = waiters
            waiters.removeAll()
            return copy
        }
        for w in pending { w.resume() }
    }

    func wait() async {
        await withCheckedContinuation { cont in
            let immediate: Bool = lock.withLock {
                if done { return true }
                waiters.append(cont)
                return false
            }
            if immediate { cont.resume() }
        }
    }
}

private final class TaggedMockRPC: MeshCallRPC, @unchecked Sendable {
    let tag: String
    private let lock = NSLock()
    private var _recorded: [RecordedPluginCall] = []
    private let defaultOptions: CallOptions
    private let onUnary: @Sendable (String, String, CallOptions) async throws -> JSONValue

    init(
        tag: String,
        defaultOptions: CallOptions = CallOptions(),
        onUnary: (@Sendable (String, String, CallOptions) async throws -> JSONValue)? = nil
    ) {
        self.tag = tag
        self.defaultOptions = defaultOptions
        self.onUnary = onUnary ?? { service, method, _ in
            Self.defaultEmptyResponse(service: service, method: method)
        }
    }

    var recorded: [RecordedPluginCall] {
        lock.withLock { _recorded }
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        TaggedMockRPCView(parent: self, merged: defaultOptions.merged(with: options))
    }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        let merged = defaultOptions.merged(with: options)
        lock.withLock {
            _recorded.append(RecordedPluginCall(
                tag: tag,
                service: service,
                method: method,
                instance: merged.instance
            ))
        }
        let json = try await onUnary(service, method, merged)
        return try json.decode(as: responseType)
    }

    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        throw MeshCallError(.methodNotFound, "unused")
    }

    func clientStream<
        Request: Encodable & Sendable,
        Items: AsyncSequence & Sendable,
        Response: Decodable & Sendable
    >(
        _ service: String,
        _ method: String,
        _ request: Request,
        items: Items,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        throw MeshCallError(.methodNotFound, "unused")
    }

    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        throw MeshCallError(.methodNotFound, "unused")
    }

    static func defaultEmptyResponse(service: String, method: String) -> JSONValue {
        switch service {
        case "aa.v3.Control":
            return .object(["devices": .array([])])
        case "aa.v3.Device":
            return .object(["projects": .array([])])
        case "aa.v3.Agents":
            return .object(["agents": .array([])])
        case "aa.v3.Terminals":
            return .object(["terminals": .array([])])
        case "aa.v3.Logs":
            return .object(["entries": .array([]), "has_more": .bool(false)])
        case "aa.v3.Previews":
            return .object(["previews": .array([])])
        default:
            return .object([:])
        }
    }
}

private final class TaggedMockRPCView: MeshCallRPC, @unchecked Sendable {
    let parent: TaggedMockRPC
    let merged: CallOptions

    init(parent: TaggedMockRPC, merged: CallOptions) {
        self.parent = parent
        self.merged = merged
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        TaggedMockRPCView(parent: parent, merged: merged.merged(with: options))
    }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        try await parent.unary(service, method, request, as: responseType, options: merged.merged(with: options))
    }

    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        try await parent.serverStream(service, method, request, of: itemType, options: merged.merged(with: options))
    }

    func clientStream<
        Request: Encodable & Sendable,
        Items: AsyncSequence & Sendable,
        Response: Decodable & Sendable
    >(
        _ service: String,
        _ method: String,
        _ request: Request,
        items: Items,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        try await parent.clientStream(service, method, request, items: items, as: responseType, options: merged.merged(with: options))
    }

    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        try await parent.duplex(service, method, request, input: input, output: output, options: options)
    }
}

/// Loopback WebSocket server supporting both a long-lived background stream and a hanging page unary call.
private final class TwoLevelLoopbackServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "test.cordis.plugins.loopback")
    private let lock = NSLock()
    private var connections: [NWConnection] = []
    private var streamConn: (NWConnection, String, Int64)?
    private(set) var wsURL: String = ""

    let bgStreamOpened = PluginTestSignal()
    let bgStreamCancelled = PluginTestSignal()
    let pageUnaryOpened = PluginTestSignal()
    let pageUnaryCancelled = PluginTestSignal()
    private var pageCallID: String?

    init() async throws {
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        listener = try NWListener(using: params, on: .any)

        let ready = LockedPortSignal()
        listener.stateUpdateHandler = { [weak listener] state in
            if case .ready = state, let port = listener?.port?.rawValue {
                ready.resolve(port)
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.accept(conn)
        }
        listener.start(queue: queue)
        let port = await ready.wait()
        self.wsURL = "ws://127.0.0.1:\(port)/mesh"
    }

    func pushBgStreamItem(seq: Int64) {
        let target = lock.withLock { streamConn }
        guard let (conn, callID, _) = target else { return }
        sendJSON(conn, [
            "kind": .string("stream.item"),
            "call_id": .string(callID),
            "direction": .string("server"),
            "sequence": .int(seq),
            "payload": .object(["seq": .int(seq)]),
        ])
    }

    func close() {
        listener.cancel()
        let copy = lock.withLock {
            let c = connections
            connections.removeAll()
            streamConn = nil
            return c
        }
        for c in copy { c.cancel() }
    }

    private func accept(_ conn: NWConnection) {
        lock.withLock { connections.append(conn) }
        conn.start(queue: queue)
        receiveLoop(conn)
    }

    private func receiveLoop(_ conn: NWConnection) {
        conn.receiveMessage { [weak self] data, _, _, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                self.handleData(conn, data)
            }
            if error == nil {
                self.receiveLoop(conn)
            }
        }
    }

    private func handleData(_ conn: NWConnection, _ data: Data) {
        guard let value = try? JSONValue(json: data),
              case .object(let obj) = value,
              let kind = obj["kind"]?.stringValue else { return }
        switch kind {
        case "hello":
            sendJSON(conn, [
                "kind": .string("hello.ack"),
                "protocol": .string("meshcall/1"),
                "connection_id": .string("two-level-conn"),
            ])
        case "call.open":
            guard let callID = obj["call_id"]?.stringValue else { return }
            let service = obj["service"]?.stringValue ?? ""
            let method = obj["method"]?.stringValue ?? ""
            if service != "aa.v3.Device" {
                sendJSON(conn, [
                    "kind": .string("call.error"),
                    "call_id": .string(callID),
                    "error": .object(["code": .string("method_not_found"), "message": .string("ignored service \(service)")]),
                ])
                return
            }
            if method == "watch" {
                lock.withLock { streamConn = (conn, callID, 0) }
                sendJSON(conn, [
                    "kind": .string("stream.item"),
                    "call_id": .string(callID),
                    "direction": .string("server"),
                    "sequence": .int(0),
                    "payload": .object(["seq": .int(0)]),
                ])
                bgStreamOpened.signal()
            } else {
                lock.withLock { pageCallID = callID }
                pageUnaryOpened.signal()
            }
        case "call.cancel":
            guard let callID = obj["call_id"]?.stringValue else { return }
            let (isBg, isPage): (Bool, Bool) = lock.withLock {
                (streamConn?.1 == callID, pageCallID == callID)
            }
            if isPage { pageUnaryCancelled.signal() }
            if isBg { bgStreamCancelled.signal() }
        default:
            break
        }
    }

    private func sendJSON(_ conn: NWConnection, _ fields: [String: JSONValue]) {
        guard let data = try? JSONValue.object(fields).jsonData() else { return }
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let ctx = NWConnection.ContentContext(identifier: "meshcall", metadata: [meta])
        conn.send(content: data, contentContext: ctx, isComplete: true, completion: .contentProcessed { _ in })
    }
}

private final class LockedPortSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var port: UInt16?
    private var waiters: [CheckedContinuation<UInt16, Never>] = []

    func resolve(_ p: UInt16) {
        let pending = lock.withLock { () -> [CheckedContinuation<UInt16, Never>] in
            guard port == nil else { return [] }
            port = p
            let copy = waiters
            waiters.removeAll()
            return copy
        }
        for w in pending { w.resume(returning: p) }
    }

    func wait() async -> UInt16 {
        await withCheckedContinuation { cont in
            let existing = lock.withLock { () -> UInt16? in
                if let port { return port }
                waiters.append(cont)
                return nil
            }
            if let existing { cont.resume(returning: existing) }
        }
    }
}

private struct PluginSeqItem: Codable, Sendable, Hashable {
    let seq: Int
}

private struct PluginEmptyReq: Codable, Sendable {}

// MARK: - Test Suite

@Suite("CordisRpcPlugins Codegen & Two-Level Scoping")
struct CordisRpcPluginsTests {

    @Test("1. mountDeviceRpcPlugins mounts all 6 keys and pins instance == deviceID on all 5 targeted clients")
    func mountDeviceRpcPluginsPinsInstance() async throws {
        let deviceScope = Scope.root("device:dev-alpha")
        let fake = TaggedMockRPC(tag: "alpha")

        try mountDeviceRpcPlugins(deviceScope, rpc: fake, deviceID: "dev-alpha")

        _ = try deviceScope.require(RpcKeys.mesh)
        _ = try await deviceScope.require(RpcKeys.device).listProjects()
        _ = try await deviceScope.require(RpcKeys.agents).list()
        _ = try await deviceScope.require(RpcKeys.terminals).list()
        _ = try await deviceScope.require(RpcKeys.logs).list()
        _ = try await deviceScope.require(RpcKeys.previews).list()

        #expect(fake.recorded == [
            RecordedPluginCall(tag: "alpha", service: "aa.v3.Device", method: "list_projects", instance: "dev-alpha"),
            RecordedPluginCall(tag: "alpha", service: "aa.v3.Agents", method: "list", instance: "dev-alpha"),
            RecordedPluginCall(tag: "alpha", service: "aa.v3.Terminals", method: "list", instance: "dev-alpha"),
            RecordedPluginCall(tag: "alpha", service: "aa.v3.Logs", method: "list", instance: "dev-alpha"),
            RecordedPluginCall(tag: "alpha", service: "aa.v3.Previews", method: "list", instance: "dev-alpha"),
        ])

        await deviceScope.dispose()
    }

    @Test("2. Sibling deviceScopes under accountScope stay isolated without cross-talk")
    func siblingDeviceScopesStayIsolated() async throws {
        let accountScope = Scope.root("account")
        let dev1Scope = try accountScope.fork("device:dev-1")
        let dev2Scope = try accountScope.fork("device:dev-2")

        let rpc1 = TaggedMockRPC(tag: "rpc-1")
        let rpc2 = TaggedMockRPC(tag: "rpc-2")
        try mountDeviceRpcPlugins(dev1Scope, rpc: rpc1, deviceID: "dev-1")
        try mountDeviceRpcPlugins(dev2Scope, rpc: rpc2, deviceID: "dev-2")

        _ = try await dev1Scope.require(RpcKeys.agents).list()
        _ = try await dev2Scope.require(RpcKeys.agents).list()

        #expect(rpc1.recorded == [RecordedPluginCall(tag: "rpc-1", service: "aa.v3.Agents", method: "list", instance: "dev-1")])
        #expect(rpc2.recorded == [RecordedPluginCall(tag: "rpc-2", service: "aa.v3.Agents", method: "list", instance: "dev-2")])

        // Disposing dev-1 cancels dev-1 client while leaving dev-2 fully operational.
        let dev1Agents = try dev1Scope.require(RpcKeys.agents)
        await dev1Scope.dispose()

        await #expect(throws: CancellationError.self) {
            _ = try await dev1Agents.list()
        }
        let dev2Res = try await dev2Scope.require(RpcKeys.agents).list()
        #expect(dev2Res.agents.isEmpty)
        #expect(rpc2.recorded.count == 2)

        await accountScope.dispose()
    }

    @Test("3. Two-level scopeDeviceRpcPlugins cancels only page RPC on page dispose and cascades all on account dispose")
    func twoLevelScopeDeviceRpcPluginsIsolationAndCascade() async throws {
        // Missing parent RpcKeys.mesh throws ScopeError.serviceMissing.
        let orphan = Scope.root("orphan")
        #expect(throws: ScopeError.self) {
            try scopeDeviceRpcPlugins(orphan, deviceID: "dev-1")
        }
        await orphan.dispose()

        let server = try await TwoLevelLoopbackServer()
        let mesh = try Mesh(Router(server.wsURL), options: MeshOptions(pingInterval: nil))
        let accountScope = Scope.root("account")
        defer { server.close() }

        let deviceScope = try accountScope.fork("device:dev-1")
        let pageScope = try deviceScope.fork("page:files")

        try mountDeviceRpcPlugins(deviceScope, rpc: mesh, deviceID: "dev-1")
        try scopeDeviceRpcPlugins(pageScope, deviceID: "dev-1")

        // Start background watch directly on `deviceScope`.
        let bgStream = try await deviceScope.require(RpcKeys.mesh).serverStream(
            "aa.v3.Device", "watch", PluginEmptyReq(), of: PluginSeqItem.self, options: CallOptions(instance: "dev-1")
        )
        await server.bgStreamOpened.wait()

        let gotFirst = PluginTestSignal()
        let gotSecond = PluginTestSignal()
        let bgReader = Task<[Int], Error> {
            var seqs: [Int] = []
            for try await item in bgStream {
                seqs.append(item.seq)
                if seqs.count == 1 { gotFirst.signal() }
                if seqs.count == 2 { gotSecond.signal() }
            }
            return seqs
        }
        await gotFirst.wait()

        // Start foreground page RPC on `pageScope`.
        let pageDeviceClient = try pageScope.require(RpcKeys.device)
        let pageTask = Task {
            do {
                _ = try await pageDeviceClient.listProjects()
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }
        await server.pageUnaryOpened.wait()

        // Dispose ONLY `pageScope`: page unary cancels immediately, background stream stays alive!
        await pageScope.dispose()
        await server.pageUnaryCancelled.wait()
        #expect(await pageTask.value)
        #expect(deviceScope.isLive)

        // Prove background stream still receives items after pageScope disposed.
        server.pushBgStreamItem(seq: 1)
        await gotSecond.wait()

        // Dispose `accountScope`: cascades cancellation to `deviceScope`'s background stream!
        accountScope.disposeAsync()
        await server.bgStreamCancelled.wait()
        let seqs = try await bgReader.value
        #expect(seqs == [0, 1])

        await accountScope.dispose()
        await mesh.close()
    }

    @Test("4. mountControlRpcPlugin provides RpcKeys.control and cancels in-flight RPC on scope disposal")
    func mountControlRpcPluginAndCancelOnDispose() async throws {
        let accountScope = Scope.root("account")
        let started = PluginTestSignal()
        let cancelled = PluginTestSignal()
        let gate = LockedBool()

        let fake = TaggedMockRPC(tag: "control") { service, method, _ in
            if gate.value {
                started.signal()
                do {
                    try await Task.sleep(for: .seconds(60))
                } catch {
                    cancelled.signal()
                    throw error
                }
            }
            return TaggedMockRPC.defaultEmptyResponse(service: service, method: method)
        }

        let mounted = try mountControlRpcPlugin(accountScope, rpc: fake)
        let resolved = try accountScope.require(RpcKeys.control)
        let ok = try await resolved.listDevices()
        #expect(ok.devices.isEmpty)
        #expect(fake.recorded == [RecordedPluginCall(tag: "control", service: "aa.v3.Control", method: "list_devices", instance: nil)])

        gate.set(true)
        let inFlight = Task {
            do {
                _ = try await mounted.listDevices()
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }

        await started.wait()
        accountScope.disposeAsync()
        await cancelled.wait()
        #expect(await inFlight.value)
        await accountScope.dispose()
    }
}

private final class LockedBool: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = false
    var value: Bool { lock.withLock { _value } }
    func set(_ next: Bool) { lock.withLock { _value = next } }
}
