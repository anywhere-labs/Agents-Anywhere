// Layer 4 pure `DeviceTrustEvaluator` (locked 1:1 by `native-state-machines.json` `device_trust_policy`)
// and `DeviceTrustService` conforming to `DeviceTrustDomain` (zero UIKit dependency).
//
// 1:1 mirror of Android `:core/security/DeviceTrustService.kt`.
//
// Security invariants:
// - Anti-downgrade: once a cloud device has a pinned trust record (`requireE2EE = true`), any
//   non-`"encrypted"` mode hint (including `"normal"` or `nil`) is blocked (`downgraded = true`).
// - Anti-key-swap (MITM / unconfirmed re-init): any non-blank `e2ePublicKeyHint` that differs
//   from `pinnedTrust.devicePub` is blocked (`keyMismatch = true`, `downgraded = true`).
// - LAN isolation: direct LAN and 1-hop LAN relayed devices use local `Noise_IK` peer identity
//   and are never falsely flagged as cloud E2EE downgrades.

import Foundation

public enum DeviceTrustConnectionKind: String, Equatable, Sendable {
    case cloud = "cloud"
    case lanDirect = "lan_direct"
    case lanRelayed = "lan_relayed"

    public var wireValue: String { rawValue }
}

public struct PinnedTrustSnapshot: Equatable, Sendable {
    public let devicePub: String
    public let requireE2EE: Bool

    public init(devicePub: String, requireE2EE: Bool = true) {
        self.devicePub = devicePub
        self.requireE2EE = requireE2EE
    }

    public init(record: DeviceTrustRecord) {
        self.devicePub = record.devicePub
        self.requireE2EE = record.requireE2EE
    }
}

public struct DeviceTrustInput: Equatable, Sendable {
    public let deviceID: String
    public let presence: String
    public let modeHint: String?
    public let e2ePublicKeyHint: String?
    public let connectionKind: DeviceTrustConnectionKind
    public let lanDirectRevoked: Bool
    public let lanRelayHostAccessible: Bool
    public let pinnedTrust: PinnedTrustSnapshot?

    public init(
        deviceID: String,
        presence: String,
        modeHint: String? = nil,
        e2ePublicKeyHint: String? = nil,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false,
        lanRelayHostAccessible: Bool = true,
        pinnedTrust: PinnedTrustSnapshot? = nil
    ) {
        self.deviceID = deviceID
        self.presence = presence
        self.modeHint = modeHint
        self.e2ePublicKeyHint = e2ePublicKeyHint
        self.connectionKind = connectionKind
        self.lanDirectRevoked = lanDirectRevoked
        self.lanRelayHostAccessible = lanRelayHostAccessible
        self.pinnedTrust = pinnedTrust
    }
}

public struct DeviceTrustDecision: Equatable, Sendable {
    public let paired: Bool
    public let normalDowngraded: Bool
    public let keyMismatch: Bool
    public let downgraded: Bool
    public let accessible: Bool
    public let needsPairing: Bool
    public let isolatedSidebar: Bool

    public init(
        paired: Bool,
        normalDowngraded: Bool,
        keyMismatch: Bool,
        downgraded: Bool,
        accessible: Bool,
        needsPairing: Bool,
        isolatedSidebar: Bool
    ) {
        self.paired = paired
        self.normalDowngraded = normalDowngraded
        self.keyMismatch = keyMismatch
        self.downgraded = downgraded
        self.accessible = accessible
        self.needsPairing = needsPairing
        self.isolatedSidebar = isolatedSidebar
    }
}

/// Pure deterministic evaluator locking cloud E2EE anti-downgrade, public-key mismatch detection,
/// LAN direct/1-hop relay accessibility, and sidebar isolation rules across iOS & Android.
public enum DeviceTrustEvaluator {
    public static func evaluate(_ input: DeviceTrustInput) -> DeviceTrustDecision {
        let online = input.presence == "online"
        switch input.connectionKind {
        case .lanDirect:
            let paired = !input.lanDirectRevoked
            return DeviceTrustDecision(
                paired: paired,
                normalDowngraded: false,
                keyMismatch: false,
                downgraded: false,
                accessible: online && paired,
                needsPairing: false,
                isolatedSidebar: false
            )
        case .lanRelayed:
            return DeviceTrustDecision(
                paired: true,
                normalDowngraded: false,
                keyMismatch: false,
                downgraded: false,
                accessible: online && input.lanRelayHostAccessible,
                needsPairing: false,
                isolatedSidebar: false
            )
        case .cloud:
            let pinned = input.pinnedTrust
            let paired = pinned != nil
            let requireE2EE = pinned?.requireE2EE == true
            let normalDowngraded = requireE2EE && input.modeHint == "normal"
            let trimmedHint = input.e2ePublicKeyHint?.trimmingCharacters(in: .whitespacesAndNewlines)
            let nonEmptyHint = (trimmedHint?.isEmpty == false) ? trimmedHint : nil
            let keyMismatch: Bool = if let pinned, let nonEmptyHint {
                nonEmptyHint != pinned.devicePub
            } else {
                false
            }
            let downgraded = (requireE2EE && input.modeHint != "encrypted") || keyMismatch
            let accessible = online && !downgraded && (input.modeHint != "encrypted" || paired)
            let needsPairing = input.modeHint == "encrypted" && !paired
            let isolatedSidebar = input.modeHint == "encrypted" || paired
            return DeviceTrustDecision(
                paired: paired,
                normalDowngraded: normalDowngraded,
                keyMismatch: keyMismatch,
                downgraded: downgraded,
                accessible: accessible,
                needsPairing: needsPairing,
                isolatedSidebar: isolatedSidebar
            )
        }
    }
}

/// Cordis-Lite Layer 4 device trust domain service backed by `TrustStore`.
public final class DeviceTrustService: DeviceTrustDomain, @unchecked Sendable {
    private let lock = NSLock()
    private var trustStore: TrustStore

    public init(trustStore: TrustStore) {
        self.trustStore = trustStore
    }

    public func replaceTrustStore(_ nextStore: TrustStore) {
        lock.withLock {
            trustStore = nextStore
        }
    }

    private func currentStore() -> TrustStore {
        lock.withLock { trustStore }
    }

    public func record(for deviceID: String) -> DeviceTrustRecord? {
        currentStore().record(for: deviceID)
    }

    public func pinnedDeviceIDs() -> Set<String> {
        currentStore().pinnedDeviceIDs()
    }

    public func removeTrust(for deviceID: String) throws {
        try currentStore().remove(deviceID: deviceID)
    }

    public func evaluate(
        deviceID: String,
        presence: String,
        modeHint: String?,
        e2ePublicKeyHint: String?,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false,
        lanRelayHostAccessible: Bool = true
    ) -> DeviceTrustDecision {
        let pinned: PinnedTrustSnapshot? = connectionKind == .cloud
            ? currentStore().record(for: deviceID).map(PinnedTrustSnapshot.init(record:))
            : nil
        return DeviceTrustEvaluator.evaluate(
            DeviceTrustInput(
                deviceID: deviceID,
                presence: presence,
                modeHint: modeHint,
                e2ePublicKeyHint: e2ePublicKeyHint,
                connectionKind: connectionKind,
                lanDirectRevoked: lanDirectRevoked,
                lanRelayHostAccessible: lanRelayHostAccessible,
                pinnedTrust: pinned
            )
        )
    }

    public func evaluate(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false,
        lanRelayHostAccessible: Bool = true
    ) -> DeviceTrustDecision {
        evaluate(
            deviceID: device.id,
            presence: device.presence,
            modeHint: device.modeHint,
            e2ePublicKeyHint: device.e2ePublicKeyHint,
            connectionKind: connectionKind,
            lanDirectRevoked: lanDirectRevoked,
            lanRelayHostAccessible: lanRelayHostAccessible
        )
    }

    public func isPaired(
        _ deviceID: String,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false
    ) -> Bool {
        evaluate(
            deviceID: deviceID,
            presence: "online",
            modeHint: nil,
            e2ePublicKeyHint: nil,
            connectionKind: connectionKind,
            lanDirectRevoked: lanDirectRevoked
        ).paired
    }

    public func isDowngraded(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud
    ) -> Bool {
        evaluate(device, connectionKind: connectionKind).downgraded
    }

    public func isNormalDowngraded(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud
    ) -> Bool {
        evaluate(device, connectionKind: connectionKind).normalDowngraded
    }

    public func isAccessible(
        _ device: ListDevicesResponseDeviceRecord,
        connectionKind: DeviceTrustConnectionKind = .cloud,
        lanDirectRevoked: Bool = false,
        lanRelayHostAccessible: Bool = true
    ) -> Bool {
        evaluate(
            device,
            connectionKind: connectionKind,
            lanDirectRevoked: lanDirectRevoked,
            lanRelayHostAccessible: lanRelayHostAccessible
        ).accessible
    }
}
