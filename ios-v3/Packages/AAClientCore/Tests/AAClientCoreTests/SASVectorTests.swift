import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private struct SASVectorFile: Decodable {
    struct Vector: Decodable {
        let name: String
        let device_id: String
        let pairing_id: String
        let client_pub_hex: String
        let client_pub_base64url: String
        let device_pub_hex: String
        let device_pub_base64url: String
        let nonce_c_hex: String
        let nonce_c_base64url: String
        let nonce_d_hex: String
        let nonce_d_base64url: String
        let commit_hex: String
        let commit_base64url: String
        let sas_code: String
        let sas_code_normalized: String
    }

    let schema_version: Int
    let protocolName: String
    let vectors: [Vector]

    enum CodingKeys: String, CodingKey {
        case schema_version
        case protocolName = "protocol"
        case vectors
    }
}

private func hexToData(_ hex: String) -> Data {
    var data = Data(capacity: hex.count / 2)
    var index = hex.startIndex
    while index < hex.endIndex {
        let next = hex.index(index, offsetBy: 2)
        let byte = UInt8(hex[index..<next], radix: 16)!
        data.append(byte)
        index = next
    }
    return data
}

private func repoRootURL() -> URL {
    // Tests/AAClientCoreTests/SASVectorTests.swift -> repo root (5 levels up)
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent() // AAClientCoreTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // AAClientCore
        .deletingLastPathComponent() // Packages
        .deletingLastPathComponent() // ios-v3
        .deletingLastPathComponent() // repo root
}

@Test func sasCrossLanguageVectorsMatchByteForByte() throws {
    let url = repoRootURL().appendingPathComponent("contracts/aa-v3/sas-vectors.json")
    let data = try Data(contentsOf: url)
    let file = try JSONDecoder().decode(SASVectorFile.self, from: data)
    #expect(file.schema_version == 1)
    #expect(file.protocolName == "aa-v3/sas")
    #expect(file.vectors.count >= 4)

    for vector in file.vectors {
        let clientPub = hexToData(vector.client_pub_hex)
        let devicePub = hexToData(vector.device_pub_hex)
        let nonceC = hexToData(vector.nonce_c_hex)
        let nonceD = hexToData(vector.nonce_d_hex)

        #expect(Base64URL.encode(clientPub) == vector.client_pub_base64url, "client_pub b64url mismatch in \(vector.name)")
        #expect(Base64URL.encode(devicePub) == vector.device_pub_base64url, "device_pub b64url mismatch in \(vector.name)")
        #expect(Base64URL.encode(nonceC) == vector.nonce_c_base64url, "nonce_c b64url mismatch in \(vector.name)")
        #expect(Base64URL.encode(nonceD) == vector.nonce_d_base64url, "nonce_d b64url mismatch in \(vector.name)")

        let commitDigest = try SASProtocol.computeCommitDigest(
            deviceID: vector.device_id,
            pairingID: vector.pairing_id,
            clientPub: clientPub,
            nonceC: nonceC
        )
        let commitHex = commitDigest.map { String(format: "%02x", $0) }.joined()
        #expect(commitHex == vector.commit_hex, "commit hex mismatch in \(vector.name)")

        let commitB64 = try SASProtocol.computeCommit(
            deviceID: vector.device_id,
            pairingID: vector.pairing_id,
            clientPubBase64URL: vector.client_pub_base64url,
            nonceCBase64URL: vector.nonce_c_base64url
        )
        #expect(commitB64 == vector.commit_base64url, "commit b64url mismatch in \(vector.name)")

        let sas = try SASProtocol.computeCode(
            deviceID: vector.device_id,
            pairingID: vector.pairing_id,
            clientPubBase64URL: vector.client_pub_base64url,
            devicePubBase64URL: vector.device_pub_base64url,
            nonceCBase64URL: vector.nonce_c_base64url,
            nonceDBase64URL: vector.nonce_d_base64url
        )
        #expect(sas == vector.sas_code, "SAS code mismatch in \(vector.name)")
        #expect(SASProtocol.normalizeCode(sas) == vector.sas_code_normalized)
    }
}

@Test func crockfordNormalizationHandlesConfusableCharacters() {
    #expect(SASProtocol.normalizeCode("o1il-2345") == "01112345")
    #expect(SASProtocol.formatCode("o1il 2345") == "0111-2345")
    #expect(SASProtocol.normalizeCode("ABC-123") == nil) // too short (6 chars)
    #expect(SASProtocol.normalizeCode("ABCD-EFGU") == nil) // 'U' is not in Crockford Base32
}

private actor FakeSASRelay: SASRelayClient {
    let deviceKeyPair = E2EKeyPair.generate()
    let nonceD = Base64URL.encode(SASProtocol.generateNonce())
    var polls = 0
    var receivedCommit: String?
    var receivedClientPub: String?
    var receivedPairingID: String?
    var receivedNonceC: String?
    var rejectOnReveal = false

    func setRejectOnReveal(_ flag: Bool) { rejectOnReveal = flag }

    func pairingStart(
        deviceID: String,
        pairingID: String,
        clientPub: String,
        clientLabel: String,
        commit: String,
        platform: String
    ) async throws -> PairingStartResponse {
        receivedCommit = commit
        receivedClientPub = clientPub
        receivedPairingID = pairingID
        return PairingStartResponse(deviceID: deviceID, status: "awaiting_allow", expiresAt: "2026-12-11T00:00:00Z")
    }

    func pairingStatus(deviceID: String, pairingID: String) async throws -> PairingStatusResponse {
        polls += 1
        if polls == 1 {
            return PairingStatusResponse(
                pairingID: pairingID,
                deviceID: deviceID,
                status: "awaiting_allow",
                expiresAt: "2026-12-11T00:00:00Z"
            )
        }
        return PairingStatusResponse(
            pairingID: pairingID,
            deviceID: deviceID,
            status: "pending_reveal",
            expiresAt: "2026-12-11T00:00:00Z",
            dPub: deviceKeyPair.publicKey,
            nonceD: nonceD
        )
    }

    func pairingReveal(deviceID: String, pairingID: String, nonceC: String) async throws -> PairingStatusResponse {
        receivedNonceC = nonceC
        if rejectOnReveal {
            return PairingStatusResponse(
                pairingID: pairingID,
                deviceID: deviceID,
                status: "rejected",
                expiresAt: "2026-12-11T00:00:00Z"
            )
        }
        return PairingStatusResponse(
            pairingID: pairingID,
            deviceID: deviceID,
            status: "awaiting_approval",
            expiresAt: "2026-12-11T00:00:00Z",
            dPub: deviceKeyPair.publicKey,
            nonceD: nonceD
        )
    }
}

@Test func sasPairingCoordinatorComputesMatchingCodeAndPinsOnlyAfterUserConfirmation() async throws {
    let secrets = MemorySecretStore()
    let identity = ClientIdentityStore(store: secrets)
    let trust = TrustStore(store: secrets)
    let relay = FakeSASRelay()
    let coordinator = SASPairingCoordinator(relay: relay, identity: identity, trust: trust, clock: FakeClockService())

    let challenge = try await coordinator.requestChallenge(
        deviceID: "dev-123",
        clientLabel: "iPhone 18 Pro",
        pollInterval: .milliseconds(1)
    )

    // Before explicit user confirmation, TrustStore must NOT have pinned the device.
    #expect(trust.record(for: "dev-123") == nil)

    // Verify device side computes the exact same commit and SAS code from revealed inputs.
    let commitOnDevice = try SASProtocol.computeCommit(
        deviceID: "dev-123",
        pairingID: await relay.receivedPairingID!,
        clientPubBase64URL: await relay.receivedClientPub!,
        nonceCBase64URL: await relay.receivedNonceC!
    )
    let expectedCommit = await relay.receivedCommit
    #expect(commitOnDevice == expectedCommit)

    let sasOnDevice = try SASProtocol.computeCode(
        deviceID: "dev-123",
        pairingID: challenge.pairingID,
        clientPubBase64URL: challenge.clientPub,
        devicePubBase64URL: relay.deviceKeyPair.publicKey,
        nonceCBase64URL: await relay.receivedNonceC!,
        nonceDBase64URL: relay.nonceD
    )
    #expect(challenge.sasCode == sasOnDevice)
    #expect(challenge.deviceKeyFingerprint.count == 39) // 8 blocks of 4 hex chars separated by 7 spaces

    // Confirm and pin -> verified_app green lock!
    let record = try await coordinator.confirmAndPin(challenge: challenge, deviceNameHint: "Mac Studio")
    #expect(record.trustTier == .verifiedApp)
    #expect(trust.lockBadge(for: "dev-123", modeHint: "encrypted") == .green)
}
