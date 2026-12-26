import Foundation
import Testing
@testable import AAClientCore

/// Unit tests for Layer 4 `DeviceTrustService` (1:1 mirror of Android `DeviceTrustServiceTest.kt`).
@Suite("DeviceTrustService")
struct DeviceTrustServiceTests {
    private let pubA = Data(repeating: 0x11, count: 32).base64EncodedString()
    private let pubEvil = Data(repeating: 0x22, count: 32).base64EncodedString()

    private func makeDevice(
        id: String,
        presence: String = "online",
        modeHint: String = "encrypted",
        e2ePublicKeyHint: String? = nil
    ) -> ListDevicesResponseDeviceRecord {
        ListDevicesResponseDeviceRecord(
            id: id,
            name: id,
            color: nil,
            platform: "darwin",
            connectorVersion: "3.0.0",
            modeHint: modeHint,
            presence: presence,
            createdAt: "2026-01-01T00:00:00Z",
            lastSeenAt: "2026-01-01T00:00:00Z",
            e2ePublicKeyHint: e2ePublicKeyHint
        )
    }

    @Test("1. Cloud anti-downgrade, pubkey mismatch detection, and explicit unpin recovery")
    func cloudAntiDowngradePubkeyMismatchAndUnpin() throws {
        let trustStore = TrustStore(store: MemorySecretStore())
        let service = DeviceTrustService(trustStore: trustStore)

        // Unpaired encrypted cloud device requires pairing and stays inaccessible.
        let encDevice = makeDevice(id: "dev-1", presence: "online", modeHint: "encrypted", e2ePublicKeyHint: pubA)
        let beforePin = service.evaluate(encDevice)
        #expect(!beforePin.paired)
        #expect(!beforePin.accessible)
        #expect(beforePin.needsPairing)
        #expect(beforePin.isolatedSidebar)

        // After pinning matching pubkey, device becomes accessible.
        try trustStore.pin(DeviceTrustRecord(deviceID: "dev-1", devicePub: pubA, requireE2EE: true))
        #expect(service.isPaired("dev-1"))
        #expect(service.pinnedDeviceIDs() == Set(["dev-1"]))
        #expect(service.isAccessible(encDevice))
        #expect(!service.isDowngraded(encDevice))

        // Mode flip to normal is blocked as normal downgrade.
        let downgradedNormal = makeDevice(id: "dev-1", presence: "online", modeHint: "normal", e2ePublicKeyHint: nil)
        let normalDecision = service.evaluate(downgradedNormal)
        #expect(normalDecision.normalDowngraded)
        #expect(normalDecision.downgraded)
        #expect(!normalDecision.keyMismatch)
        #expect(!normalDecision.accessible)

        // Public key substitution (MITM / re-init) is blocked even while mode_hint remains encrypted.
        let mitmDevice = makeDevice(id: "dev-1", presence: "online", modeHint: "encrypted", e2ePublicKeyHint: pubEvil)
        let mitmDecision = service.evaluate(mitmDevice)
        #expect(mitmDecision.keyMismatch)
        #expect(mitmDecision.downgraded)
        #expect(!mitmDecision.normalDowngraded)
        #expect(!mitmDecision.accessible)

        // Removing trust clears pin and allows normal mode access.
        try service.removeTrust(for: "dev-1")
        #expect(service.record(for: "dev-1") == nil)
        #expect(!service.isDowngraded(downgradedNormal))
        #expect(service.isAccessible(downgradedNormal))
    }

    @Test("2. LAN direct and 1-hop relayed devices never trigger cloud downgrade and honor revocation and host reachability")
    func lanDirectAndRelayedPolicies() throws {
        let trustStore = TrustStore(store: MemorySecretStore())
        try trustStore.pin(DeviceTrustRecord(deviceID: "lan-host", devicePub: pubA, requireE2EE: true))
        try trustStore.pin(DeviceTrustRecord(deviceID: "lan-peer", devicePub: pubA, requireE2EE: true))
        let service = DeviceTrustService(trustStore: trustStore)

        let lanHost = makeDevice(id: "lan-host", presence: "online", modeHint: "normal", e2ePublicKeyHint: pubEvil)
        #expect(!service.isDowngraded(lanHost, connectionKind: .lanDirect))
        #expect(service.isAccessible(lanHost, connectionKind: .lanDirect, lanDirectRevoked: false))
        #expect(!service.isAccessible(lanHost, connectionKind: .lanDirect, lanDirectRevoked: true))
        #expect(!service.isPaired("lan-host", connectionKind: .lanDirect, lanDirectRevoked: true))

        let lanPeer = makeDevice(id: "lan-peer", presence: "online", modeHint: "normal", e2ePublicKeyHint: pubEvil)
        #expect(!service.isDowngraded(lanPeer, connectionKind: .lanRelayed))
        #expect(service.isAccessible(lanPeer, connectionKind: .lanRelayed, lanRelayHostAccessible: true))
        #expect(!service.isAccessible(lanPeer, connectionKind: .lanRelayed, lanRelayHostAccessible: false))
    }

    @Test("3. replaceTrustStore isolates accounts and DomainKeys.deviceTrust withdraws on appScope dispose")
    func replaceTrustStoreAndScopeLifecycle() async throws {
        let storeA = TrustStore(store: MemorySecretStore())
        let storeB = TrustStore(store: MemorySecretStore())
        try storeA.pin(DeviceTrustRecord(deviceID: "dev-a", devicePub: pubA, requireE2EE: true))

        let appScope = Scope.root("app")
        let service = DeviceTrustService(trustStore: storeA)
        try appScope.provide(DomainKeys.deviceTrust, service)
        let resolved = try appScope.require(DomainKeys.deviceTrust) as? DeviceTrustService
        #expect(resolved === service)
        #expect(service.isPaired("dev-a"))

        service.replaceTrustStore(storeB)
        #expect(!service.isPaired("dev-a"))
        #expect(service.pinnedDeviceIDs().isEmpty)

        await appScope.dispose()
        #expect(appScope.get(DomainKeys.deviceTrust) == nil)
    }
}
