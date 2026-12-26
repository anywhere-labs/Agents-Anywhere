// Comprehensive unit tests for E2EE client revocation detection (`client_revoked` / `client_not_paired` /
// matching-key handshake refusal) and encrypted -> normal anti-downgrade enforcement (`e2e_required_locally`).

import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private actor RecordingTunnelIssuer: TunnelIssuer {
    private(set) var callCount = 0
    let response: OpenTunnelResponse

    init(response: OpenTunnelResponse) {
        self.response = response
    }

    func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
        callCount += 1
        return response
    }
}

private final class RevokedCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var ids: [String] = []

    func record(_ id: String) {
        lock.withLock { ids.append(id) }
    }

    var values: [String] {
        lock.withLock { ids }
    }
}

@Suite("E2EE Client Revocation & Anti-Downgrade (Web v3 1:1 parity)")
struct DeviceTunnelPoolE2EETests {
    @Test("isClientRevokedError matches Connector revocation signals & matching-key handshake refusal without misclassifying router refusals or normal-mode downgrade")
    func clientRevocationClassificationParity() {
        let pinnedPub = "pub_device_key_123"

        // 1. Explicit `client_revoked` / `client_not_paired` from Connector
        let revokedErr = MeshCallError(
            .unauthenticated,
            "Client revoked",
            details: ["reason": .string("client_revoked")]
        )
        #expect(DeviceTunnelPool.isClientRevokedError(revokedErr, devicePubHint: nil, pinnedPub: pinnedPub, modeHint: "encrypted"))

        let notPairedErr = MeshCallError(
            .permissionDenied,
            "Client not paired",
            details: ["reason": .string("client_not_paired")]
        )
        #expect(DeviceTunnelPool.isClientRevokedError(notPairedErr, devicePubHint: nil, pinnedPub: pinnedPub, modeHint: "encrypted"))

        // 2. Router refusal (`source == "router"`) must NEVER be classified as client revocation
        let routerRefusal = MeshCallError(
            .unauthenticated,
            "Token expired",
            details: ["source": .string("router"), "reason": .string("client_revoked")]
        )
        #expect(DeviceTunnelPool.isRouterRefusal(routerRefusal))
        #expect(!DeviceTunnelPool.isClientRevokedError(routerRefusal, devicePubHint: pinnedPub, pinnedPub: pinnedPub, modeHint: "encrypted"))

        // 3. Server-side Noise_IK handshake refusal with IDENTICAL advertised pubkey -> revoked peer
        let handshakeSameKey = MeshCallError(
            .unauthenticated,
            "Noise handshake rejected",
            details: ["source": .string("server"), "reason": .string("e2e_handshake_failed")]
        )
        #expect(DeviceTunnelPool.isClientRevokedError(handshakeSameKey, devicePubHint: pinnedPub, pinnedPub: pinnedPub, modeHint: "encrypted"))

        // 4. Server-side Noise_IK handshake refusal with DIFFERENT or missing pubkey -> NOT silent revocation (could be key rotation / MITM)
        #expect(!DeviceTunnelPool.isClientRevokedError(handshakeSameKey, devicePubHint: "different_pub", pinnedPub: pinnedPub, modeHint: "encrypted"))
        #expect(!DeviceTunnelPool.isClientRevokedError(handshakeSameKey, devicePubHint: nil, pinnedPub: pinnedPub, modeHint: "encrypted"))

        // 5. CRITICAL anti-downgrade guard: when `modeHint == "normal"`, NEVER classify as remote revocation!
        #expect(!DeviceTunnelPool.isClientRevokedError(revokedErr, devicePubHint: pinnedPub, pinnedPub: pinnedPub, modeHint: "normal"))
        #expect(!DeviceTunnelPool.isClientRevokedError(handshakeSameKey, devicePubHint: pinnedPub, pinnedPub: pinnedPub, modeHint: "normal"))
    }

    @Test("Pinned E2EE device reporting normal mode rejects with e2e_required_locally BEFORE calling openTunnel, and recovers after explicit trust removal")
    func antiDowngradePreDialRejectAndConfirmFallback() async throws {
        let secrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: secrets)
        let trust = TrustStore(store: secrets)
        let keyPair = E2EKeyPair.generate()
        try trust.pin(DeviceTrustRecord(deviceID: "dev-mac", devicePub: keyPair.publicKey, deviceNameHint: "Mac"))

        let issuer = RecordingTunnelIssuer(
            response: OpenTunnelResponse(
                routerURL: "wss://router.example",
                credential: "mtun_plain.token",
                tunnelID: "tun_plain_1",
                expiresAt: "2099-01-01T00:00:00Z",
                mode: "normal"
            )
        )
        let pool = DeviceTunnelPool(
            ownerScope: Scope.root("test-e2ee-anti-downgrade"),
            issuer: issuer,
            trust: trust,
            identity: identity,
            lanHttpService: MockHttpService(),
            clock: FakeClockService()
        )
        await pool.updateModeHint(deviceID: "dev-mac", modeHint: "normal")

        // Must reject locally with `e2e_required_locally` without dialing control plane.
        do {
            _ = try await pool.tunnel(for: "dev-mac")
            Issue.record("Expected e2e_required_locally when pinned E2EE device reports normal mode")
        } catch let err as PairingError {
            #expect(err.code == .e2eRequiredLocally)
        }
        #expect(await issuer.callCount == 0)

        // After user explicitly confirms "以标准保护重新连接" (removing local pin), standard tunnel succeeds.
        try trust.remove(deviceID: "dev-mac")
        let plainTunnel = try await pool.tunnel(for: "dev-mac")
        #expect(!plainTunnel.info.encrypted)
        #expect(plainTunnel.info.tunnelID == "tun_plain_1")
        #expect(await issuer.callCount == 1)
    }

    @Test("classifyStreamError maps encrypted client_revoked to tunnelRevoked, fires callback, and ignores normal-mode downgrade")
    func streamRevocationCallbackAndTerminalErrorClassification() async throws {
        let secrets = MemorySecretStore()
        let identity = ClientIdentityStore(store: secrets)
        let trust = TrustStore(store: secrets)
        let keyPair = E2EKeyPair.generate()
        try trust.pin(DeviceTrustRecord(deviceID: "dev-enc", devicePub: keyPair.publicKey))

        let issuer = RecordingTunnelIssuer(
            response: OpenTunnelResponse(
                routerURL: "wss://router.example",
                credential: "mtun_e2e.token",
                tunnelID: "tun_e2e_1",
                expiresAt: "2099-01-01T00:00:00Z",
                mode: "encrypted"
            )
        )
        let pool = DeviceTunnelPool(
            ownerScope: Scope.root("test-e2ee-anti-downgrade"),
            issuer: issuer,
            trust: trust,
            identity: identity,
            lanHttpService: MockHttpService(),
            clock: FakeClockService()
        )
        await pool.updateModeHint(deviceID: "dev-enc", modeHint: "encrypted", e2ePublicKeyHint: keyPair.publicKey)

        let collector = RevokedCollector()
        await pool.setClientRevokedHandler { deviceID in
            collector.record(deviceID)
        }

        // Revoked error on encrypted device fires callback and maps to `.tunnelRevoked`
        let revokedErr = MeshCallError(.unauthenticated, "Revoked on host", details: ["reason": .string("client_revoked")])
        let mapped = await pool.classifyStreamError(
            deviceID: "dev-enc",
            error: revokedErr,
            wasEncrypted: true,
            pinnedPub: keyPair.publicKey
        )
        let pairing = try #require(mapped as? PairingError)
        #expect(pairing.code == .tunnelRevoked)
        #expect(pairing.code.isTerminalWatchError)
        #expect(collector.values == ["dev-enc"])

        // Switching mode hint to `normal` must suppress revocation callback (anti-downgrade takes precedence)
        await pool.updateModeHint(deviceID: "dev-enc", modeHint: "normal")
        let downgradedMapped = await pool.classifyStreamError(
            deviceID: "dev-enc",
            error: revokedErr,
            wasEncrypted: true,
            pinnedPub: keyPair.publicKey
        )
        #expect(!(downgradedMapped is PairingError))
        #expect(collector.values == ["dev-enc"])

        // Terminal watch error codes parity
        #expect(PairingErrorCode.tunnelRevoked.isTerminalWatchError)
        #expect(PairingErrorCode.e2eNotPaired.isTerminalWatchError)
        #expect(PairingErrorCode.e2eRequiredLocally.isTerminalWatchError)
        #expect(PairingErrorCode.devicePubMismatch.isTerminalWatchError)
        #expect(!PairingErrorCode.e2eHandshakeFailed.isTerminalWatchError)

        // Pre-dispatch retry must NOT retry `client_revoked`
        #expect(!DeviceTunnelPool.isPreDispatchTunnelError(revokedErr))
    }
}
