import Foundation
import MeshCall
import Testing
@testable import AAClientCore

// MARK: - Golden Vectors JSON Decoding

private struct LanTunnelProofVectorsFile: Decodable {
    let version: Int
    let domainSeparator: String
    let vectors: [LanTunnelProofVector]

    enum CodingKeys: String, CodingKey {
        case version
        case domainSeparator = "domain_separator"
        case vectors
    }
}

private struct LanTunnelProofVector: Decodable {
    let name: String
    let hostPrivateKey: String
    let hostPublicKey: String
    let clientPrivateKey: String
    let clientPublicKey: String
    let deviceID: String
    let timestampMs: Int64
    let nonce: String
    let expectedSharedSecret: String
    let expectedProof: String

    enum CodingKeys: String, CodingKey {
        case name
        case hostPrivateKey = "host_private_key"
        case hostPublicKey = "host_public_key"
        case clientPrivateKey = "client_private_key"
        case clientPublicKey = "client_public_key"
        case deviceID = "device_id"
        case timestampMs = "timestamp_ms"
        case nonce
        case expectedSharedSecret = "expected_shared_secret"
        case expectedProof = "expected_proof"
    }
}

// MARK: - Test Transport & Fake MeshCallRPC

private final class MockLanHTTPTransport: LanHTTPTransport, @unchecked Sendable {
    typealias Handler = @Sendable (String, Int, String, String, Data?, Int) async throws -> LanHTTPResponse
    private let handler: Handler
    private let lock = NSLock()
    private var recordedRequests: [(host: String, port: Int, method: String, path: String, body: Data?)] = []

    init(handler: @escaping Handler) {
        self.handler = handler
    }

    var requests: [(host: String, port: Int, method: String, path: String, body: Data?)] {
        lock.withLock { recordedRequests }
    }

    func send(
        host: String,
        port: Int,
        method: String,
        path: String,
        body: Data?,
        timeoutMs: Int
    ) async throws -> LanHTTPResponse {
        lock.withLock {
            recordedRequests.append((host, port, method, path, body))
        }
        return try await handler(host, port, method, path, body, timeoutMs)
    }
}

private final class RecordingRelayHostRPC: MeshCallRPC, @unchecked Sendable {
    struct UnaryCall: Sendable {
        let service: String
        let method: String
        let payload: JSONValue
        let instance: String?
    }

    private let lock = NSLock()
    private var recorded: [UnaryCall] = []
    private let unaryResponder: @Sendable (String, String, JSONValue) throws -> JSONValue

    init(unaryResponder: @escaping @Sendable (String, String, JSONValue) throws -> JSONValue) {
        self.unaryResponder = unaryResponder
    }

    var calls: [UnaryCall] {
        lock.withLock { recorded }
    }

    func unary<Request: Encodable & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response {
        let payload = try JSONValue(encoding: request)
        lock.withLock {
            recorded.append(UnaryCall(service: service, method: method, payload: payload, instance: options.instance))
        }
        let out = try unaryResponder(service, method, payload)
        return try out.decode(as: responseType)
    }

    func serverStream<Request: Encodable & Sendable, Item: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        of itemType: Item.Type,
        options: CallOptions
    ) async throws -> ServerStream<Item> {
        throw MeshCallError(.methodNotFound, "mock")
    }

    func clientStream<Request: Encodable & Sendable, Items: AsyncSequence & Sendable, Response: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        items: Items,
        as responseType: Response.Type,
        options: CallOptions
    ) async throws -> Response where Items.Element: Encodable & Sendable {
        throw MeshCallError(.methodNotFound, "mock")
    }

    func duplex<Request: Encodable & Sendable, Input: Encodable & Sendable, Output: Decodable & Sendable>(
        _ service: String,
        _ method: String,
        _ request: Request,
        input: Input.Type,
        output: Output.Type,
        options: DuplexCallOptions
    ) async throws -> DuplexCall<Input, Output> {
        throw MeshCallError(.methodNotFound, "mock")
    }

    func withCallOptions(_ options: CallOptions) -> any MeshCallRPC { self }
}

// MARK: - Suite

@Suite("LAN Mode, Golden Proof Vectors, Probing, Anti-Detour & 1-Hop Relay")
struct LanModeTests {

    @Test("Matches contracts/aa-v3/lan-tunnel-proof-vectors.json byte-for-byte")
    func tunnelProofGoldenVectors() throws {
        // Locate contracts/aa-v3/lan-tunnel-proof-vectors.json relative to this test file.
        let thisFile = URL(fileURLWithPath: #filePath)
        // Tests/AAClientCoreTests/LanModeTests.swift -> repo root is 5 levels up
        let repoRoot = thisFile
            .deletingLastPathComponent() // AAClientCoreTests
            .deletingLastPathComponent() // Tests
            .deletingLastPathComponent() // AAClientCore
            .deletingLastPathComponent() // Packages
            .deletingLastPathComponent() // ios-v3
            .deletingLastPathComponent() // repo root
        let vectorURL = repoRoot.appendingPathComponent("contracts/aa-v3/lan-tunnel-proof-vectors.json")
        let data = try Data(contentsOf: vectorURL)
        let file = try JSONDecoder().decode(LanTunnelProofVectorsFile.self, from: data)
        #expect(file.version == 1)
        #expect(!file.vectors.isEmpty)

        for v in file.vectors {
            let sharedClient = try LanCrypto.deriveTunnelSharedSecret(
                privateKeyBase64URL: v.clientPrivateKey,
                peerPublicKeyBase64URL: v.hostPublicKey
            )
            let sharedHost = try LanCrypto.deriveTunnelSharedSecret(
                privateKeyBase64URL: v.hostPrivateKey,
                peerPublicKeyBase64URL: v.clientPublicKey
            )
            #expect(Base64URL.encode(sharedClient) == v.expectedSharedSecret)
            #expect(Base64URL.encode(sharedHost) == v.expectedSharedSecret)

            let proofFromClient = try LanCrypto.computeTunnelProof(
                privateKeyBase64URL: v.clientPrivateKey,
                peerPublicKeyBase64URL: v.hostPublicKey,
                deviceID: v.deviceID,
                clientPubKeyBase64URL: v.clientPublicKey,
                timestampMs: v.timestampMs,
                nonce: v.nonce
            )
            #expect(proofFromClient == v.expectedProof)

            let verifiedByHost = LanCrypto.verifyTunnelProof(
                privateKeyBase64URL: v.hostPrivateKey,
                peerPublicKeyBase64URL: v.clientPublicKey,
                deviceID: v.deviceID,
                clientPubKeyBase64URL: v.clientPublicKey,
                timestampMs: v.timestampMs,
                nonce: v.nonce,
                proof: proofFromClient
            )
            #expect(verifiedByHost == true)

            let tampered = LanCrypto.verifyTunnelProof(
                privateKeyBase64URL: v.hostPrivateKey,
                peerPublicKeyBase64URL: v.clientPublicKey,
                deviceID: v.deviceID,
                clientPubKeyBase64URL: v.clientPublicKey,
                timestampMs: v.timestampMs + 1,
                nonce: v.nonce,
                proof: proofFromClient
            )
            #expect(tampered == false)
        }
    }

    @Test("Parses and round-trips aa-lan://v1 URIs and manual endpoint formats")
    func pairingURIAndEndpointParsing() {
        let hostPub = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo"
        let payload = LanPairingURIPayload(
            deviceID: "550e8400-e29b-41d4-a716-446655440000",
            e2ePublicKey: hostPub,
            port: 17420,
            endpoints: [
                LanEndpointSpec(host: "192.168.1.42", port: 17420, kind: "lan"),
                LanEndpointSpec(host: "100.88.1.9", port: 17421, kind: "vpn"),
                LanEndpointSpec(host: "fd7a:115c:a1e0::1", port: 17420, kind: "vpn"),
                LanEndpointSpec(host: "mac.local", port: 17420, kind: "mdns"),
            ],
            deviceName: "工作室 Mac",
            deviceColor: "emerald",
            pairToken: "tok_1234567890abcdef"
        )

        let uri = LanCrypto.encodePairingURI(payload)
        #expect(uri.hasPrefix("aa-lan://v1?"))

        let parsed = LanCrypto.parsePairingURI(uri)
        #expect(parsed != nil)
        #expect(parsed?.deviceID == payload.deviceID)
        #expect(parsed?.e2ePublicKey == hostPub)
        #expect(parsed?.port == 17420)
        #expect(parsed?.deviceName == "工作室 Mac")
        #expect(parsed?.deviceColor == "emerald")
        #expect(parsed?.pairToken == "tok_1234567890abcdef")
        #expect(parsed?.endpoints.count == 4)
        #expect(parsed?.endpoints[0].host == "192.168.1.42")
        #expect(parsed?.endpoints[0].port == 17420)
        #expect(parsed?.endpoints[1].host == "100.88.1.9")
        #expect(parsed?.endpoints[1].port == 17421)
        #expect(parsed?.endpoints[1].kind == "vpn")
        #expect(parsed?.endpoints[2].host == "fd7a:115c:a1e0::1")
        #expect(parsed?.endpoints[3].kind == "mdns")

        // Reject invalid versions / short keys / empty hosts
        #expect(LanCrypto.parsePairingURI("aa-lan://v2?id=1&pk=\(hostPub)&p=17420&h=192.168.1.1") == nil)
        #expect(LanCrypto.parsePairingURI("aa-lan://v1?id=1&pk=short&p=17420&h=192.168.1.1") == nil)
        #expect(LanCrypto.parsePairingURI("aa-lan://v1?id=1&pk=\(hostPub)&p=17420&h=") == nil)

        // Manual endpoint string formats
        let ep1 = LanCrypto.parseEndpointString("192.168.1.42")
        #expect(ep1?.host == "192.168.1.42" && ep1?.port == 17420)
        let ep2 = LanCrypto.parseEndpointString("http://100.88.1.9:18000/lan/hello")
        #expect(ep2?.host == "100.88.1.9" && ep2?.port == 18000)
        let ep3 = LanCrypto.parseEndpointString("[fd7a::1]:17425")
        #expect(ep3?.host == "fd7a::1" && ep3?.port == 17425)
        let ep4 = LanCrypto.parseEndpointString("fd7a::2")
        #expect(ep4?.host == "fd7a::2" && ep4?.port == 17420)
        #expect(LanCrypto.formatEndpointHostPort(host: "fd7a::1", port: 17420) == "[fd7a::1]:17420")
        #expect(LanCrypto.formatWSMeshURL(host: "100.88.1.9", port: 17420) == "ws://100.88.1.9:17420/mesh")
    }

    @Test("Happy Eyeballs prober rejects mismatched host identity and elects verified VPN backup")
    func happyEyeballsProbingAndIdentityGuard() async throws {
        let expectedID = "lan-host-a"
        let expectedPub = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo"
        let wrongPub = "3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08"

        let wrongHello = LanHelloPayload(
            deviceID: "stranger-host",
            deviceName: "Stranger",
            platform: "darwin",
            connectorVersion: "3.0.0-beta.8",
            e2ePublicKey: wrongPub,
            endpoints: [LanEndpointSpec(host: "192.168.1.42", port: 17420, kind: "lan")],
            serverTimeMs: 1_797_334_000_000
        )
        let rightHello = LanHelloPayload(
            deviceID: expectedID,
            deviceName: "Workstation",
            deviceColor: "emerald",
            platform: "linux",
            connectorVersion: "3.0.0-beta.8",
            e2ePublicKey: expectedPub,
            endpoints: [LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn")],
            serverTimeMs: 1_797_334_000_000
        )
        let wrongData = try JSONEncoder().encode(wrongHello)
        let rightData = try JSONEncoder().encode(rightHello)

        let transport = MockLanHTTPTransport { host, _, _, _, _, _ in
            if host == "192.168.1.42" {
                return LanHTTPResponse(statusCode: 200, data: wrongData, latencyMs: 5)
            }
            if host == "100.88.1.9" {
                try? await Task.sleep(for: .milliseconds(25))
                return LanHTTPResponse(statusCode: 200, data: rightData, latencyMs: 25)
            }
            throw LanError(.unreachable, "unreachable")
        }

        let prober = LanEndpointProber(transport: transport, clock: FakeClockService())
        let endpoints = [
            LanEndpointSpec(host: "192.168.1.42", port: 17420, kind: "lan"),
            LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn"),
        ]

        // Automatic mode: rejects stranger on 192.168.1.42 and elects verified VPN host 100.88.1.9
        let result = await prober.probe(
            endpoints: endpoints,
            options: LanProbeOptions(
                lastGoodEndpoint: "192.168.1.42:17420",
                expectedDeviceID: expectedID,
                expectedE2EPublicKey: expectedPub,
                staggerMs: 80
            )
        )
        guard case .matched(let match) = result else {
            Issue.record("Expected VPN backup to win after LAN IP reassignment mismatch")
            return
        }
        #expect(match.endpointKey == "100.88.1.9:17420")
        #expect(match.hello.deviceID == expectedID)

        // Pinned mode: probes ONLY pinned endpoint and refuses fallback even when VPN backup is reachable
        let pinnedResult = await prober.probe(
            endpoints: endpoints,
            options: LanProbeOptions(
                pinnedEndpoint: "192.168.1.42:17420",
                expectedDeviceID: expectedID,
                expectedE2EPublicKey: expectedPub
            )
        )
        guard case .failed(let code, _, let mismatch) = pinnedResult else {
            Issue.record("Expected pinned mismatched endpoint to fail without falling back")
            return
        }
        #expect(code == .deviceIDMismatch)
        #expect(mismatch == true)
    }

    @Test("POST /lan/tunnel/open auto-calibrates clock skew on 401 timestamp_skew and retries once")
    func tunnelOpenClockSkewRetry() async throws {
        let hostPriv = "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo"
        let hostPub = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo"
        let clientPriv = "XasIfmJKikt54X-Lg4AO5m87sSkmGLb9HC-LJ_-I4Os"
        let clientPub = "3p7bfXt9wbTTW2HC7OQ1Nz-DQ8hbeGdNrfx-FG-IK08"
        let deviceID = "550e8400-e29b-41d4-a716-446655440000"
        let serverNowMs: Int64 = 1_797_334_000_000
        let skewedClientNowMs: Int64 = serverNowMs - 900_000 // 15 minutes behind

        let transport = MockLanHTTPTransport { _, _, _, path, body, _ in
            #expect(path == "/lan/tunnel/open")
            let json = try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any]
            let ts = (json?["timestamp_ms"] as? NSNumber)?.int64Value ?? 0
            let nonce = json?["nonce"] as? String ?? ""
            let proof = json?["proof"] as? String ?? ""

            if abs(serverNowMs - ts) > 300_000 {
                let errBody = try JSONSerialization.data(withJSONObject: [
                    "error": "timestamp_skew",
                    "server_time_ms": serverNowMs,
                ])
                return LanHTTPResponse(statusCode: 401, data: errBody, latencyMs: 4)
            }

            let ok = LanCrypto.verifyTunnelProof(
                privateKeyBase64URL: hostPriv,
                peerPublicKeyBase64URL: clientPub,
                deviceID: deviceID,
                clientPubKeyBase64URL: clientPub,
                timestampMs: ts,
                nonce: nonce,
                proof: proof
            )
            #expect(ok == true)
            let resp = try JSONSerialization.data(withJSONObject: [
                "tunnel_id": "tun_lan_1",
                "credential": "mtun_e2e.sealed_token",
                "device_id": deviceID,
                "e2e_public_key": hostPub,
                "ws_path": "/mesh",
                "expires_at": "2026-12-16T00:00:00Z",
                "endpoints": [],
            ])
            return LanHTTPResponse(statusCode: 200, data: resp, latencyMs: 6)
        }

        let client = LanHTTPClient(transport: transport, clock: FakeClockService())
        let (opened, offset) = try await client.openTunnel(
            endpoint: LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn"),
            deviceID: deviceID,
            hostE2EPublicKey: hostPub,
            clientPrivateKey: clientPriv,
            clientPublicKey: clientPub,
            nowMsProvider: { skewedClientNowMs }
        )

        #expect(opened.tunnelID == "tun_lan_1")
        #expect(opened.credential == "mtun_e2e.sealed_token")
        #expect(offset == 900_000)
        #expect(transport.requests.count == 2)
    }

    @Test("Anti-Detour blocks adding already-known devices and filters relayed duplicates")
    func antiDetourRules() {
        let cloudDevice = ListDevicesResponseDeviceRecord(
            id: "cloud-uuid-1",
            name: "Office Mac",
            color: nil,
            platform: "darwin",
            connectorVersion: "3.0.0-beta.8",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-15T00:00:00Z",
            lastSeenAt: "2026-12-15T00:00:00Z"
        )
        let directLan = LanDirectDeviceRecord(
            deviceID: "lan-host-a",
            cloudDeviceID: "cloud-uuid-a",
            name: "Jump Host A",
            platform: "linux",
            e2ePublicKey: "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo",
            endpoints: [LanEndpointSpec(host: "192.168.1.10", port: 17420, kind: "lan")]
        )

        let knownIDs = LanAntiDetour.firstLevelKnownIDs(
            cloudDevices: [cloudDevice],
            directLanDevices: [directLan]
        )

        // Direct match on cloud device ID via cloud_device_id -> blocked!
        #expect(
            LanAntiDetour.checkCanAdd(deviceID: "lan-office-mac", cloudDeviceID: "cloud-uuid-1", existingKnownIDs: knownIDs)
                == .blockedAlreadyInList(matchedID: "cloud-uuid-1")
        )
        // Direct match on already-added LAN device ID -> blocked!
        #expect(
            LanAntiDetour.checkCanAdd(deviceID: "lan-host-a", cloudDeviceID: nil, existingKnownIDs: knownIDs)
                == .blockedAlreadyInList(matchedID: "lan-host-a")
        )
        // Fresh device -> allowed!
        #expect(
            LanAntiDetour.checkCanAdd(deviceID: "lan-host-b", cloudDeviceID: "cloud-uuid-b", existingKnownIDs: knownIDs)
                == .allowed
        )

        // Filter 1-hop relayed peers: drop cloud duplicate, drop direct LAN duplicate, dedupe duplicate across hosts
        let peers = [
            LanRelayedPeerInfo(
                peerDeviceID: "lan-office-mac",
                cloudDeviceID: "cloud-uuid-1",
                name: "Office Mac",
                status: "online",
                relayHostDeviceID: "lan-host-a",
                relayHostName: "Jump Host A"
            ),
            LanRelayedPeerInfo(
                peerDeviceID: "lan-host-a",
                cloudDeviceID: nil,
                name: "Jump Host A",
                status: "online",
                relayHostDeviceID: "lan-host-x",
                relayHostName: "Jump Host X"
            ),
            LanRelayedPeerInfo(
                peerDeviceID: "lan-gpu-b",
                cloudDeviceID: "cloud-gpu-b",
                name: "GPU Box B",
                deviceColor: "blue",
                platform: "linux",
                status: "online",
                relayHostDeviceID: "lan-host-a",
                relayHostName: "Jump Host A"
            ),
            LanRelayedPeerInfo(
                peerDeviceID: "lan-gpu-b",
                cloudDeviceID: "cloud-gpu-b",
                name: "GPU Box B",
                status: "online",
                relayHostDeviceID: "lan-host-x",
                relayHostName: "Jump Host X"
            ),
        ]
        let filtered = LanAntiDetour.filterRelayedPeers(peers, firstLevelKnownIDs: knownIDs)
        #expect(filtered.count == 1)
        #expect(filtered.first?.peerDeviceID == "lan-gpu-b")
        #expect(filtered.first?.relayHostDeviceID == "lan-host-a")
    }

    @Test("LanPairingCoordinator completes QR pair_token flow and manual Commit-Reveal SAS flow")
    func pairingFlowsAndAntiDetour() async throws {
        let hostPub = "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo"
        let nonceD = Base64URL.encode(Data(repeating: 0x42, count: 32))
        let hello = LanHelloPayload(
            deviceID: "lan-dev-new",
            cloudDeviceID: "cloud-new-1",
            deviceName: "GPU Box",
            deviceColor: "blue",
            platform: "linux",
            connectorVersion: "3.0.0-beta.8",
            e2ePublicKey: hostPub,
            endpoints: [LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn")],
            serverTimeMs: 1_797_334_000_000
        )
        let helloData = try JSONEncoder().encode(hello)

        // 1) QR pair_token flow
        let qrTransport = MockLanHTTPTransport { _, _, _, path, body, _ in
            if path == "/lan/hello" {
                return LanHTTPResponse(statusCode: 200, data: helloData, latencyMs: 3)
            }
            if path == "/lan/pair/start" {
                let obj = try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any]
                #expect(obj?["pair_token"] as? String == "tok_secret_123456")
                let resp = try JSONSerialization.data(withJSONObject: [
                    "pairing_id": obj?["pairing_id"] as? String ?? "",
                    "device_id": hello.deviceID,
                    "e2e_public_key": hostPub,
                    "status": "approved",
                    "expires_at": "2026-12-16T00:00:00Z",
                ])
                return LanHTTPResponse(statusCode: 200, data: resp, latencyMs: 4)
            }
            throw LanError(.httpError, "unexpected path \(path)")
        }

        let secrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: secrets)
        let trust = TrustStore(store: secrets)
        let lanStore = LanDeviceStore(store: secrets)
        let coordinator = LanPairingCoordinator(
            transport: qrTransport,
            clock: FakeClockService(),
            identity: identity,
            trust: trust,
            lanStore: lanStore
        )

        let qrURI = LanCrypto.encodePairingURI(LanPairingURIPayload(
            deviceID: hello.deviceID,
            e2ePublicKey: hostPub,
            port: 17420,
            endpoints: [LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn")],
            deviceName: "GPU Box",
            deviceColor: "blue",
            pairToken: "tok_secret_123456"
        ))

        // Anti-detour blocks when cloud_device_id is already in list
        do {
            _ = try await coordinator.startPairing(
                uri: qrURI,
                clientLabel: "iPhone",
                existingFirstLevelDeviceIDs: ["cloud-new-1"]
            )
            Issue.record("Expected anti-detour error")
        } catch let err as LanError {
            #expect(err.code == .deviceAlreadyInList)
        }

        // Fresh pairing succeeds immediately and pins both TrustStore and LanDeviceStore
        let qrOutcome = try await coordinator.startPairing(
            uri: qrURI,
            clientLabel: "iPhone",
            existingFirstLevelDeviceIDs: []
        )
        guard case .pairedImmediately(let saved, _) = qrOutcome else {
            Issue.record("Expected immediate QR token pairing")
            return
        }
        #expect(saved.deviceID == "lan-dev-new")
        #expect(trust.record(for: "lan-dev-new")?.devicePub == hostPub)
        #expect(lanStore.device(for: "lan-dev-new")?.lastGoodEndpoint == "100.88.1.9:17420")

        // 2) Manual Commit-Reveal 8-char SAS flow
        let sasSecrets = MemorySecretStore()
        let sasIdentity = ClientIdentityStore(store: sasSecrets)
        let sasTrust = TrustStore(store: sasSecrets)
        let sasLanStore = LanDeviceStore(store: sasSecrets)

        final class PhaseBox: @unchecked Sendable {
            private let lock = NSLock()
            var revealed = false
            var statusCalls = 0
        }
        let phaseBox = PhaseBox()

        let sasTransport = MockLanHTTPTransport { _, _, _, path, body, _ in
            let obj = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            switch path {
            case "/lan/hello":
                return LanHTTPResponse(statusCode: 200, data: helloData, latencyMs: 2)
            case "/lan/pair/start":
                #expect((obj?["commit"] as? String)?.isEmpty == false)
                let resp = try JSONSerialization.data(withJSONObject: [
                    "pairing_id": obj?["pairing_id"] as? String ?? "",
                    "device_id": hello.deviceID,
                    "status": "awaiting_allow",
                    "expires_at": "2026-12-16T00:00:00Z",
                ])
                return LanHTTPResponse(statusCode: 200, data: resp, latencyMs: 2)
            case "/lan/pair/status":
                phaseBox.statusCalls += 1
                let st = phaseBox.revealed ? "approved" : "pending_reveal"
                let resp = try JSONSerialization.data(withJSONObject: [
                    "pairing_id": obj?["pairing_id"] as? String ?? "",
                    "device_id": hello.deviceID,
                    "status": st,
                    "expires_at": "2026-12-16T00:00:00Z",
                    "d_pub": hostPub,
                    "nonce_d": nonceD,
                ])
                return LanHTTPResponse(statusCode: 200, data: resp, latencyMs: 2)
            case "/lan/pair/reveal":
                phaseBox.revealed = true
                let resp = try JSONSerialization.data(withJSONObject: [
                    "pairing_id": obj?["pairing_id"] as? String ?? "",
                    "device_id": hello.deviceID,
                    "status": "awaiting_approval",
                    "expires_at": "2026-12-16T00:00:00Z",
                ])
                return LanHTTPResponse(statusCode: 200, data: resp, latencyMs: 2)
            default:
                throw LanError(.httpError, "unexpected path \(path)")
            }
        }

        let sasCoordinator = LanPairingCoordinator(
            transport: sasTransport,
            clock: FakeClockService(),
            identity: sasIdentity,
            trust: sasTrust,
            lanStore: sasLanStore
        )
        let sasOutcome = try await sasCoordinator.startPairing(
            manualEndpoints: [LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "custom")],
            clientLabel: "iPhone",
            existingFirstLevelDeviceIDs: [],
            pollInterval: .zero
        )
        guard case .awaitingSASConfirmation(let challenge) = sasOutcome else {
            Issue.record("Expected SAS challenge")
            return
        }
        #expect(challenge.sasCode.count == 9 && challenge.sasCode.contains("-"))
        #expect(sasTrust.record(for: hello.deviceID) == nil) // Never pinned before confirmation!

        let confirmed = try await sasCoordinator.confirmSASAndPersist(challenge, pollInterval: .zero)
        #expect(confirmed.deviceID == hello.deviceID)
        #expect(sasTrust.record(for: hello.deviceID)?.devicePub == hostPub)
        #expect(sasLanStore.device(for: hello.deviceID) != nil)
    }

    @Test("LanRelayedMeshCallRPC forwards business unary RPCs via host A and hard-blocks chained relay / cloud scope")
    func relayedRPCForwardingAndHopLimit() async throws {
        let hostRPC = RecordingRelayHostRPC { service, method, payload in
            #expect(service == "aa.v3.Device")
            #expect(method == "lan_relay_unary")
            #expect(payload["peer_device_id"]?.stringValue == "peer-b")
            #expect(payload["service"]?.stringValue == "aa.v3.Device")
            #expect(payload["method"]?.stringValue == "list_projects")
            return .object([
                "payload": .object([
                    "projects": .array([]),
                ]),
            ])
        }

        let relayed = LanRelayedMeshCallRPC(
            hostDeviceID: "host-a",
            hostDeviceName: "Jump A",
            peerDeviceID: "peer-b"
        ) { hostRPC }

        // Allowed business call succeeds transparently via DeviceClient
        let client = DeviceClient(relayed, instance: "peer-b")
        let projects = try await client.listProjects(includeArchived: true)
        #expect(projects.projects.isEmpty)
        #expect(hostRPC.calls.count == 1)
        #expect(hostRPC.calls[0].instance == "host-a")

        // Chained 2nd-hop relay MUST be blocked locally with `lan_relay_hop_limit`
        do {
            _ = try await client.lanListPeers()
            Issue.record("Expected lan_list_peers to be blocked on relayed peer")
        } catch let mc as MeshCallError {
            #expect(mc.code == .permissionDenied)
            #expect(mc.reason == LanErrorCode.relayHopLimit.rawValue)
        }
        do {
            _ = try await client.lanSetPeerRelay(peerDeviceID: "peer-c", allowRelay: true)
            Issue.record("Expected lan_set_peer_relay to be blocked on relayed peer")
        } catch let mc as MeshCallError {
            #expect(mc.code == .permissionDenied)
            #expect(mc.reason == LanErrorCode.relayHopLimit.rawValue)
        }

        // Cloud Drive / Admin methods MUST be blocked locally with `lan_scope_forbidden`
        do {
            _ = try await client.fetchDriveFile(downloadURL: "https://example.com/a", filename: "a.bin")
            Issue.record("Expected fetch_drive_file to be blocked on relayed peer")
        } catch let mc as MeshCallError {
            #expect(mc.code == .permissionDenied)
            #expect(mc.reason == LanErrorCode.lanScopeForbidden.rawValue)
        }

        do {
            try LanRelayPolicy.validateTarget(service: "aa.v3.LocalAdmin", method: "lan_status")
            Issue.record("Expected LocalAdmin to be blocked")
        } catch let mc as MeshCallError {
            #expect(mc.reason == LanErrorCode.lanScopeForbidden.rawValue)
        }
    }

    @Test("LanDeviceStore persists endpoints, pinning, and custom endpoint retention")
    func lanDeviceStoreOperations() throws {
        let store = LanDeviceStore(store: MemorySecretStore())
        let initial = LanDirectDeviceRecord(
            deviceID: "dev-1",
            cloudDeviceID: nil,
            name: "Mac mini",
            color: "emerald",
            platform: "darwin",
            e2ePublicKey: "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo",
            endpoints: [
                LanEndpointSpec(host: "my.vpn.home", port: 17420, kind: "custom"),
                LanEndpointSpec(host: "192.168.1.50", port: 17420, kind: "lan"),
            ]
        )
        try store.upsert(initial)
        let updated = store.recordSuccessfulConnection(
            deviceID: "dev-1",
            winningEndpoint: LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn"),
            discoveredEndpoints: [LanEndpointSpec(host: "192.168.1.99", port: 17420, kind: "lan")],
            cloudDeviceID: "cloud-1",
            name: "Studio Mac",
            color: "blue",
            updateColor: true,
            nowISO: "2026-12-16T00:00:00Z"
        )
        #expect(updated?.name == "Studio Mac")
        #expect(updated?.color == "blue")
        #expect(updated?.cloudDeviceID == "cloud-1")
        #expect(updated?.lastGoodEndpoint == "100.88.1.9:17420")
        // Custom endpoint MUST remain preserved after refreshing discovered endpoints
        #expect(updated?.endpoints.contains(where: { $0.host == "my.vpn.home" && $0.kind == "custom" }) == true)
        #expect(updated?.endpoints.contains(where: { $0.host == "100.88.1.9" }) == true)

        let pinned = store.setPinnedEndpoint(deviceID: "dev-1", endpointKey: "100.88.1.9:17420")
        #expect(pinned?.pinnedEndpoint == "100.88.1.9:17420")

        #expect(try store.remove(deviceID: "dev-1") == true)
        #expect(store.device(for: "dev-1") == nil)
    }

    @Test("Cloud-account 1-hop relay anti-detour, allow_relay filtering, and unsupported fallback classification")
    func cloudRelayFilteringAndBackwardCompatibility() {
        // Older <= beta.8 Connector and forbidden policy surfaces degrade silently; real transport errors do not.
        #expect(DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(.methodNotFound, "unknown unary method")))
        #expect(DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(ErrorCode("unimplemented"), "not implemented")))
        #expect(DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(ErrorCode("not_found"), "not found")))
        #expect(DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(.permissionDenied, "denied", details: ["reason": .string("collaborator_forbidden")])))
        #expect(DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(.permissionDenied, "denied", details: ["reason": .string("lan_scope_forbidden")])))
        #expect(DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(.permissionDenied, "denied", details: ["reason": .string("lan_relay_hop_limit")])))
        #expect(!DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(.unavailable, "tunnel disconnected")))
        #expect(!DeviceTunnelPool.isUnsupportedLanPeersError(MeshCallError(.deadlineExceeded, "timed out")))

        // Anti-detour drops peers already in cloud list (by peer_device_id or cloud_device_id) AND disabled peers.
        let cloudA = ListDevicesResponseDeviceRecord(
            id: "cloud-host-a",
            name: "Mac Studio",
            color: "emerald",
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-15T00:00:00Z",
            ownership: "owned"
        )
        let cloudB = ListDevicesResponseDeviceRecord(
            id: "cloud-dev-b",
            name: "MacBook Pro",
            color: "blue",
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-15T00:00:00Z",
            ownership: "owned"
        )
        let known = LanAntiDetour.firstLevelKnownIDs(cloudDevices: [cloudA, cloudB], directLanDevices: [])
        let peers = [
            LanRelayedPeerInfo(
                peerDeviceID: "lan-gpu-1",
                cloudDeviceID: nil,
                name: "GPU Rig",
                deviceColor: "violet",
                platform: "linux",
                status: "online",
                relayHostDeviceID: "cloud-host-a",
                relayHostName: "Mac Studio",
                allowRelay: true,
                activeEndpoint: "10.0.4.18:17420",
                activeEndpointKind: "lan"
            ),
            LanRelayedPeerInfo(
                peerDeviceID: "lan-disabled",
                cloudDeviceID: nil,
                name: "Hidden Box",
                platform: "linux",
                status: "online",
                relayHostDeviceID: "cloud-host-a",
                relayHostName: "Mac Studio",
                allowRelay: false
            ),
            LanRelayedPeerInfo(
                peerDeviceID: "lan-alias-of-cloud-b",
                cloudDeviceID: "cloud-dev-b",
                name: "MacBook Pro (LAN)",
                platform: "darwin",
                status: "online",
                relayHostDeviceID: "cloud-host-a",
                relayHostName: "Mac Studio",
                allowRelay: true
            ),
        ]
        let filtered = LanAntiDetour.filterRelayedPeers(peers, firstLevelKnownIDs: known)
        #expect(filtered.map(\.peerDeviceID) == ["lan-gpu-1"])
    }

    @Test("BridgeDeviceListSerializer enriches direct LAN and cloud-relayed devices for WebView bridge")
    func bridgeDeviceListSerialization() {
        let host = ListDevicesResponseDeviceRecord(
            id: "cloud-host-a",
            name: "Mac Studio",
            color: "emerald",
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-15T00:00:00Z",
            ownership: "owned"
        )
        let relayed = ListDevicesResponseDeviceRecord(
            id: "lan-gpu-1",
            name: "GPU Rig",
            color: "violet",
            platform: "linux",
            connectorVersion: "3.0.0",
            modeHint: "encrypted",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-15T00:00:00Z",
            ownership: "owned"
        )
        let relayedMeta = LanRelayedDeviceMeta(
            peerDeviceID: "lan-gpu-1",
            name: "GPU Rig",
            color: "violet",
            platform: "linux",
            status: "online",
            relayHostDeviceID: "cloud-host-a",
            relayHostName: "Mac Studio",
            activeEndpoint: "10.0.4.18:17420",
            activeEndpointKind: "lan",
            viaCloud: true,
            allowRelay: true
        )
        let encoded = BridgeDeviceListSerializer.encode(
            devices: [host, relayed],
            relayedPeers: [relayedMeta.peerDeviceID: relayedMeta]
        )
        guard case .array(let items) = encoded, items.count == 2 else {
            Issue.record("Expected 2 serialized bridge devices")
            return
        }
        // Normal cloud host stays clean without is_lan flags
        #expect(items[0]["id"]?.stringValue == "cloud-host-a")
        #expect(items[0]["is_lan"] == nil)

        // Cloud-relayed peer carries full LAN + cloud relay metadata for EmbedDeviceSettingsView
        #expect(items[1]["id"]?.stringValue == "lan-gpu-1")
        #expect(items[1]["is_lan"]?.boolValue == true)
        #expect(items[1]["lan_via_cloud"]?.boolValue == true)
        #expect(items[1]["lan_relay_host_id"]?.stringValue == "cloud-host-a")
        #expect(items[1]["lan_relay_host_name"]?.stringValue == "Mac Studio")
        #expect(items[1]["lan_endpoint"]?.stringValue == "10.0.4.18:17420")
        #expect(items[1]["lan_endpoint_kind"]?.stringValue == "lan")
        #expect(items[1]["lan_allow_relay"]?.boolValue == true)
    }

    @Test("DeviceTunnelPool registers cloud-relayed peer without requiring direct LAN host record")
    func tunnelPoolCloudRelayedRegistration() async {
        let store = MemorySecretStore()
        let trust = TrustStore(store: store)
        let identity = ClientIdentityStore(store: store)
        struct DummyIssuer: TunnelIssuer {
            func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
                throw MeshCallError(.unavailable, "offline")
            }
        }
        let pool = DeviceTunnelPool(
            ownerScope: Scope.root("test-lan-relayed"),
            issuer: DummyIssuer(),
            trust: trust,
            identity: identity,
            lanHttpService: MockHttpService(),
            clock: FakeClockService()
        )
        let meta = LanRelayedDeviceMeta(
            peerDeviceID: "lan-gpu-1",
            name: "GPU Rig",
            platform: "linux",
            status: "online",
            relayHostDeviceID: "cloud-host-a",
            relayHostName: "Mac Studio",
            viaCloud: true
        )
        await pool.registerLanRelayedPeer(meta)
        #expect(await pool.isLanDevice("lan-gpu-1") == true)
        #expect(await pool.isLanRelayedDevice("lan-gpu-1") == true)
        #expect(await pool.isCloudRelayedDevice("lan-gpu-1") == true)
        #expect(await pool.isLanDirectDevice("lan-gpu-1") == false)

        await pool.unregisterLanRelayedPeers(hostedBy: "cloud-host-a")
        #expect(await pool.isLanDevice("lan-gpu-1") == false)
    }
}
