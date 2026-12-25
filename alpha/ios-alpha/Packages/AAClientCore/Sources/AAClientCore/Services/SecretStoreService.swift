// Cordis-Lite v0.3 peripheral async `SecretStoreService` contract, legacy Keychain/SecretStore
// adapter (`LegacySecretStoreAdapter`), and deterministic in-memory test driver
// (`InMemorySecretStoreService`).
//
// Invariants:
// - Strictly async (`async throws`) across platforms (Android Keystore, iOS Keychain, HarmonyOS HUKS).
// - OWASP hygiene: never prints secret values in `description` or diagnostics.

import Foundation

public protocol SecretStoreService: Sendable {
    func get(_ key: String) async throws -> String?
    func set(_ key: String, value: String) async throws
    func remove(_ key: String) async throws
}

/// Adapts a synchronous `SecretStore` (e.g. `KeychainStore` or `MemorySecretStore`) to the
/// async `SecretStoreService` contract.
public final class LegacySecretStoreAdapter: SecretStoreService, @unchecked Sendable {
    internal let underlying: any SecretStore

    public init(store: any SecretStore) {
        self.underlying = store
    }

    public func get(_ key: String) async throws -> String? {
        try underlying.string(for: key)
    }

    public func set(_ key: String, value: String) async throws {
        try underlying.set(value, for: key)
    }

    public func remove(_ key: String) async throws {
        try underlying.remove(key)
    }
}

/// Deterministic pure in-memory async `SecretStoreService` test driver.
public final class InMemorySecretStoreService: SecretStoreService, CustomStringConvertible, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String]

    public init(initial: [String: String] = [:]) {
        self.values = initial
    }

    public func get(_ key: String) async throws -> String? {
        lock.withLock { values[key] }
    }

    public func set(_ key: String, value: String) async throws {
        lock.withLock { values[key] = value }
    }

    public func remove(_ key: String) async throws {
        lock.withLock { _ = values.removeValue(forKey: key) }
    }

    public func snapshotKeys() -> Set<String> {
        lock.withLock { Set(values.keys) }
    }

    public func clear() {
        lock.withLock { values.removeAll() }
    }

    public var description: String {
        let count = lock.withLock { values.count }
        return "InMemorySecretStoreService(keyCount=\(count))"
    }
}
