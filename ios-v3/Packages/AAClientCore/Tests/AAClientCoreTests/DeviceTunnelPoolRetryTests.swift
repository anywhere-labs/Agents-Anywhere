// Unit tests verifying P1-4:
// 1. Retrying `sendSessionMessage` across `.unavailable` reuses the exact same `client_msg_id`
//    across every attempt so Connector deduplication prevents duplicate messages.
// 2. Non-idempotent operations (`fork`, `continue_with_provider` / `run_action`, `run_command`,
//    `promote_queued`, `interact`, `create`, and non-idempotent bridge RPCs) are NOT blindly
//    re-dispatched after `.unavailable`, while still evicting dead tunnels and recovering cleanly
//    on pre-dispatch errors (`Client is closed`, `.unauthenticated`).

import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private struct UnusedTunnelIssuer: TunnelIssuer {
    func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
        throw MeshCallError(.internal, "UnusedTunnelIssuer should not be called")
    }
}

private struct RecordedUnaryCall: Sendable {
    let tunnelID: String
    let service: String
    let method: String
    let payload: JSONValue
    let options: CallOptions
}

private final class ScriptedTunnelRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var openCount = 0
    private var calls: [RecordedUnaryCall] = []
    private var outcomes: [Result<JSONValue, Error>]

    init(outcomes: [Result<JSONValue, Error>]) {
        self.outcomes = outcomes
    }

    func nextTunnelID() -> String {
        lock.withLock {
            openCount += 1
            return "mock_tun_\(openCount)"
        }
    }

    var openedTunnelCount: Int {
        lock.withLock { openCount }
    }

    var recordedCalls: [RecordedUnaryCall] {
        lock.withLock { calls }
    }

    func recordAndRespond(
        tunnelID: String,
        service: String,
        method: String,
        payload: JSONValue,
        options: CallOptions
    ) throws -> JSONValue {
        let outcome: Result<JSONValue, Error> = lock.withLock {
            calls.append(RecordedUnaryCall(
                tunnelID: tunnelID,
                service: service,
                method: method,
                payload: payload,
                options: options
            ))
            if !outcomes.isEmpty {
                return outcomes.removeFirst()
            }
            return .failure(MeshCallError(.internal, "No scripted outcome left"))
        }
        return try outcome.get()
    }
}

private final class MockMeshCallRPC: MeshCallRPC, @unchecked Sendable {
    private let tunnelID: String
    private let recorder: ScriptedTunnelRecorder
    private let defaultOptions: CallOptions

    init(tunnelID: String, recorder: ScriptedTunnelRecorder, defaultOptions: CallOptions = CallOptions()) {
        self.tunnelID = tunnelID
        self.recorder = recorder
        self.defaultOptions = defaultOptions
    }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        let merged = defaultOptions.merged(with: options)
        let encodedReq = try JSONEncoder().encode(request)
        let payloadJSON = try JSONDecoder().decode(JSONValue.self, from: encodedReq)
        let responseJSON = try recorder.recordAndRespond(
            tunnelID: tunnelID,
            service: service,
            method: method,
            payload: payloadJSON,
            options: merged
        )
        let encodedResp = try JSONEncoder().encode(responseJSON)
        return try JSONDecoder().decode(Response.self, from: encodedResp)
    }

    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        throw MeshCallError(.methodNotFound, "MockMeshCallRPC.serverStream unused")
    }

    func clientStream<Request: Encodable & Sendable, Items: AsyncSequence & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        items: Items,
        as: Response.Type,
        options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        throw MeshCallError(.methodNotFound, "MockMeshCallRPC.clientStream unused")
    }

    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        throw MeshCallError(.methodNotFound, "MockMeshCallRPC.duplex unused")
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC {
        MockMeshCallRPC(
            tunnelID: tunnelID,
            recorder: recorder,
            defaultOptions: defaultOptions.merged(with: options)
        )
    }
}

private func makeMockPool(recorder: ScriptedTunnelRecorder) -> DeviceTunnelPool {
    let secrets = MemorySecretStore()
    let clock = FakeClockService(initialNowMs: 1_750_000_000_000)
    return DeviceTunnelPool(
        ownerScope: Scope.root("test-tunnel-retry"),
        issuer: UnusedTunnelIssuer(),
        trust: TrustStore(store: secrets),
        identity: ClientIdentityStore(store: secrets),
        lanTransport: HttpServiceLanHTTPTransport(httpService: MockHttpService(), clock: clock),
        clock: clock
    ) { deviceID in
        let tunID = recorder.nextTunnelID()
        let rpc = MockMeshCallRPC(tunnelID: tunID, recorder: recorder)
        return DeviceTunnelPool.PooledTunnel(
            rpc: rpc,
            info: DeviceTunnelInfo(deviceID: deviceID, encrypted: false, tunnelID: tunID),
            expiresAt: clock.nowDate().addingTimeInterval(3600)
        )
    }
}

private func sampleSessionJSON(id: String) -> JSONValue {
    .object([
        "id": .string(id),
        "agent": .object(["id": .string("codex")]),
        "title": .string("Sample"),
        "status": .string("idle"),
        "created_at": .string("2026-12-19T10:00:00Z"),
        "updated_at": .string("2026-12-19T10:00:00Z"),
    ])
}

@Suite("DeviceTunnelPool Retry Idempotency & Duplicate Prevention (P1-4)")
struct DeviceTunnelPoolRetryTests {
    @Test("sendSessionMessage reuses the exact same client_msg_id when retrying across .unavailable")
    func sendSessionMessageReusesStableClientMsgIDOnUnavailableRetry() async throws {
        let recorder = ScriptedTunnelRecorder(outcomes: [
            .failure(MeshCallError(.unavailable, "connection reset after send")),
            .success(.object([
                "outcome": .string("started"),
                "item_id": .string("item_42"),
            ])),
        ])
        let pool = makeMockPool(recorder: recorder)

        let result = try await pool.sendSessionMessage(
            deviceID: "dev-1",
            sessionID: "codex:s1",
            parts: [.text("hello world")],
            delivery: "auto"
        )

        #expect(result.outcome == "started")
        #expect(result.itemID == "item_42")
        #expect(recorder.openedTunnelCount == 2)
        #expect(recorder.recordedCalls.count == 2)

        let firstCall = recorder.recordedCalls[0]
        let secondCall = recorder.recordedCalls[1]
        #expect(firstCall.tunnelID == "mock_tun_1")
        #expect(secondCall.tunnelID == "mock_tun_2")
        #expect(firstCall.service == AAPServiceName.sessions)
        #expect(firstCall.method == "send")
        #expect(secondCall.service == AAPServiceName.sessions)
        #expect(secondCall.method == "send")

        let firstMsgID = try #require(firstCall.payload["client_msg_id"]?.stringValue)
        let secondMsgID = try #require(secondCall.payload["client_msg_id"]?.stringValue)
        #expect(!firstMsgID.isEmpty)
        #expect(firstMsgID == secondMsgID)
    }

    @Test("createSession preserves client_request_id and initial_send.client_msg_id on pre-dispatch retry, and does not retry post-dispatch .unavailable")
    func createSessionIdempotencyAndPreDispatchOnlyGuard() async throws {
        // 1. Pre-dispatch error (`Client is closed`) retries ONCE with identical IDs.
        let preDispatchRecorder = ScriptedTunnelRecorder(outcomes: [
            .failure(MeshCallError(.unavailable, "Client is closed")),
            .success(.object([
                "session": sampleSessionJSON(id: "codex:new"),
                "initial_send": .object(["outcome": .string("started"), "item_id": .string("it_1")]),
            ])),
        ])
        let preDispatchPool = makeMockPool(recorder: preDispatchRecorder)
        let created = try await preDispatchPool.createSession(
            deviceID: "dev-1",
            agent: "codex",
            cwd: "/repo",
            initialSendParts: [.text("first turn")]
        )
        #expect(created.session.id == "codex:new")
        #expect(preDispatchRecorder.recordedCalls.count == 2)
        let reqID1 = try #require(preDispatchRecorder.recordedCalls[0].payload["client_request_id"]?.stringValue)
        let reqID2 = try #require(preDispatchRecorder.recordedCalls[1].payload["client_request_id"]?.stringValue)
        let initMsgID1 = try #require(preDispatchRecorder.recordedCalls[0].payload["initial_send"]?["client_msg_id"]?.stringValue)
        let initMsgID2 = try #require(preDispatchRecorder.recordedCalls[1].payload["initial_send"]?["client_msg_id"]?.stringValue)
        #expect(reqID1 == reqID2)
        #expect(initMsgID1 == initMsgID2)

        // 2. Post-dispatch `.unavailable` must NOT execute `create` twice, and must evict the dead tunnel.
        let postDispatchRecorder = ScriptedTunnelRecorder(outcomes: [
            .failure(MeshCallError(.unavailable, "upstream connection reset")),
        ])
        let postDispatchPool = makeMockPool(recorder: postDispatchRecorder)
        do {
            _ = try await postDispatchPool.createSession(
                deviceID: "dev-1",
                agent: "codex",
                cwd: "/repo",
                initialSendParts: [.text("do not duplicate")]
            )
            Issue.record("Expected post-dispatch .unavailable to propagate without retrying createSession")
        } catch let err as MeshCallError {
            #expect(err.code == .unavailable)
        }
        #expect(postDispatchRecorder.recordedCalls.count == 1)
        #expect(postDispatchRecorder.openedTunnelCount == 1)
        #expect(await postDispatchPool.tunnelInfo("dev-1") == nil)
    }

    @Test("Non-idempotent session operations (fork, continue_with_provider, runCommand, promoteQueued, interact) are never re-dispatched after .unavailable")
    func nonIdempotentSessionOperationsDoNotRetryAfterDispatch() async throws {
        // 1. forkSession
        do {
            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "stream dropped after dispatch")),
            ])
            let pool = makeMockPool(recorder: rec)
            await #expect(throws: MeshCallError.self) {
                _ = try await pool.forkSession(deviceID: "dev-1", sessionID: "codex:s1")
            }
            #expect(rec.recordedCalls.count == 1)
            #expect(rec.recordedCalls[0].method == "fork")
            #expect(await pool.tunnelInfo("dev-1") == nil)
        }

        // 2. runSessionAction (`continue_with_provider`)
        do {
            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "transport reset")),
            ])
            let pool = makeMockPool(recorder: rec)
            await #expect(throws: MeshCallError.self) {
                _ = try await pool.runSessionAction(
                    deviceID: "dev-1",
                    sessionID: "codex:s1",
                    actionID: "continue_with_provider",
                    input: "openai"
                )
            }
            #expect(rec.recordedCalls.count == 1)
            #expect(rec.recordedCalls[0].method == "run_action")
            #expect(await pool.tunnelInfo("dev-1") == nil)
        }

        // 3. runSessionCommand (`/compact`)
        do {
            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "EOF")),
            ])
            let pool = makeMockPool(recorder: rec)
            await #expect(throws: MeshCallError.self) {
                _ = try await pool.runSessionCommand(
                    deviceID: "dev-1",
                    sessionID: "codex:s1",
                    commandID: "compact"
                )
            }
            #expect(rec.recordedCalls.count == 1)
            #expect(rec.recordedCalls[0].method == "run_command")
        }

        // 4. promoteQueuedMessage
        do {
            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "network lost")),
            ])
            let pool = makeMockPool(recorder: rec)
            await #expect(throws: MeshCallError.self) {
                _ = try await pool.promoteQueuedMessage(
                    deviceID: "dev-1",
                    sessionID: "codex:s1",
                    queueID: "q_1",
                    mode: "steer"
                )
            }
            #expect(rec.recordedCalls.count == 1)
            #expect(rec.recordedCalls[0].method == "promote_queued")
        }

        // 5. interactSession
        do {
            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "router disconnected")),
            ])
            let pool = makeMockPool(recorder: rec)
            await #expect(throws: MeshCallError.self) {
                _ = try await pool.interactSession(
                    deviceID: "dev-1",
                    sessionID: "codex:s1",
                    interactionID: "int_1",
                    actionID: "approve"
                )
            }
            #expect(rec.recordedCalls.count == 1)
            #expect(rec.recordedCalls[0].method == "interact")
        }

        // 6. interruptSession (session-ID-only interrupt must NEVER retry after dispatch, or it can kill a queued next turn)
        do {
            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "connection reset after interrupt")),
            ])
            let pool = makeMockPool(recorder: rec)
            await #expect(throws: MeshCallError.self) {
                try await pool.interruptSession(
                    deviceID: "dev-1",
                    sessionID: "codex:s1"
                )
            }
            #expect(rec.recordedCalls.count == 1)
            #expect(rec.recordedCalls[0].method == "interrupt")
            #expect(rec.recordedCalls[0].options.idempotent == false)
            #expect(await pool.tunnelInfo("dev-1") == nil)
        }

        // 7. Pre-dispatch error (`Client is closed`) STILL recovers cleanly on a fresh tunnel for interruptSession & forkSession.
        do {
            let interruptRec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "Client is closed")),
                .success(.object(["ok": .bool(true)])),
            ])
            let interruptPool = makeMockPool(recorder: interruptRec)
            try await interruptPool.interruptSession(deviceID: "dev-1", sessionID: "codex:s1")
            #expect(interruptRec.recordedCalls.count == 2)
            #expect(interruptRec.openedTunnelCount == 2)
            #expect(interruptRec.recordedCalls[0].options.idempotent == false)
            #expect(interruptRec.recordedCalls[1].options.idempotent == false)

            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "Client is closed")),
                .success(.object(["session": sampleSessionJSON(id: "codex:forked")])),
            ])
            let pool = makeMockPool(recorder: rec)
            let forked = try await pool.forkSession(deviceID: "dev-1", sessionID: "codex:s1")
            #expect(forked.id == "codex:forked")
            #expect(rec.recordedCalls.count == 2)
            #expect(rec.openedTunnelCount == 2)
        }
    }

    @Test("invokeWhitelistedUnary enforces DeviceBusinessServices.isPostDispatchRetrySafe policy")
    func whitelistedUnaryRespectsPostDispatchRetrySafety() async throws {
        // Non-idempotent bridge RPCs (`fork`, `interrupt`, `send` without `client_msg_id`, `Terminals/exec`) do NOT retry on `.unavailable`.
        for (service, method, payload) in [
            ("aap.v1.Sessions", "fork", JSONValue.object(["session_id": .string("s1")])),
            ("aap.v1.Sessions", "interrupt", JSONValue.object(["session_id": .string("s1")])),
            ("aap.v1.Sessions", "send", JSONValue.object(["session_id": .string("s1"), "parts": .array([])])),
            ("aa.v3.Terminals", "exec", JSONValue.object(["command": .string("rm -rf /tmp/foo")])),
            ("aa.v3.Device", "fs_mkdir", JSONValue.object(["dir_path": .string("/tmp/new")])),
        ] {
            #expect(!DeviceBusinessServices.isPostDispatchRetrySafe(service: service, method: method, payload: payload))
            let rec = ScriptedTunnelRecorder(outcomes: [
                .failure(MeshCallError(.unavailable, "post-dispatch drop")),
            ])
            let pool = makeMockPool(recorder: rec)
            await #expect(throws: MeshCallError.self) {
                _ = try await pool.invokeWhitelistedUnary(
                    deviceID: "dev-1",
                    service: service,
                    method: method,
                    payload: payload
                )
            }
            #expect(rec.recordedCalls.count == 1, "Expected \(service)/\(method) to execute once on .unavailable")
        }

        // `aap.v1.Sessions/send` WITH a non-empty `client_msg_id` IS retry-safe and forwards the exact same payload.
        let sendPayload: JSONValue = .object([
            "session_id": .string("s1"),
            "client_msg_id": .string("msg_fixed_123"),
            "parts": .array([.object(["type": .string("text"), "text": .string("hi")])]),
        ])
        #expect(DeviceBusinessServices.isPostDispatchRetrySafe(service: "aap.v1.Sessions", method: "send", payload: sendPayload))
        let rec = ScriptedTunnelRecorder(outcomes: [
            .failure(MeshCallError(.unavailable, "socket reset")),
            .success(.object(["outcome": .string("started"), "item_id": .string("i1")])),
        ])
        let pool = makeMockPool(recorder: rec)
        let res = try await pool.invokeWhitelistedUnary(
            deviceID: "dev-1",
            service: "aap.v1.Sessions",
            method: "send",
            payload: sendPayload
        )
        #expect(res["item_id"]?.stringValue == "i1")
        #expect(rec.recordedCalls.count == 2)
        #expect(rec.recordedCalls[0].payload["client_msg_id"] == .string("msg_fixed_123"))
        #expect(rec.recordedCalls[1].payload["client_msg_id"] == .string("msg_fixed_123"))
    }
}
