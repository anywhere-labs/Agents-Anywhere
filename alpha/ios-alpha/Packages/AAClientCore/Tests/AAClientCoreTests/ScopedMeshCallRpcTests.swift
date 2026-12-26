import Foundation
import MeshCall
import Network
import Testing
@testable import AAClientCore

// MARK: - Deterministic Test Primitives

private final class TestSignal: @unchecked Sendable {
    private let lock = NSLock()
    private var signaled = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func signal() {
        let pending: [CheckedContinuation<Void, Never>] = lock.withLock {
            guard !signaled else { return [] }
            signaled = true
            let w = waiters
            waiters.removeAll()
            return w
        }
        for w in pending {
            w.resume()
        }
    }

    func wait() async {
        await withCheckedContinuation { continuation in
            let resumeNow: Bool = lock.withLock {
                if signaled { return true }
                waiters.append(continuation)
                return false
            }
            if resumeNow {
                continuation.resume()
            }
        }
    }
}

private final class ValueSignal<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T?
    private var waiters: [CheckedContinuation<T, Never>] = []

    func resolve(_ v: T) {
        let pending: [CheckedContinuation<T, Never>] = lock.withLock {
            guard value == nil else { return [] }
            value = v
            let w = waiters
            waiters.removeAll()
            return w
        }
        for w in pending {
            w.resume(returning: v)
        }
    }

    func wait() async -> T {
        await withCheckedContinuation { continuation in
            let existing: T? = lock.withLock {
                if let value { return value }
                waiters.append(continuation)
                return nil
            }
            if let existing {
                continuation.resume(returning: existing)
            }
        }
    }
}

private struct RecordedRPCInvocation: Sendable {
    let service: String
    let method: String
    let options: CallOptions
}

private final class ScriptedFakeRPC: MeshCallRPC, @unchecked Sendable {
    private let lock = NSLock()
    private var _calls: [RecordedRPCInvocation] = []
    private let defaultOptions: CallOptions
    private let unaryHandler: @Sendable (String, String, JSONValue, CallOptions) async throws -> JSONValue

    init(
        defaultOptions: CallOptions = CallOptions(),
        unaryHandler: @escaping @Sendable (String, String, JSONValue, CallOptions) async throws -> JSONValue
    ) {
        self.defaultOptions = defaultOptions
        self.unaryHandler = unaryHandler
    }

    var calls: [RecordedRPCInvocation] {
        lock.withLock { _calls }
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        DerivedFakeRPC(parent: self, mergedOptions: defaultOptions.merged(with: options))
    }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        let merged = defaultOptions.merged(with: options)
        lock.withLock { _calls.append(RecordedRPCInvocation(service: service, method: method, options: merged)) }
        let payload = try JSONValue(encoding: request)
        let response = try await unaryHandler(service, method, payload, merged)
        return try response.decode(as: responseType)
    }

    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        throw MeshCallError(.methodNotFound, "Use LoopbackMeshCallServer for real ServerStream tests")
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
        let merged = defaultOptions.merged(with: options)
        lock.withLock { _calls.append(RecordedRPCInvocation(service: service, method: method, options: merged)) }
        let payload = try JSONValue(encoding: request)
        let response = try await unaryHandler(service, method, payload, merged)
        return try response.decode(as: responseType)
    }

    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        throw MeshCallError(.methodNotFound, "Use LoopbackMeshCallServer for real DuplexCall tests")
    }
}

private final class DerivedFakeRPC: MeshCallRPC, @unchecked Sendable {
    private let parent: ScriptedFakeRPC
    private let mergedOptions: CallOptions

    init(parent: ScriptedFakeRPC, mergedOptions: CallOptions) {
        self.parent = parent
        self.mergedOptions = mergedOptions
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        DerivedFakeRPC(parent: parent, mergedOptions: mergedOptions.merged(with: options))
    }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        try await parent.unary(service, method, request, as: responseType, options: mergedOptions.merged(with: options))
    }

    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        try await parent.serverStream(service, method, request, of: itemType, options: mergedOptions.merged(with: options))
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
        try await parent.clientStream(service, method, request, items: items, as: responseType, options: mergedOptions.merged(with: options))
    }

    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        var merged = options
        merged.instance = options.instance ?? mergedOptions.instance
        merged.metadata = mergedOptions.metadata.merging(options.metadata) { _, new in new }
        return try await parent.duplex(service, method, request, input: input, output: output, options: merged)
    }
}

/// Minimal in-process loopback WebSocket server speaking `meshcall/1` so Swift tests exercise REAL
/// `Mesh`, `ServerStream`, and `DuplexCall` cancellation end-to-end with zero sleeps.
private final class LoopbackMeshCallServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "test.meshcall.loopback")
    private let lock = NSLock()
    private var connections: [NWConnection] = []
    private var activeStreamConnection: [String: (NWConnection, Int64)] = [:]

    let openedCallID = ValueSignal<String>()
    let cancelledCallID = ValueSignal<String>()
    private(set) var wsURL: String = ""

    init() async throws {
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        listener = try NWListener(using: params, on: .any)

        let ready = ValueSignal<UInt16>()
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

    func pushStreamItem(callID: String, payload: [String: JSONValue]) {
        let entry: (NWConnection, Int64)? = lock.withLock {
            guard let existing = activeStreamConnection[callID] else { return nil }
            activeStreamConnection[callID] = (existing.0, existing.1 + 1)
            return existing
        }
        guard let (conn, seq) = entry else { return }
        sendJSON(conn, [
            "kind": .string("stream.item"),
            "call_id": .string(callID),
            "direction": .string("server"),
            "sequence": .int(seq),
            "payload": .object(payload),
        ])
    }

    func close() {
        listener.cancel()
        let conns = lock.withLock {
            let copy = connections
            connections.removeAll()
            activeStreamConnection.removeAll()
            return copy
        }
        for c in conns {
            c.cancel()
        }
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
                self.handleFrameData(conn, data)
            }
            if error == nil {
                self.receiveLoop(conn)
            }
        }
    }

    private func handleFrameData(_ conn: NWConnection, _ data: Data) {
        guard let value = try? JSONValue(json: data),
              case .object(let obj) = value,
              let kind = obj["kind"]?.stringValue else { return }
        switch kind {
        case "hello":
            sendJSON(conn, [
                "kind": .string("hello.ack"),
                "protocol": .string("meshcall/1"),
                "connection_id": .string("loopback-conn"),
            ])
        case "call.open":
            guard let callID = obj["call_id"]?.stringValue else { return }
            let service = obj["service"]?.stringValue ?? ""
            if service != "aa.v3.Device" && service != "aa.v3.Terminals" {
                sendJSON(conn, [
                    "kind": .string("call.error"),
                    "call_id": .string(callID),
                    "error": .object([
                        "code": .string("method_not_found"),
                        "message": .string("ignored service \(service)"),
                    ]),
                ])
                return
            }
            lock.withLock { activeStreamConnection[callID] = (conn, 1) }
            if service == "aa.v3.Terminals" {
                sendJSON(conn, [
                    "kind": .string("stream.window"),
                    "call_id": .string(callID),
                    "direction": .string("client"),
                    "credit": .int(16),
                ])
            }
            sendJSON(conn, [
                "kind": .string("stream.item"),
                "call_id": .string(callID),
                "direction": .string("server"),
                "sequence": .int(0),
                "payload": .object(["seq": .int(0)]),
            ])
            openedCallID.resolve(callID)
        case "call.cancel":
            if let callID = obj["call_id"]?.stringValue {
                cancelledCallID.resolve(callID)
            }
        default:
            break
        }
    }

    private func sendJSON(_ conn: NWConnection, _ fields: [String: JSONValue]) {
        guard let data = try? JSONValue.object(fields).jsonData() else { return }
        let metadata = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "meshcall", metadata: [metadata])
        conn.send(content: data, contentContext: context, isComplete: true, completion: .contentProcessed { _ in })
    }
}

private struct EmptyRequest: Codable, Sendable {}
private struct SeqItem: Codable, Sendable, Hashable {
    let seq: Int
}
private struct EchoPayload: Codable, Sendable, Hashable {
    let value: Int
    let instance: String?
    let trace: String?
}

private struct UnusedTunnelIssuer: TunnelIssuer {
    func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
        throw MeshCallError(.internal, "UnusedTunnelIssuer should not be called")
    }
}

// MARK: - Test Suite

@Suite("ScopedMeshCallRPC & TunnelDeviceRPC")
struct ScopedMeshCallRpcTests {

    @Test("1. Disposed scope fails immediately with CancellationError without calling inner RPC")
    func disposedScopeNeverCallsInner() async {
        let inner = ScriptedFakeRPC { _, _, _, _ in
            Issue.record("inner RPC must not be called on disposed scope")
            return .object([:])
        }
        let scope = Scope.root("disposed")
        await scope.dispose()

        let scoped = ScopedMeshCallRPC(inner, scope: scope)

        await #expect(throws: CancellationError.self) {
            let _: JSONValue = try await scoped.unary(
                "aa.v3.Device", "info", EmptyRequest(), as: JSONValue.self, options: CallOptions()
            )
        }
        await #expect(throws: CancellationError.self) {
            _ = try await scoped.serverStream(
                "aa.v3.Device", "watch", EmptyRequest(), of: SeqItem.self, options: CallOptions()
            )
        }
        await #expect(throws: CancellationError.self) {
            _ = try await scoped.duplex(
                "aa.v3.Terminals", "attach", EmptyRequest(), input: EmptyRequest.self, output: SeqItem.self,
                options: DuplexCallOptions()
            )
        }
        #expect(inner.calls.isEmpty)
    }

    @Test("2. In-flight unary cancels immediately when scope.disposeAsync() fires")
    func inFlightUnaryCancelsOnDisposeAsync() async {
        let started = TestSignal()
        let innerCancelled = TestSignal()
        let inner = ScriptedFakeRPC { _, _, _, _ in
            started.signal()
            do {
                try await Task.sleep(for: .seconds(60))
                return .object([:])
            } catch {
                innerCancelled.signal()
                throw error
            }
        }
        let scope = Scope.root("device")
        let scoped = ScopedMeshCallRPC(inner, scope: scope)

        let callTask = Task {
            do {
                let _: JSONValue = try await scoped.unary(
                    "aa.v3.Device", "info", EmptyRequest(), as: JSONValue.self, options: CallOptions()
                )
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }

        await started.wait()
        scope.disposeAsync()

        await innerCancelled.wait()
        let gotCancellation = await callTask.value
        #expect(gotCancellation)
        await scope.dispose()
    }

    @Test("3. In-flight ServerStream aborts immediately and sends call.cancel when scope.disposeAsync() fires")
    func inFlightServerStreamAbortsOnDisposeAsync() async throws {
        let server = try await LoopbackMeshCallServer()
        let mesh = try Mesh(Router(server.wsURL), options: MeshOptions(pingInterval: nil))
        let scope = Scope.root("device-stream")
        defer {
            server.close()
        }

        let scoped = ScopedMeshCallRPC(mesh, scope: scope)
        let stream = try await scoped.serverStream(
            "aa.v3.Device", "watch", EmptyRequest(), of: SeqItem.self, options: CallOptions()
        )
        let callID = await server.openedCallID.wait()

        let firstItemReceived = TestSignal()
        let readerTask = Task<[Int], Error> {
            var items: [Int] = []
            for try await item in stream {
                items.append(item.seq)
                if items.count == 1 {
                    firstItemReceived.signal()
                }
            }
            return items
        }

        await firstItemReceived.wait()
        scope.disposeAsync()

        let cancelledID = await server.cancelledCallID.wait()
        #expect(cancelledID == callID)
        let items = try await readerTask.value
        #expect(items == [0])

        await scope.dispose()
        await mesh.close()
    }

    @Test("4. In-flight DuplexCall closes and sends call.cancel when scope disposes")
    func inFlightDuplexClosesOnDispose() async throws {
        let server = try await LoopbackMeshCallServer()
        let mesh = try Mesh(Router(server.wsURL), options: MeshOptions(pingInterval: nil))
        let scope = Scope.root("terminal-duplex")
        defer {
            server.close()
        }

        let scoped = ScopedMeshCallRPC(mesh, scope: scope)
        let duplex = try await scoped.duplex(
            "aa.v3.Terminals", "attach", EmptyRequest(), input: EmptyRequest.self, output: SeqItem.self,
            options: DuplexCallOptions()
        )
        let callID = await server.openedCallID.wait()

        let firstItemReceived = TestSignal()
        let readerTask = Task<[Int], Error> {
            var items: [Int] = []
            for try await item in duplex {
                items.append(item.seq)
                if items.count == 1 {
                    firstItemReceived.signal()
                }
            }
            return items
        }

        await firstItemReceived.wait()
        await scope.dispose()

        let cancelledID = await server.cancelledCallID.wait()
        #expect(cancelledID == callID)
        let items = try await readerTask.value
        #expect(items == [0])

        await mesh.close()
    }

    @Test("5. Running 500 consecutive unary calls on long-lived deviceScope leaves zero leaked abort listeners")
    func zeroListenerLeakAcross500UnaryCalls() async throws {
        let inner = ScriptedFakeRPC { _, _, req, _ in
            let n = req["value"]?.intValue ?? 0
            if n % 50 == 0 {
                throw MeshCallError(.unavailable, "transient-\(n)")
            }
            return .object(["value": .int(n)])
        }
        let deviceScope = Scope.root("device:dev-1")
        let scoped = ScopedMeshCallRPC(inner, scope: deviceScope)

        for i in 1...500 {
            let req = EchoPayload(value: i, instance: nil, trace: nil)
            if i % 50 == 0 {
                await #expect(throws: MeshCallError.self) {
                    let _: EchoPayload = try await scoped.unary(
                        "aa.v3.Device", "ping", req, as: EchoPayload.self, options: CallOptions()
                    )
                }
            } else {
                let res = try await scoped.unary(
                    "aa.v3.Device", "ping", req, as: EchoPayload.self, options: CallOptions()
                )
                #expect(res.value == i)
            }
        }

        #expect(deviceScope.abortListenerCountForTest == 0)

        let spyCount = LockedCounter()
        _ = deviceScope.onAbort { spyCount.increment() }
        #expect(deviceScope.abortListenerCountForTest == 1)

        await deviceScope.dispose()
        #expect(spyCount.value == 1)
        #expect(deviceScope.abortListenerCountForTest == 0)
    }

    @Test("6. withCallOptions preserves Scope cancellation and merges options")
    func withCallOptionsPreservesScopeCancellation() async throws {
        let started = TestSignal()
        let innerCancelled = TestSignal()
        let inner = ScriptedFakeRPC { _, method, _, options in
            if method == "hang" {
                started.signal()
                do {
                    try await Task.sleep(for: .seconds(60))
                    return .object([:])
                } catch {
                    innerCancelled.signal()
                    throw error
                }
            }
            return .object([
                "value": .int(7),
                "instance": options.instance.map(JSONValue.string) ?? .null,
                "trace": options.metadata["x-trace"].map(JSONValue.string) ?? .null,
            ])
        }
        let scope = Scope.root("device")
        let scoped = ScopedMeshCallRPC(inner, scope: scope)
            .withCallOptions(CallOptions(metadata: ["x-trace": "xyz"], instance: "dev-99"))

        let ok = try await scoped.unary(
            "aa.v3.Device", "info", EmptyRequest(), as: EchoPayload.self, options: CallOptions()
        )
        #expect(ok.value == 7)
        #expect(ok.instance == "dev-99")
        #expect(ok.trace == "xyz")

        let hanging = Task {
            do {
                let _: EchoPayload = try await scoped.unary(
                    "aa.v3.Device", "hang", EmptyRequest(), as: EchoPayload.self, options: CallOptions()
                )
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }
        await started.wait()
        scope.disposeAsync()
        await innerCancelled.wait()
        #expect(await hanging.value)
        await scope.dispose()
    }

    @Test("7. TunnelDeviceRPC isolates single-flight caller cancellation, refreshes stale tunnel, and fails fast on client_revoked")
    func tunnelDeviceRPCSingleFlightAndSafetyInvariants() async throws {
        let pinnedPub = Base64URL.encode(Data(repeating: 1, count: 32))
        let store = MemorySecretStore()
        let trust = TrustStore(store: store)
        let identity = ClientIdentityStore(store: store)
        try trust.pin(DeviceTrustRecord(deviceID: "dev-e2ee", devicePub: pinnedPub, requireE2EE: true))

        let handshakeStarted = TestSignal()
        let releaseHandshake = TestSignal()
        let openCounter = LockedCounter()

        let pool = DeviceTunnelPool(
            ownerScope: Scope.root("test-scoped-meshcall-rpc"),
            issuer: UnusedTunnelIssuer(),
            trust: trust,
            identity: identity,
            lanTransport: HttpServiceLanHTTPTransport(httpService: MockHttpService(), clock: FakeClockService()),
            clock: FakeClockService(),
            tunnelOpener: { deviceID in
                let idx = openCounter.increment()
                if deviceID == "dev-plain" {
                    handshakeStarted.signal()
                    await releaseHandshake.wait()
                    let rpc = ScriptedFakeRPC { _, method, _, opts in
                        if method == "stale_once" && idx == 1 {
                            throw MeshCallError(.unavailable, "stale tunnel")
                        }
                        return .object([
                            "value": .int(Int64(idx)),
                            "instance": opts.instance.map(JSONValue.string) ?? .null,
                        ])
                    }
                    return DeviceTunnelPool.PooledTunnel(
                        rpc: rpc,
                        info: DeviceTunnelInfo(deviceID: deviceID, encrypted: false, tunnelID: "tun-\(idx)"),
                        expiresAt: Date().addingTimeInterval(3600)
                    )
                }
                let revokedRPC = ScriptedFakeRPC { _, _, _, _ in
                    throw MeshCallError(
                        .unauthenticated,
                        "Client revoked",
                        details: ["source": .string("server"), "reason": .string("client_revoked")]
                    )
                }
                return DeviceTunnelPool.PooledTunnel(
                    rpc: revokedRPC,
                    info: DeviceTunnelInfo(deviceID: deviceID, encrypted: true, tunnelID: "e2ee-\(idx)"),
                    expiresAt: Date().addingTimeInterval(3600),
                    pinnedPub: pinnedPub
                )
            }
        )

        let scope1 = Scope.root("caller-1")
        let scope2 = Scope.root("caller-2")
        let tunnelRPC = pool.deviceRPC(for: "dev-plain")

        let caller1 = Task {
            do {
                let _: EchoPayload = try await ScopedMeshCallRPC(tunnelRPC, scope: scope1)
                    .unary("aa.v3.Device", "info", EmptyRequest(), as: EchoPayload.self, options: CallOptions())
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }

        await handshakeStarted.wait()

        let caller2 = Task<EchoPayload, Error> {
            try await ScopedMeshCallRPC(tunnelRPC, scope: scope2)
                .unary("aa.v3.Device", "info", EmptyRequest(), as: EchoPayload.self, options: CallOptions())
        }

        // Disposing Caller #1 wakes Caller #1 immediately while leaving shared handshake intact for Caller #2!
        scope1.disposeAsync()
        #expect(await caller1.value)

        releaseHandshake.signal()
        let res2 = try await caller2.value
        #expect(res2.value == 1)
        #expect(res2.instance == "dev-plain")
        #expect(openCounter.value == 1)

        // Idempotent unary encountering stale tunnel refreshes once cleanly to tunnel #2.
        let refreshed = try await ScopedMeshCallRPC(tunnelRPC, scope: scope2)
            .unary(
                "aa.v3.Device",
                "stale_once",
                EmptyRequest(),
                as: EchoPayload.self,
                options: CallOptions(idempotent: true)
            )
        #expect(refreshed.value == 2)
        #expect(openCounter.value == 2)

        // Encrypted device client_revoked never retries and surfaces PairingError(.tunnelRevoked).
        let revokedRecorder = LockedArray<String>()
        await pool.setClientRevokedHandler { devID in revokedRecorder.append(devID) }
        let beforeRevokedOpens = openCounter.value
        do {
            let _: EchoPayload = try await pool.deviceRPC(for: "dev-e2ee")
                .unary("aa.v3.Device", "info", EmptyRequest(), as: EchoPayload.self, options: CallOptions())
            Issue.record("Expected PairingError(.tunnelRevoked)")
        } catch let pairing as PairingError {
            #expect(pairing.code == .tunnelRevoked)
        }
        #expect(openCounter.value == beforeRevokedOpens + 1)
        #expect(revokedRecorder.snapshot() == ["dev-e2ee"])

        await scope1.dispose()
        await scope2.dispose()
        await pool.closeAll()
    }
}

private final class LockedCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var _value = 0

    @discardableResult
    func increment() -> Int {
        lock.withLock {
            _value += 1
            return _value
        }
    }

    var value: Int {
        lock.withLock { _value }
    }
}

private final class LockedArray<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [T] = []

    func append(_ item: T) {
        lock.withLock { items.append(item) }
    }

    func snapshot() -> [T] {
        lock.withLock { items }
    }
}
