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
    let pool = DeviceTunnelPool(
        ownerScope: Scope.root("test-security-anti-downgrade"),
        issuer: plainIssuer,
        trust: trust,
        identity: identity,
        lanHttpService: MockHttpService(),
        clock: FakeClockService()
    )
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

private actor CountingTunnelIssuer: TunnelIssuer {
    private var counter = 0
    private let delay: Duration?

    init(delay: Duration? = nil) {
        self.delay = delay
    }

    var issuedCount: Int { counter }

    func openTunnel(deviceID: String, e2eKey: String?) async throws -> OpenTunnelResponse {
        if let delay {
            try? await Task.sleep(for: delay)
        }
        counter += 1
        let id = "tun_\(counter)"
        return OpenTunnelResponse(
            routerURL: "wss://router.example",
            credential: "mtun_plain_\(counter)",
            tunnelID: id,
            expiresAt: "2099-01-01T00:00:00Z",
            mode: "normal"
        )
    }
}

@Test func deviceTunnelPoolIdentitySafeInvalidationAndConcurrentRetry() async throws {
    let secrets = MemorySecretStore()
    let identity = ClientIdentityStore(store: secrets)
    let trust = TrustStore(store: secrets)
    let issuer = CountingTunnelIssuer(delay: .milliseconds(15))
    let pool = DeviceTunnelPool(
        ownerScope: Scope.root("test-security-invalidation"),
        issuer: issuer,
        trust: trust,
        identity: identity,
        lanHttpService: MockHttpService(),
        clock: FakeClockService()
    )

    // 1. Open initial tunnel T1.
    let t1 = try await pool.tunnel(for: "dev-1")
    #expect(t1.info.tunnelID == "tun_1")

    // 2. Stale UUID invalidation must NOT evict T1.
    let staleEvicted = await pool.invalidate(deviceID: "dev-1", ifMatching: UUID())
    #expect(!staleEvicted)
    #expect(await pool.tunnelInfo("dev-1")?.tunnelID == "tun_1")

    // 3. Matching invalidation evicts T1 and allows opening T2.
    let matchedEvicted = await pool.invalidate(deviceID: "dev-1", ifMatching: t1.id)
    #expect(matchedEvicted)
    let t2 = try await pool.tunnel(for: "dev-1")
    #expect(t2.info.tunnelID == "tun_2")
    #expect(t2.id != t1.id)

    // 4. Stale invalidation referencing T1 must NOT evict T2!
    let lateT1Evicted = await pool.invalidate(deviceID: "dev-1", ifMatching: t1.id)
    #expect(!lateT1Evicted)
    #expect(await pool.tunnelInfo("dev-1")?.tunnelID == "tun_2")

    // 5. Concurrent callers failing on T2 with `unavailable: Client is closed` coalesce onto ONE replacement T3
    //    without closing each other's newly opened tunnel.
    let failedID = t2.id
    let results = try await withThrowingTaskGroup(of: String.self) { group in
        for _ in 0..<4 {
            group.addTask {
                try await pool.withTunnel(for: "dev-1") { pooled in
                    if pooled.id == failedID {
                        throw MeshCallError(.unavailable, "Client is closed")
                    }
                    return pooled.info.tunnelID
                }
            }
        }
        var out: [String] = []
        for try await value in group {
            out.append(value)
        }
        return out
    }
    #expect(results == ["tun_3", "tun_3", "tun_3", "tun_3"])
    #expect(await issuer.issuedCount == 3)

    // 6. preDispatchOnly retries on `Client is closed` and `.unauthenticated`, NOT on generic `.unavailable`.
    #expect(DeviceTunnelPool.isPreDispatchTunnelError(MeshCallError(.unavailable, "Client is closed")))
    #expect(DeviceTunnelPool.isPreDispatchTunnelError(MeshCallError(.unauthenticated, "expired")))
    #expect(!DeviceTunnelPool.isPreDispatchTunnelError(MeshCallError(.unavailable, "upstream timeout")))

    await pool.closeAll()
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
