import Foundation
import MeshCall
import Network
import Testing
@testable import AAClientCore

private final class IntegrationSignal: @unchecked Sendable {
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

private final class IntegrationPortSignal: @unchecked Sendable {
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

private final class IntegrationCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    @discardableResult func increment() -> Int { lock.withLock { count += 1; return count } }
    var value: Int { lock.withLock { count } }
}

private final class IntegrationStringBox: @unchecked Sendable {
    private let lock = NSLock()
    private var raw: String
    init(_ initial: String) { self.raw = initial }
    var value: String {
        get { lock.withLock { raw } }
        set { lock.withLock { raw = newValue } }
    }
}

private struct IntegrationRecordedCall: Sendable, Equatable {
    let deviceID: String
    let service: String
    let method: String
    let instance: String?
}

private final class IntegrationFakeRPC: MeshCallRPC, @unchecked Sendable {
    let deviceID: String
    private let lock = NSLock()
    private var _recorded: [IntegrationRecordedCall] = []
    private var _hangNextListProjects = false
    private let defaultOptions: CallOptions

    let hangingUnaryStarted = IntegrationSignal()
    let hangingUnaryCancelled = IntegrationSignal()

    init(deviceID: String, defaultOptions: CallOptions = CallOptions()) {
        self.deviceID = deviceID
        self.defaultOptions = defaultOptions
    }

    var recorded: [IntegrationRecordedCall] {
        lock.withLock { _recorded }
    }

    var hangNextListProjects: Bool {
        get { lock.withLock { _hangNextListProjects } }
        set { lock.withLock { _hangNextListProjects = newValue } }
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        IntegrationFakeRPCView(parent: self, merged: defaultOptions.merged(with: options))
    }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        let merged = defaultOptions.merged(with: options)
        let shouldHang = lock.withLock { () -> Bool in
            _recorded.append(IntegrationRecordedCall(
                deviceID: deviceID,
                service: service,
                method: method,
                instance: merged.instance
            ))
            return service == "aa.v3.Device" && method == "list_projects" && _hangNextListProjects
        }
        if shouldHang {
            hangingUnaryStarted.signal()
            do {
                try await Task.sleep(for: .seconds(60))
            } catch {
                hangingUnaryCancelled.signal()
                throw error
            }
        }
        let json: JSONValue = switch service {
        case "aa.v3.Device": .object(["projects": .array([])])
        case "aa.v3.Agents": .object(["agents": .array([])])
        default: .object([:])
        }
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
}

private final class IntegrationFakeRPCView: MeshCallRPC, @unchecked Sendable {
    let parent: IntegrationFakeRPC
    let merged: CallOptions

    init(parent: IntegrationFakeRPC, merged: CallOptions) {
        self.parent = parent
        self.merged = merged
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        IntegrationFakeRPCView(parent: parent, merged: merged.merged(with: options))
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

/// Loopback WebSocket MeshCall server for verifying real two-level `deviceScope -> pageScope`
/// stream/unary cancellation isolation on `dev-1`.
private final class DomainIntegrationLoopbackServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "test.domain.integration.loopback")
    private let lock = NSLock()
    private var connections: [NWConnection] = []
    private var streamConn: (NWConnection, String)?
    private var pageCallID: String?
    private var _recordedCalls: [IntegrationRecordedCall] = []
    private var _hangNextListProjects = false
    private(set) var wsURL: String = ""

    let bgStreamOpened = IntegrationSignal()
    let bgStreamCancelled = IntegrationSignal()
    let pageUnaryOpened = IntegrationSignal()
    let pageUnaryCancelled = IntegrationSignal()

    init() async throws {
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        let params = NWParameters.tcp
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        listener = try NWListener(using: params, on: .any)

        let ready = IntegrationPortSignal()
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

    var recordedCalls: [IntegrationRecordedCall] {
        lock.withLock { _recordedCalls }
    }

    var hangNextListProjects: Bool {
        get { lock.withLock { _hangNextListProjects } }
        set { lock.withLock { _hangNextListProjects = newValue } }
    }

    func pushBgStreamItem(seq: Int64) {
        let target = lock.withLock { streamConn }
        guard let (conn, callID) = target else { return }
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
                "connection_id": .string("domain-integration-conn"),
            ])
        case "call.open":
            guard let callID = obj["call_id"]?.stringValue else { return }
            let service = obj["service"]?.stringValue ?? ""
            let method = obj["method"]?.stringValue ?? ""
            let instance = obj["instance_id"]?.stringValue
            if service.hasPrefix("meshcall.router.") {
                sendJSON(conn, [
                    "kind": .string("call.error"),
                    "call_id": .string(callID),
                    "error": .object(["code": .string("method_not_found"), "message": .string("ignored \(service)")]),
                ])
                return
            }
            if service == "aa.v3.Device" && method == "watch" {
                lock.withLock { streamConn = (conn, callID) }
                sendJSON(conn, [
                    "kind": .string("stream.item"),
                    "call_id": .string(callID),
                    "direction": .string("server"),
                    "sequence": .int(0),
                    "payload": .object(["seq": .int(0)]),
                ])
                bgStreamOpened.signal()
                return
            }
            let shouldHang = lock.withLock { () -> Bool in
                _recordedCalls.append(IntegrationRecordedCall(
                    deviceID: "dev-1",
                    service: service,
                    method: method,
                    instance: instance
                ))
                if service == "aa.v3.Device" && method == "list_projects" && _hangNextListProjects {
                    pageCallID = callID
                    return true
                }
                return false
            }
            if shouldHang {
                pageUnaryOpened.signal()
                return
            }
            let resultPayload: JSONValue = switch service {
            case "aa.v3.Device": .object(["projects": .array([])])
            case "aa.v3.Agents": .object(["agents": .array([])])
            default: .object([:])
            }
            sendJSON(conn, [
                "kind": .string("call.result"),
                "call_id": .string(callID),
                "payload": resultPayload,
            ])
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

private final class LockedDeviceRPCRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var fakes: [String: IntegrationFakeRPC] = [:]

    func rpc(for deviceID: String) -> IntegrationFakeRPC {
        lock.withLock {
            if let existing = fakes[deviceID] { return existing }
            let created = IntegrationFakeRPC(deviceID: deviceID)
            fakes[deviceID] = created
            return created
        }
    }
}

private struct IntegrationSeqItem: Codable, Sendable, Hashable {
    let seq: Int
}

private struct IntegrationEmptyReq: Codable, Sendable {}

/// Full-stack 0ms in-memory Layer 1 -> Layer 4 Cordis-Lite integration test suite
/// (1:1 mirror of Android `NativeDomainIntegrationTest.kt`).
@Suite("Native Layer 1-4 Domain Integration")
struct NativeDomainIntegrationTests {

    private func tokenJSON(
        userID: String,
        email: String,
        accessToken: String,
        refreshToken: String,
        expiresIn: Int = 300
    ) -> String {
        """
        {
          "access_token": "\(accessToken)",
          "refresh_token": "\(refreshToken)",
          "expires_in": \(expiresIn),
          "client_id": "ios-integration-client",
          "user": {
            "id": "\(userID)",
            "email": "\(email)",
            "display_name": "\(userID)",
            "role": "admin"
          }
        }
        """
    }

    @Test("1. Full 7-step Layer 1 to Layer 4 lifecycle with zero external IO and zero abort listener leaks")
    func fullSevenStepLifecycleWithZeroLeaks() async throws {
        // Step 1: Mount Layer 3 peripheral services onto root appScope.
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let refreshEntered = IntegrationSignal()
        let releaseRefresh = IntegrationSignal()
        let refreshCount = IntegrationCounter()
        let refreshMode = IntegrationStringBox("single_flight_200")

        let aliceLoginJSON = tokenJSON(
            userID: "user-alice",
            email: "alice@example.com",
            accessToken: "acc-1",
            refreshToken: "rt-1",
            expiresIn: 300
        )
        let aliceRefreshJSON = tokenJSON(
            userID: "user-alice",
            email: "alice@example.com",
            accessToken: "acc-2",
            refreshToken: "rt-2",
            expiresIn: 300
        )

        mockHttp.setHandler { req in
            if req.url.hasSuffix("/auth/login") {
                return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(aliceLoginJSON.utf8))
            }
            if req.url.hasSuffix("/auth/refresh") {
                let call = refreshCount.increment()
                switch refreshMode.value {
                case "single_flight_200":
                    refreshEntered.signal()
                    await releaseRefresh.wait()
                    return HttpResponse(status: 200, headers: ["content-type": "application/json"], body: Data(aliceRefreshJSON.utf8))
                case "transient_503":
                    return HttpResponse(
                        status: 503,
                        headers: ["content-type": "application/json"],
                        body: Data(#"{"code":"service_unavailable","detail":"call-\#(call)"}"#.utf8)
                    )
                default:
                    return HttpResponse(status: 404)
                }
            }
            if req.url.hasSuffix("/auth/logout") {
                return HttpResponse(status: 200, body: Data("{}".utf8))
            }
            return HttpResponse(status: 404)
        }

        // Loopback MeshCall server for dev-1 real ServerStream + page unary isolation.
        let dev1Server = try await DomainIntegrationLoopbackServer()
        let dev1Mesh = try Mesh(Router(dev1Server.wsURL), options: MeshOptions(pingInterval: nil))
        defer { dev1Server.close() }

        let otherRPCs = LockedDeviceRPCRegistry()
        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)

        // Step 2: Start Layer 4 AccountSessionService + DeviceTopologyService and sign in.
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            if deviceID == "dev-1" {
                return dev1Mesh
            }
            return otherRPCs.rpc(for: deviceID)
        }
        let deviceTrust = DeviceTrustService(trustStore: TrustStore(store: MemorySecretStore()))
        try mountCoreDomainServices(
            appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            deviceTrust: deviceTrust
        )

        #expect(try appScope.require(DomainKeys.accountSession) === accountSession)
        #expect(try appScope.require(DomainKeys.deviceTopology) === deviceTopology)
        #expect((try appScope.require(DomainKeys.deviceTrust) as? DeviceTrustService) === deviceTrust)

        let signedOutScope = try #require(accountSession.currentAccountScope)
        #expect(signedOutScope.name == "account:signed_out")

        _ = try await accountSession.signInLocal(
            serverURL: "https://control.example/",
            email: "alice@example.com",
            password: "pw"
        )
        let aliceAccountScope = try #require(accountSession.currentAccountScope)
        #expect(signedOutScope.isDisposed)
        #expect(signedOutScope !== aliceAccountScope)
        #expect(accountSession.snapshot.status == .signedIn)
        #expect(accountSession.accountEpoch == 1)
        #expect(accountSession.accountScopeKey == "https://control.example::user-alice")

        // Step 3: Push cloud + direct LAN + relayed LAN topology and verify precedence + auto-mounted RPC plugins.
        deviceTopology.setCloudDevices([
            CloudDeviceInput(deviceID: "dev-1", online: true),
            CloudDeviceInput(deviceID: "dev-2", online: false),
            CloudDeviceInput(deviceID: "dev-3", online: true),
        ])
        deviceTopology.setDirectLanDevices([
            DirectLanDeviceInput(deviceID: "host-a", reachable: true),
            DirectLanDeviceInput(deviceID: "dev-1", reachable: true),
        ])
        deviceTopology.setRelayedLanPeers([
            RelayedLanPeerInput(deviceID: "dev-2", relayHostID: "host-a", reachable: true),
            RelayedLanPeerInput(deviceID: "dev-4", relayHostID: "dev-2", reachable: true), // 2-hop -> offline
        ])

        #expect(deviceTopology.effectiveRoute(for: "dev-1") == .directLan)
        #expect(deviceTopology.effectiveRoute(for: "dev-3") == .cloudRelay)
        #expect(deviceTopology.effectiveRoute(for: "dev-2") == .relayedLan)
        #expect(deviceTopology.effectiveRoute(for: "host-a") == .directLan)
        #expect(deviceTopology.effectiveRoute(for: "dev-4") == .offline)

        let dev1Scope = try #require(deviceTopology.deviceScope(for: "dev-1"))
        let dev2Scope = try #require(deviceTopology.deviceScope(for: "dev-2"))
        let dev3Scope = try #require(deviceTopology.deviceScope(for: "dev-3"))
        let hostAScope = try #require(deviceTopology.deviceScope(for: "host-a"))
        #expect(deviceTopology.deviceScope(for: "dev-4") == nil)

        // Auto-mounted RpcKeys.device & RpcKeys.agents route with instance == deviceID.
        _ = try await dev1Scope.require(RpcKeys.device).listProjects()
        _ = try await dev1Scope.require(RpcKeys.agents).list()
        _ = try await dev3Scope.require(RpcKeys.agents).list()
        #expect(dev1Server.recordedCalls == [
            IntegrationRecordedCall(deviceID: "dev-1", service: "aa.v3.Device", method: "list_projects", instance: "dev-1"),
            IntegrationRecordedCall(deviceID: "dev-1", service: "aa.v3.Agents", method: "list", instance: "dev-1"),
        ])
        #expect(otherRPCs.rpc(for: "dev-3").recorded == [
            IntegrationRecordedCall(deviceID: "dev-3", service: "aa.v3.Agents", method: "list", instance: "dev-3"),
        ])

        // Step 4: Two-level isolation: fork pageScope from dev1Scope + scopeDeviceRpcPlugins.
        let pageScope = try dev1Scope.fork("page:files")
        try scopeDeviceRpcPlugins(pageScope, deviceID: "dev-1")

        let bgStream = try await dev1Scope.require(RpcKeys.mesh).serverStream(
            "aa.v3.Device",
            "watch",
            IntegrationEmptyReq(),
            of: IntegrationSeqItem.self,
            options: CallOptions(instance: "dev-1")
        )
        await dev1Server.bgStreamOpened.wait()

        let bgFirstItem = IntegrationSignal()
        let bgSecondItem = IntegrationSignal()
        let bgReader = Task<[Int], Error> {
            var seqs: [Int] = []
            for try await item in bgStream {
                seqs.append(item.seq)
                if seqs.count == 1 { bgFirstItem.signal() }
                if seqs.count == 2 { bgSecondItem.signal() }
            }
            return seqs
        }
        await bgFirstItem.wait()

        dev1Server.hangNextListProjects = true
        let pageDeviceClient = try pageScope.require(RpcKeys.device)
        let pageCall = Task {
            do {
                _ = try await pageDeviceClient.listProjects()
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }
        await dev1Server.pageUnaryOpened.wait()

        // Disposing pageScope cancels ONLY the page RPC while dev1Scope background stream stays alive.
        await pageScope.dispose()
        await dev1Server.pageUnaryCancelled.wait()
        #expect(await pageCall.value)
        #expect(pageScope.abortListenerCountForTest == 0)
        #expect(dev1Scope.isLive)

        dev1Server.pushBgStreamItem(seq: 1)
        await bgSecondItem.wait()

        // Step 5: Advance FakeClock past expiry -> 5-way single-flight refresh (1 call) + transient 503 preserves signed-in state.
        fakeClock.advanceBy(260_000)
        let refreshedTokens: [String] = try await withThrowingTaskGroup(of: String.self) { group in
            for _ in 0..<5 {
                group.addTask {
                    try await accountSession.validAccessToken()
                }
            }
            await refreshEntered.wait()
            releaseRefresh.signal()
            var out: [String] = []
            for try await tok in group {
                out.append(tok)
            }
            return out
        }
        #expect(refreshedTokens == Array(repeating: "acc-2", count: 5))
        #expect(refreshCount.value == 1)
        #expect(accountSession.currentAccountScope === aliceAccountScope)
        #expect(accountSession.accountEpoch == 1)

        // Transient 503 never signs out or tears down active deviceScopes.
        refreshMode.value = "transient_503"
        fakeClock.advanceBy(260_000)
        do {
            _ = try await accountSession.validAccessToken()
            Issue.record("Expected HTTP 503 error")
        } catch ControlHTTPError.serverError(let status, _, _) {
            #expect(status == 503)
        }
        #expect(accountSession.isSignedIn)
        #expect(accountSession.currentAccountScope === aliceAccountScope)
        #expect(dev1Scope.isLive)

        // Step 6: Remove ONLY dev-3 from topology -> ONLY dev-3's deviceScope & in-flight RPC cancel.
        let dev3RPC = otherRPCs.rpc(for: "dev-3")
        dev3RPC.hangNextListProjects = true
        let dev3DeviceClient = try dev3Scope.require(RpcKeys.device)
        let dev3Call = Task {
            do {
                _ = try await dev3DeviceClient.listProjects()
                return false
            } catch is CancellationError {
                return true
            } catch {
                return false
            }
        }
        await dev3RPC.hangingUnaryStarted.wait()

        deviceTopology.setCloudDevices([
            CloudDeviceInput(deviceID: "dev-1", online: true),
            CloudDeviceInput(deviceID: "dev-2", online: false),
        ])
        await dev3RPC.hangingUnaryCancelled.wait()
        #expect(await dev3Call.value)
        #expect(dev3Scope.isDisposed)
        #expect(dev3Scope.abortListenerCountForTest == 0)
        #expect(deviceTopology.deviceScope(for: "dev-3") == nil)
        #expect(dev1Scope.isLive)
        #expect(dev2Scope.isLive)

        // Step 7: signOut() cascades disposal to all remaining deviceScopes & streams with zero leaks.
        await accountSession.signOut()
        await dev1Server.bgStreamCancelled.wait()
        let bgSeqs = try await bgReader.value
        #expect(bgSeqs == [0, 1])

        #expect(!accountSession.isSignedIn)
        #expect(accountSession.accountEpoch == 2)
        #expect(aliceAccountScope.isDisposed)
        #expect(dev1Scope.isDisposed)
        #expect(dev2Scope.isDisposed)
        #expect(hostAScope.isDisposed)
        #expect(deviceTopology.activeDeviceScopeCount == 0)
        #expect(try await secretStore.get("active_account_session_v1") == nil)

        #expect(aliceAccountScope.abortListenerCountForTest == 0)
        #expect(dev1Scope.abortListenerCountForTest == 0)
        #expect(dev2Scope.abortListenerCountForTest == 0)
        #expect(hostAScope.abortListenerCountForTest == 0)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
        await dev1Mesh.close()
    }

    @Test("2. Account switch and definitive 401 refresh rotate accountScope and cascade device teardown")
    func accountSwitchAndDefinitive401CascadeTeardown() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService(initialNowMs: 1_700_000_000_000)
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        mockHttp.enqueueJSON(
            status: 200,
            json: tokenJSON(userID: "user-alice", email: "alice@example.com", accessToken: "acc-a", refreshToken: "rt-a")
        )
        mockHttp.enqueueJSON(
            status: 200,
            json: tokenJSON(userID: "user-bob", email: "bob@example.com", accessToken: "acc-b", refreshToken: "rt-b")
        )
        mockHttp.enqueueJSON(status: 401, json: #"{"code":"invalid_refresh_token","detail":"revoked"}"#)

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let rpcs = LockedDeviceRPCRegistry()
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            rpcs.rpc(for: deviceID)
        }
        try mountCoreDomainServices(appScope, accountSession: accountSession, deviceTopology: deviceTopology)

        _ = try await accountSession.signInLocal(serverURL: "https://control.example", email: "alice@example.com", password: "pw")
        let aliceScope = try #require(accountSession.currentAccountScope)
        deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "alice-dev", online: true)])
        let aliceDevScope = try #require(deviceTopology.deviceScope(for: "alice-dev"))
        #expect(aliceDevScope.isLive)

        // Switching directly to Bob rotates accountScope and tears down Alice's devices.
        _ = try await accountSession.signInLocal(serverURL: "https://control.example", email: "bob@example.com", password: "pw")
        let bobScope = try #require(accountSession.currentAccountScope)
        #expect(aliceScope.isDisposed)
        #expect(aliceDevScope.isDisposed)
        #expect(aliceDevScope.abortListenerCountForTest == 0)
        #expect(accountSession.accountEpoch == 2)
        #expect(accountSession.accountScopeKey == "https://control.example::user-bob")

        deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "bob-dev", online: true)])
        let bobDevScope = try #require(deviceTopology.deviceScope(for: "bob-dev"))

        // Definitive 401 on refresh rotates to signed_out and cascades disposal to Bob's devices.
        fakeClock.advanceBy(260_000)
        do {
            _ = try await accountSession.validAccessToken()
            Issue.record("Expected ControlHTTPError.unauthorized")
        } catch let err as ControlHTTPError {
            #expect(err.isAuthFailure)
        }
        #expect(!accountSession.isSignedIn)
        #expect(accountSession.accountEpoch == 3)
        #expect(bobScope.isDisposed)
        #expect(bobDevScope.isDisposed)
        #expect(bobScope.abortListenerCountForTest == 0)
        #expect(bobDevScope.abortListenerCountForTest == 0)
        #expect(deviceTopology.activeDeviceScopeCount == 0)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("3. rotateAccountScope synchronously clears DeviceTopologyService across lan, cloud, and signed_out")
    func rotateAccountScopeSynchronouslyClearsTopology() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService()
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let rpcs = LockedDeviceRPCRegistry()
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            rpcs.rpc(for: deviceID)
        }
        try mountCoreDomainServices(appScope, accountSession: accountSession, deviceTopology: deviceTopology)

        let observed = LockedStringList()
        let detach = accountSession.onAccountScopeChanged { transition in
            observed.append(transition.accountScope?.name ?? "nil")
        }

        let lanScope = try #require(accountSession.rotateAccountScope("lan"))
        #expect(lanScope.name == "account:lan")
        #expect(accountSession.currentAccountScope === lanScope)
        #expect(accountSession.accountEpoch == 1)
        #expect(accountSession.accountScopeKey == "lan")

        deviceTopology.reconcileTopology(
            cloud: [],
            directLan: [DirectLanDeviceInput(deviceID: "lan-host", reachable: true)],
            relayedLan: [RelayedLanPeerInput(deviceID: "lan-peer", relayHostID: "lan-host", reachable: true)]
        )
        let lanHostScope = try #require(deviceTopology.deviceScope(for: "lan-host"))
        let lanPeerScope = try #require(deviceTopology.deviceScope(for: "lan-peer"))
        #expect(lanHostScope.isLive && lanPeerScope.isLive)

        // Synchronous rotation from LAN workbench to cloud immediately disposes LAN deviceScopes.
        let cloudScope = try #require(accountSession.rotateAccountScope("cloud:user-1"))
        #expect(cloudScope.name == "account:cloud:user-1")
        #expect(lanScope.isDisposed)
        #expect(lanHostScope.isDisposed)
        #expect(lanPeerScope.isDisposed)
        #expect(deviceTopology.activeDeviceScopeCount == 0)
        #expect(accountSession.accountEpoch == 2)

        // Synchronous rotation to signed_out clears accountScopeKey and status.
        let signedOutScope = try #require(accountSession.rotateAccountScope("signed_out"))
        #expect(signedOutScope.name == "account:signed_out")
        #expect(cloudScope.isDisposed)
        #expect(accountSession.accountScopeKey == nil)
        #expect(accountSession.snapshot.status == .signedOut)
        #expect(observed.values == ["account:lan", "account:cloud:user-1", "account:signed_out"])

        detach()
        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("4. reconcileTopology preserves unchanged routes, recycles switched cloud-LAN routes, and exposes typed RPC helpers")
    func reconcileTopologyAtomicHandoffAndTypedRpcHelpers() async throws {
        let appScope = Scope.root("app")
        let mockHttp = MockHttpService()
        let secretStore = InMemorySecretStoreService()
        let fakeClock = FakeClockService()
        try mountPeripheralServices(appScope, http: mockHttp, secretStore: secretStore, clock: fakeClock)

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let rpcs = LockedDeviceRPCRegistry()
        let factoryCounts = LockedPerDeviceCounters()
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            factoryCounts.increment(deviceID)
            return rpcs.rpc(for: deviceID)
        }

        accountSession.rotateAccountScope("cloud:user-1")
        deviceTopology.reconcileTopology(
            cloud: [
                CloudDeviceInput(deviceID: "dev-stay", online: true),
                CloudDeviceInput(deviceID: "dev-1", online: true),
                CloudDeviceInput(deviceID: "dev-2", online: false),
            ],
            directLan: [],
            relayedLan: []
        )
        let stayScopeBefore = try #require(deviceTopology.deviceScope(for: "dev-stay"))
        let dev1ScopeBefore = try #require(deviceTopology.deviceScope(for: "dev-1"))
        #expect(deviceTopology.deviceClient(for: "dev-1") != nil)
        #expect(deviceTopology.agentsClient(for: "dev-1") != nil)
        #expect(deviceTopology.scopedDeviceRPC(for: "dev-1") != nil)
        #expect(deviceTopology.deviceClient(for: "dev-2") == nil)
        #expect(deviceTopology.deviceClient(for: "unknown") == nil)

        // Route switch: dev-1 moves from cloud_relay -> direct_lan (recycles dev-1 scope cleanly so
        // old-route streams/RPCs tear down with 0 leaks), while unchanged dev-stay keeps the exact same scope!
        let transition = deviceTopology.reconcileTopology(
            cloud: [
                CloudDeviceInput(deviceID: "dev-stay", online: true),
                CloudDeviceInput(deviceID: "dev-1", online: false),
            ],
            directLan: [DirectLanDeviceInput(deviceID: "dev-1", reachable: true)],
            relayedLan: [RelayedLanPeerInput(deviceID: "dev-2", relayHostID: "dev-1", reachable: true)]
        )
        #expect(transition.routes["dev-stay"] == .cloudRelay)
        #expect(transition.routes["dev-1"] == .directLan)
        #expect(transition.routes["dev-2"] == .relayedLan)
        let stayScopeAfter = try #require(deviceTopology.deviceScope(for: "dev-stay"))
        #expect(stayScopeBefore === stayScopeAfter)
        #expect(factoryCounts.count(for: "dev-stay") == 1)

        let dev1ScopeAfter = try #require(deviceTopology.deviceScope(for: "dev-1"))
        #expect(dev1ScopeBefore.isDisposed)
        #expect(dev1ScopeBefore.abortListenerCountForTest == 0)
        #expect(dev1ScopeBefore !== dev1ScopeAfter)
        #expect(dev1ScopeAfter.isLive)
        #expect(factoryCounts.count(for: "dev-1") == 2)
        #expect(deviceTopology.deviceClient(for: "dev-1") != nil)
        #expect(deviceTopology.deviceClient(for: "dev-2") != nil)

        // Background disposeAllDeviceScopes + foreground ensureDeviceScope re-forks and remounts plugins cleanly.
        deviceTopology.disposeAllDeviceScopes()
        #expect(dev1ScopeAfter.isDisposed)
        #expect(deviceTopology.activeDeviceScopeCount == 0)
        #expect(deviceTopology.deviceClient(for: "dev-1") == nil)

        let restoredDev1 = try #require(deviceTopology.ensureDeviceScope(for: "dev-1"))
        #expect(restoredDev1.isLive)
        #expect(restoredDev1 !== dev1ScopeAfter)
        #expect(deviceTopology.deviceClient(for: "dev-1") != nil)
        #expect(deviceTopology.ensureDeviceScope(for: "offline-unknown") == nil)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("5. DomainKeys.deviceTrust and DomainKeys.bridgeTransport resolve lexically and cascade on account rotation")
    func domainKeysDeviceTrustAndBridgeTransportCascade() async throws {
        let appScope = Scope.root("app")
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: FakeClockService()
        )
        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let rpcs = LockedDeviceRPCRegistry()
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            rpcs.rpc(for: deviceID)
        }
        let deviceTrust = DeviceTrustService(trustStore: TrustStore(store: MemorySecretStore()))
        try mountCoreDomainServices(
            appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            deviceTrust: deviceTrust
        )

        let accountScope = try #require(accountSession.rotateAccountScope("cloud:u-1"))
        let bridgeScope = try accountScope.fork("bridge-main")
        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { _ in },
            invokeUnary: { _, _, _, _ in .object([:]) },
            openStream: { _, _, _, _ in AsyncThrowingStream { $0.finish() } },
            classifyStreamError: { _, err in err },
            proxyHTTP: { _, _, _, _ in ProxiedHTTPResponse(status: 200, headers: [:], body: Data()) }
        )
        try bridgeScope.provide(DomainKeys.bridgeTransport, dispatcher)

        #expect((try bridgeScope.require(DomainKeys.deviceTrust) as? DeviceTrustService) === deviceTrust)
        #expect((try bridgeScope.require(DomainKeys.bridgeTransport) as? BridgeTransportDispatcher) === dispatcher)

        // Account rotation cascades disposal to bridgeScope and withdraws DomainKeys.bridgeTransport.
        accountSession.rotateAccountScope("signed_out")
        #expect(bridgeScope.isDisposed)
        await accountScope.dispose()
        #expect(bridgeScope.get(DomainKeys.bridgeTransport) == nil)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("6. All 6/6 DomainKeys resolve lexically, collaborate end-to-end, and cascade with zero abort leaks")
    func allSixDomainKeysResolveLexicallyAndCascadeWithZeroLeaks() async throws {
        let appScope = Scope.root("app")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let rpcs = LockedDeviceRPCRegistry()
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            rpcs.rpc(for: deviceID)
        }
        let deviceTrust = DeviceTrustService(trustStore: TrustStore(store: MemorySecretStore()))
        let workspaceSync = WorkspaceSyncService(
            appScope: appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            clock: fakeClock
        )
        let conversationSync = ConversationSyncService(
            appScope: appScope,
            accountSession: accountSession,
            clock: fakeClock
        )
        let mounted = try mountCoreDomainServices(
            appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            deviceTrust: deviceTrust,
            workspaceSync: workspaceSync,
            conversationSync: conversationSync
        )
        #expect((mounted.workspaceSync as? WorkspaceSyncService) === workspaceSync)
        #expect((mounted.conversationSync as? ConversationSyncService) === conversationSync)

        let accountScope = try #require(accountSession.rotateAccountScope("cloud:u-6"))
        deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "dev-1", online: true)])
        let (deviceScope, slots) = try #require(workspaceSync.ensureDeviceSlots(for: "dev-1"))
        let conversation = try #require(conversationSync.openConversation(deviceID: "dev-1", sessionID: "sess-1"))
        let bridgeScope = try accountScope.fork("bridge-main")
        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: bridgeScope,
            sendToWeb: { _ in },
            invokeUnary: { _, _, _, _ in .object([:]) },
            openStream: { _, _, _, _ in AsyncThrowingStream { $0.finish() } },
            classifyStreamError: { _, err in err },
            proxyHTTP: { _, _, _, _ in ProxiedHTTPResponse(status: 200, headers: [:], body: Data()) }
        )
        try bridgeScope.provide(DomainKeys.bridgeTransport, dispatcher)

        // All 6/6 DomainKeys resolve lexically across the Scope tree.
        #expect(try bridgeScope.require(DomainKeys.accountSession) === accountSession)
        #expect(try bridgeScope.require(DomainKeys.deviceTopology) === deviceTopology)
        #expect((try bridgeScope.require(DomainKeys.deviceTrust) as? DeviceTrustService) === deviceTrust)
        #expect((try deviceScope.require(DomainKeys.workspaceSync) as? WorkspaceSyncService) === workspaceSync)
        #expect((try conversation.scope.require(DomainKeys.conversationSync) as? ConversationSyncService) === conversationSync)
        #expect((try bridgeScope.require(DomainKeys.bridgeTransport) as? BridgeTransportDispatcher) === dispatcher)

        // Park tasks across workspaceSync & conversationSync via FakeClockService.
        let controlSignal = IntegrationSignal()
        let cacheSaveSignal = IntegrationSignal()
        let syncClearCounter = IntegrationCounter()

        workspaceSync.controlWatchSlot.replace(under: accountScope, name: "control") { scope in
            do {
                try await fakeClock.sleep(ms: 30_000, scope: scope)
            } catch {
                controlSignal.signal()
            }
        }
        slots.cacheSave.replace(under: deviceScope, name: "cache-save") { scope in
            do {
                try await fakeClock.sleep(ms: 600, scope: scope)
            } catch {
                cacheSaveSignal.signal()
            }
        }
        conversationSync.scheduleSyncClear(delayMs: 50) { syncClearCounter.increment() }

        for _ in 0..<2_000 {
            if fakeClock.pendingSleepCount == 3 { break }
            await Task.yield()
            try? await Task.sleep(for: .milliseconds(1))
        }
        #expect(fakeClock.pendingSleepCount == 3)

        // Single account rotation cascades teardown across ALL 6 domains with zero abort leaks.
        accountSession.rotateAccountScope("signed_out")
        await controlSignal.wait()
        await cacheSaveSignal.wait()
        await accountScope.dispose()

        #expect(fakeClock.pendingSleepCount == 0)
        #expect(syncClearCounter.value == 0)
        #expect(deviceScope.isDisposed)
        #expect(conversation.scope.isDisposed)
        #expect(bridgeScope.isDisposed)
        #expect(!workspaceSync.isControlWatchActive)
        #expect(conversationSync.currentConversation == nil)
        #expect(bridgeScope.get(DomainKeys.bridgeTransport) == nil)
        #expect(deviceScope.abortListenerCountForTest == 0)
        #expect(conversation.scope.abortListenerCountForTest == 0)
        #expect(bridgeScope.abortListenerCountForTest == 0)
        #expect(accountScope.abortListenerCountForTest == 0)

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("7. Rapid login/sign-out, device churn, conversation switches, and bridge teardown leave zero leaks")
    func rapidChurnStressLeavesZeroLeaks() async throws {
        let appScope = Scope.root("app-stress")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let rpcs = LockedDeviceRPCRegistry()
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            rpcs.rpc(for: deviceID)
        }
        let deviceTrust = DeviceTrustService(trustStore: TrustStore(store: MemorySecretStore()))
        let workspaceSync = WorkspaceSyncService(
            appScope: appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            clock: fakeClock
        )
        let conversationSync = ConversationSyncService(
            appScope: appScope,
            accountSession: accountSession,
            clock: fakeClock
        )
        try mountCoreDomainServices(
            appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            deviceTrust: deviceTrust,
            workspaceSync: workspaceSync,
            conversationSync: conversationSync
        )

        var observedScopes: [Scope] = []
        let staleSyncClearFires = IntegrationCounter()
        let staleBridgeReplies = IntegrationCounter()

        for cycle in 1...12 {
            let label = cycle % 3 == 0 ? "lan" : "cloud:user-\(cycle)"
            let acctScope = try #require(accountSession.rotateAccountScope(label))
            observedScopes.append(acctScope)

            let devA = "dev-\(cycle)-a"
            let devB = "dev-\(cycle)-b"
            deviceTopology.reconcileTopology(
                cloud: [
                    CloudDeviceInput(deviceID: devA, online: true),
                    CloudDeviceInput(deviceID: devB, online: true),
                ],
                directLan: [],
                relayedLan: []
            )
            let (scopeA, slotsA) = try #require(workspaceSync.ensureDeviceSlots(for: devA))
            let (scopeB, slotsB) = try #require(workspaceSync.ensureDeviceSlots(for: devB))
            observedScopes.append(scopeA)
            observedScopes.append(scopeB)

            slotsA.sessionWatch.replace(under: scopeA, name: "sess:\(devA)") { s in
                try? await fakeClock.sleep(ms: 60_000, scope: s)
            }
            slotsB.cacheSave.replace(under: scopeB, name: "cache:\(devB)") { s in
                try? await fakeClock.sleep(ms: 500, scope: s)
            }

            // Flip devA cloud -> direct_lan and drop devB offline mid-cycle.
            deviceTopology.reconcileTopology(
                cloud: [CloudDeviceInput(deviceID: devA, online: true)],
                directLan: [DirectLanDeviceInput(deviceID: devA, reachable: true)],
                relayedLan: []
            )
            if let switchedA = deviceTopology.deviceScope(for: devA) {
                observedScopes.append(switchedA)
            }

            // Multi-window conversation switches with delayed banner clear.
            let primary1 = try #require(conversationSync.openConversation(deviceID: devA, sessionID: "s1-\(cycle)"))
            let sheet1 = try #require(conversationSync.openConversation(deviceID: devA, sessionID: "s2-\(cycle)", windowID: "sheet"))
            observedScopes.append(primary1.scope)
            observedScopes.append(sheet1.scope)
            primary1.scheduleSyncClear(delayMs: 50) { staleSyncClearFires.increment() }
            let primary2 = try #require(conversationSync.openConversation(deviceID: devA, sessionID: "s3-\(cycle)"))
            observedScopes.append(primary2.scope)
            primary2.scheduleSyncClear(delayMs: 50) { staleSyncClearFires.increment() }

            // Scoped bridge with hanging RPC & HTTP followed by route reset.
            let bridgeScope = try acctScope.fork("bridge-\(cycle)")
            observedScopes.append(bridgeScope)
            let dispatcher = BridgeTransportDispatcher(
                bridgeScope: bridgeScope,
                sendToWeb: { _ in staleBridgeReplies.increment() },
                invokeUnary: { _, _, _, _ in
                    try await Task.sleep(for: .seconds(60))
                    return .object([:])
                },
                openStream: { _, _, _, _ in AsyncThrowingStream { _ in } },
                proxyHTTP: { _, _, _, _ in
                    try await Task.sleep(for: .seconds(60))
                    return ProxiedHTTPResponse(status: 200, headers: [:], body: Data())
                }
            )
            try bridgeScope.provide(DomainKeys.bridgeTransport, dispatcher)
            dispatcher.handle(.rpcUnary(reqID: "u-\(cycle)", deviceID: devA, service: "aa.v3.Device", method: "list_projects", payload: .object([:])))
            dispatcher.handle(.httpRequest(reqID: "h-\(cycle)", method: "GET", path: "/drive/items", headers: [:], bodyBase64: nil))
            dispatcher.resetRouteScope()
        }

        // Final sign-out + clock advance must find ZERO live scopes, ZERO pending sleeps, and ZERO stale fires.
        accountSession.rotateAccountScope("signed_out")
        fakeClock.advanceBy(120_000)
        await Task.yield()
        await appScope.dispose()

        #expect(fakeClock.pendingSleepCount == 0)
        #expect(deviceTopology.activeDeviceScopeCount == 0)
        #expect(conversationSync.activeConversationCount == 0)
        #expect(staleSyncClearFires.value == 0)
        #expect(staleBridgeReplies.value == 0)
        for scope in observedScopes {
            #expect(scope.isDisposed, "Scope \(scope.name) must be disposed after stress teardown")
            #expect(scope.abortListenerCountForTest == 0, "Scope \(scope.name) leaked abort listeners")
        }
        #expect(appScope.abortListenerCountForTest == 0)
    }

    @Test("8. Consumers interacting purely via DomainKeys protocols drive full lifecycle without concrete casts")
    func domainProtocolDecouplingWithoutConcreteCasts() async throws {
        let appScope = Scope.root("app-decoupled")
        let fakeClock = FakeClockService()
        try mountPeripheralServices(
            appScope,
            http: MockHttpService(),
            secretStore: InMemorySecretStoreService(),
            clock: fakeClock
        )

        let pubKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        let trustStore = TrustStore(store: MemorySecretStore())
        try trustStore.pin(
            DeviceTrustRecord(
                deviceID: "dev-enc",
                devicePub: pubKey,
                requireE2EE: true
            )
        )
        let memSecrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: memSecrets)
        let rpcs = LockedDeviceRPCRegistry()
        let accountSession = try AccountSessionService.fromScope(
            appScope,
            identity: identity,
            fallbackStore: memSecrets
        )
        let deviceTopology = DeviceTopologyService(appScope: appScope, accountSession: accountSession) { deviceID in
            rpcs.rpc(for: deviceID)
        }
        try mountCoreDomainServices(
            appScope,
            accountSession: accountSession,
            deviceTopology: deviceTopology,
            deviceTrust: DeviceTrustService(trustStore: trustStore),
            workspaceSync: WorkspaceSyncService(
                appScope: appScope,
                accountSession: accountSession,
                deviceTopology: deviceTopology,
                clock: fakeClock
            ),
            conversationSync: ConversationSyncService(
                appScope: appScope,
                accountSession: accountSession,
                clock: fakeClock
            )
        )

        let accountScope = try #require(accountSession.rotateAccountScope("cloud:u-decoupled"))
        deviceTopology.setCloudDevices([CloudDeviceInput(deviceID: "dev-enc", online: true)])
        let bridgeScope = try accountScope.fork("bridge-decoupled")
        let emittedCount = IntegrationCounter()
        try bridgeScope.provide(
            DomainKeys.bridgeTransport,
            BridgeTransportDispatcher(
                bridgeScope: bridgeScope,
                sendToWeb: { _ in emittedCount.increment() },
                invokeUnary: { _, _, _, _ in .object([:]) },
                openStream: { _, _, _, _ in AsyncThrowingStream { $0.finish() } },
                proxyHTTP: { _, _, _, _ in ProxiedHTTPResponse(status: 200, headers: [:], body: Data()) }
            )
        )

        // Resolve and drive ALL 4 domain contracts strictly via protocol existentials (zero concrete casts).
        let trustDomain: any DeviceTrustDomain = try bridgeScope.require(DomainKeys.deviceTrust)
        let workspaceDomain: any WorkspaceSyncDomain = try bridgeScope.require(DomainKeys.workspaceSync)
        let conversationDomain: any ConversationSyncDomain = try bridgeScope.require(DomainKeys.conversationSync)
        let bridgeDomain: any BridgeTransportDomain = try bridgeScope.require(DomainKeys.bridgeTransport)

        let downgradedRecord = ListDevicesResponseDeviceRecord(
            id: "dev-enc",
            name: "Enc Mac",
            color: nil,
            platform: "darwin",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-01-01T00:00:00Z",
            lastSeenAt: "2026-01-01T00:00:00Z",
            e2ePublicKeyHint: pubKey
        )
        #expect(trustDomain.isPaired("dev-enc"))
        #expect(trustDomain.isNormalDowngraded(downgradedRecord))
        #expect(trustDomain.isDowngraded(downgradedRecord))
        #expect(!trustDomain.isAccessible(downgradedRecord))
        #expect(trustDomain.pinnedDeviceIDs() == ["dev-enc"])

        let (devScope, slots) = try #require(workspaceDomain.ensureDeviceSlots(for: "dev-enc"))
        #expect(devScope.isLive)
        #expect(workspaceDomain.deviceSlots(for: "dev-enc") != nil)
        slots.deviceWatch.replace(under: devScope, name: "dw") { s in
            try? await workspaceDomain.clock.sleep(ms: 10_000, scope: s)
        }
        #expect(workspaceDomain.isDeviceWatchActive(for: "dev-enc"))
        workspaceDomain.pauseDeviceSettingsWatchers()
        #expect(!workspaceDomain.isDeviceWatchActive(for: "dev-enc"))
        workspaceDomain.pauseAllWatchLoopsForBackground()

        let handle = try #require(conversationDomain.openConversation(deviceID: "dev-enc", sessionID: "sess-1"))
        #expect(conversationDomain.activeConversationCount == 1)
        #expect(conversationDomain.conversation() === handle)
        conversationDomain.closeConversation(ifMatching: handle)
        #expect(conversationDomain.activeConversationCount == 0)
        conversationDomain.closeAllConversations()

        #expect(
            bridgeDomain.handle(
                .rpcUnary(reqID: "req-1", deviceID: "dev-enc", service: "aa.v3.Unauthorized", method: "x", payload: .object([:]))
            )
        )
        #expect(emittedCount.value == 1)
        bridgeDomain.resetRouteScope()
        bridgeDomain.cancelAll()
        bridgeDomain.cancelAll(includeTerminals: true)

        workspaceDomain.stopDeviceWatchers(for: "dev-enc")
        workspaceDomain.stopAllDeviceWatchers()
        workspaceDomain.stopControlWatch()
        workspaceDomain.stopSessionsList()

        await appScope.dispose()
        #expect(appScope.abortListenerCountForTest == 0)
    }
}

private final class LockedStringList: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String] = []
    func append(_ s: String) { lock.withLock { items.append(s) } }
    var values: [String] { lock.withLock { items } }
}

private final class LockedPerDeviceCounters: @unchecked Sendable {
    private let lock = NSLock()
    private var counts: [String: Int] = [:]
    func increment(_ key: String) { lock.withLock { counts[key, default: 0] += 1 } }
    func count(for key: String) -> Int { lock.withLock { counts[key] ?? 0 } }
}
