// Thread-safe Keychain-backed store (`TrustStore`) for pinned E2EE device public keys
// (`DeviceTrustRecord`) and lock-badge classification (`LockBadge`).
//
// Invariants:
// - Anti-downgrade & anti-key-swap: once a device ID is pinned (`requireE2EE = true`), it can
//   never silently fall back to plaintext or accept a different public key without explicit user
//   unpinning; signed iOS builds always use `verified_app`.
// - `syncDeviceNameHints` updates display names without mutating pinned keys in one atomic write.
//
// Gotchas:
// - `@unchecked Sendable` relies on internal lock discipline around every `SecretStore` access—
//   never expose mutable references to the backing dictionary.

import Foundation

/// Trust tier matching `web-v3/lib/types/v3.ts`.
/// The signed iOS app bundle holding keys in Keychain is always `verified_app` (green lock).
public enum TrustTier: String, Codable, Sendable, Hashable {
    case verifiedApp = "verified_app"
    case webBrowser = "web_browser"
}

public enum LockBadge: String, Codable, Sendable, Hashable {
    case green
    case grey
    case none
}

/// Pinned end-to-end encryption trust record for one paired device.
public struct DeviceTrustRecord: Codable, Sendable, Hashable {
    public var deviceID: String
    public var devicePub: String
    public var requireE2EE: Bool
    public var trustTier: TrustTier
    public var pairedAt: String
    public var deviceNameHint: String?

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case devicePub = "device_pub"
        case requireE2EE = "require_e2ee"
        case trustTier = "trust_tier"
        case pairedAt = "paired_at"
        case deviceNameHint = "device_name_hint"
    }

    public init(
        deviceID: String,
        devicePub: String,
        requireE2EE: Bool = true,
        trustTier: TrustTier = .verifiedApp,
        pairedAt: String = ISO8601DateFormatter().string(from: Date()),
        deviceNameHint: String? = nil
    ) {
        self.deviceID = deviceID
        self.devicePub = devicePub
        self.requireE2EE = requireE2EE
        self.trustTier = trustTier
        self.pairedAt = pairedAt
        self.deviceNameHint = deviceNameHint
    }
}

/// Persists pinned encrypted-device public keys inside `SecretStore` (Keychain on iOS).
/// Anti-downgrade invariant: once pinned, a device can never silently fall back to plaintext or accept a different public key.
public final class TrustStore: @unchecked Sendable {
    private static let storageKey = "trusted_e2ee_devices_v1"
    private let store: any SecretStore
    private let lock = NSLock()
    private var records: [String: DeviceTrustRecord]

    public init(store: any SecretStore) {
        self.store = store
        self.records = (try? store.value([String: DeviceTrustRecord].self, for: Self.storageKey)) ?? [:]
    }

    public func record(for deviceID: String) -> DeviceTrustRecord? {
        lock.withLock { records[deviceID] }
    }

    public func allRecords() -> [DeviceTrustRecord] {
        lock.withLock { records.values.sorted { $0.deviceID < $1.deviceID } }
    }

    public func pinnedDeviceIDs() -> Set<String> {
        lock.withLock { Set(records.values.filter(\.requireE2EE).map(\.deviceID)) }
    }

    public func pin(_ record: DeviceTrustRecord) throws {
        try lock.withLock {
            if let existing = records[record.deviceID], existing.devicePub != record.devicePub {
                throw PairingError(
                    .devicePubMismatch,
                    "该设备的加密公钥与本机已保存的记录不一致；如确认设备已重新初始化，请先在设置中移除旧配对再重新配对。"
                )
            }
            records[record.deviceID] = record
            try store.setValue(records, for: Self.storageKey)
        }
    }

    public func remove(deviceID: String) throws {
        try lock.withLock {
            records.removeValue(forKey: deviceID)
            try store.setValue(records, for: Self.storageKey)
        }
    }

    /// Refreshes the human-readable `deviceNameHint` for an already-trusted device without touching
    /// `devicePub`, `requireE2EE`, `trustTier`, or `pairedAt`. Returns `true` if persisted state changed.
    @discardableResult
    public func updateDeviceNameHint(deviceID: String, name: String) -> Bool {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return lock.withLock {
            guard var existing = records[deviceID], existing.deviceNameHint != trimmed else {
                return false
            }
            existing.deviceNameHint = trimmed
            records[deviceID] = existing
            try? store.setValue(records, for: Self.storageKey)
            return true
        }
    }

    /// Batch-syncs `deviceNameHint` from a live `watch_devices` list in a single atomic persistence write.
    @discardableResult
    public func syncDeviceNameHints(from devices: [ListDevicesResponseDeviceRecord]) -> Bool {
        lock.withLock {
            var changed = false
            for dev in devices {
                let trimmed = dev.name.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty, var existing = records[dev.id], existing.deviceNameHint != trimmed else {
                    continue
                }
                existing.deviceNameHint = trimmed
                records[dev.id] = existing
                changed = true
            }
            if changed {
                try? store.setValue(records, for: Self.storageKey)
            }
            return changed
        }
    }

    public func clearAll() throws {
        try lock.withLock {
            records = [:]
            try store.remove(Self.storageKey)
        }
    }

    public func lockBadge(for deviceID: String, modeHint: String?) -> LockBadge {
        let pinned = record(for: deviceID)
        let isEncrypted = pinned?.requireE2EE == true || modeHint == "encrypted"
        guard isEncrypted else { return .none }
        return (pinned?.trustTier ?? .verifiedApp) == .verifiedApp ? .green : .grey
    }
}
