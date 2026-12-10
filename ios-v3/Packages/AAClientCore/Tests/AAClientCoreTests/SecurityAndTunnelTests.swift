import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private struct FakeTunnelIssuer: TunnelIssuer {
    let response: OpenTunnelResponse

    func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
        response
    }
}

@Test func deviceTunnelPoolEnforcesAntiDowngradeAndServiceWhitelist() async throws {
    let secrets = MemorySecretStore()
    let identity = ClientIdentityStore(store: secrets)
    let trust = TrustStore(store: secrets)

    // 1. Unpaired encrypted device is rejected with `e2e_not_paired`.
    let plainIssuer = FakeTunnelIssuer(
        response: OpenTunnelResponse(
            routerURL: "wss://router.example",
            credential: "mtun_plain_token",
            tunnelID: "tun_1",
            expiresAt: "2026-12-11T00:00:00Z",
            mode: "normal"
        )
    )
    let pool = DeviceTunnelPool(issuer: plainIssuer, trust: trust, identity: identity)
    await pool.updateModeHint(deviceID: "dev-enc", modeHint: "encrypted")

    do {
        _ = try await pool.tunnel(for: "dev-enc")
        Issue.record("Expected e2e_not_paired")
    } catch let error as PairingError {
        #expect(error.code == .e2eNotPaired)
    }

    // 2. Once pinned, plaintext tunnel credential from a lying server is rejected with `e2e_required_locally`.
    let keyPair = E2EKeyPair.generate()
    try trust.pin(DeviceTrustRecord(deviceID: "dev-enc", devicePub: keyPair.publicKey))

    do {
        _ = try await pool.tunnel(for: "dev-enc")
        Issue.record("Expected e2e_required_locally")
    } catch let error as PairingError {
        #expect(error.code == .e2eRequiredLocally)
    }

    // 3. Re-pinning a different public key for the same device raises `device_pub_mismatch`.
    let otherKey = E2EKeyPair.generate()
    do {
        try trust.pin(DeviceTrustRecord(deviceID: "dev-enc", devicePub: otherKey.publicKey))
        Issue.record("Expected device_pub_mismatch")
    } catch let error as PairingError {
        #expect(error.code == .devicePubMismatch)
    }

    // 4. Bridge RPC whitelist blocks LocalAdmin & DeviceAdmin.
    #expect(DeviceBusinessServices.isAllowed("aap.v1.Sessions"))
    #expect(DeviceBusinessServices.isAllowed("aa.v3.Agents"))
    #expect(!DeviceBusinessServices.isAllowed("aa.v3.LocalAdmin"))
    #expect(!DeviceBusinessServices.isAllowed("aa.v3.DeviceAdmin"))
    #expect(!DeviceBusinessServices.isAllowed("aa.v3.Control"))

    do {
        _ = try await pool.invokeWhitelistedUnary(
            deviceID: "dev-enc",
            service: "aa.v3.LocalAdmin",
            method: "shutdown",
            payload: .object([:])
        )
        Issue.record("Expected permissionDenied for LocalAdmin")
    } catch let error as MeshCallError {
        #expect(error.code == .permissionDenied)
    }
}

@Test func controlHTTPClientRejectsOffOriginOrTraversalPaths() throws {
    #expect(try ControlHTTPClient.validateRelativePath("/drive/list?path=/Transfers") == "/drive/list?path=/Transfers")
    #expect(try ControlHTTPClient.validateRelativePath("/push/config") == "/push/config")

    for bad in [
        "https://evil.example/steal",
        "//evil.example/steal",
        "drive/list",
        "/drive/../../etc/passwd",
        "/drive/list\r\nX-Injected: 1",
    ] {
        #expect(throws: ControlHTTPError.self) {
            _ = try ControlHTTPClient.validateRelativePath(bad)
        }
    }
}

@Test func attachmentCryptoRoundTripMatchesConnectorLayout() throws {
    let plaintext = Data("Hello Agents Anywhere E2EE attachment payload 🚀".utf8)
    let sealed = try AttachmentCrypto.sealOneTime(plaintext)
    #expect(Base64URL.decode(sealed.keyBase64URL)?.count == 32)
    #expect(Base64URL.decode(sealed.ivBase64URL)?.count == 12)
    #expect(sealed.ciphertextAndTag.count == plaintext.count + 16)
    #expect(sealed.sha256Hex.count == 64)

    let opened = try AttachmentCrypto.openOneTime(
        sealed.ciphertextAndTag,
        keyBase64URL: sealed.keyBase64URL,
        ivBase64URL: sealed.ivBase64URL
    )
    #expect(opened == plaintext)
}
