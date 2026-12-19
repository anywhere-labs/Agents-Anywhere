// Secrets: refresh tokens, client installation ID, X25519 private key and encrypted-device trust records.
// The app uses KeychainStore (`AfterFirstUnlockThisDeviceOnly`, never synced via iCloud Keychain);
// unit tests use MemorySecretStore.

import Foundation
import MeshCall
import Security

public protocol SecretStore: Sendable {
    func data(for key: String) throws -> Data?
    func set(_ data: Data, for key: String) throws
    func remove(_ key: String) throws
}

extension SecretStore {
    public func string(for key: String) throws -> String? {
        try data(for: key).flatMap { String(data: $0, encoding: .utf8) }
    }

    public func set(_ string: String, for key: String) throws {
        try set(Data(string.utf8), for: key)
    }

    public func value<T: Decodable>(_ type: T.Type, for key: String) throws -> T? {
        guard let data = try data(for: key) else { return nil }
        return try JSONDecoder().decode(T.self, from: data)
    }

    public func setValue<T: Encodable>(_ value: T, for key: String) throws {
        try set(JSONEncoder().encode(value), for: key)
    }
}

public struct KeychainError: Error, CustomStringConvertible, Sendable {
    public let status: OSStatus
    public var description: String { "Keychain error \(status)" }

    public init(status: OSStatus) {
        self.status = status
    }
}

/// Generic-password Keychain items under one service, readable after first unlock on this device only
/// (never synced through iCloud Keychain so the client's X25519 key stays bound to this installation).
public struct KeychainStore: SecretStore {
    public let service: String

    // Intentionally distinct from legacy v2 Keychain service so v2 -> v3 in-place upgrades never read legacy items.
    public init(service: String = "dev.agentsanywhere.v3") {
        self.service = service
    }

    private func query(_ key: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
    }

    public func data(for key: String) throws -> Data? {
        var q = query(key)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return result as? Data
    }

    public func set(_ data: Data, for key: String) throws {
        let base = query(key)
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        var status = SecItemUpdate(base as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var add = base
            add.merge(attributes) { _, new in new }
            status = SecItemAdd(add as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
    }

    public func remove(_ key: String) throws {
        let status = SecItemDelete(query(key) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}

/// In-memory secret store for tests and SwiftUI previews.
public final class MemorySecretStore: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]

    public init() {}

    public func data(for key: String) throws -> Data? {
        lock.withLock { items[key] }
    }

    public func set(_ data: Data, for key: String) throws {
        lock.withLock { items[key] = data }
    }

    public func remove(_ key: String) throws {
        _ = lock.withLock { items.removeValue(forKey: key) }
    }
}

/// Installation-scoped X25519 identity key for `Noise_IK` and persistent `client_id`.
/// The private key never leaves Swift / Keychain and is never exposed to WKWebView.
public struct ClientIdentityStore: Sendable {
    static let privateKeyAccount = "client_x25519_private_key"
    static let clientIDAccount = "client_installation_id"
    private let store: any SecretStore

    public init(store: any SecretStore) {
        self.store = store
    }

    public func privateKey() throws -> String {
        if let existing = try store.string(for: Self.privateKeyAccount) {
            return existing
        }
        let pair = E2EKeyPair.generate()
        try store.set(pair.privateKey, for: Self.privateKeyAccount)
        return pair.privateKey
    }

    public func publicKey() throws -> String {
        try E2EKeyPair.publicKey(of: privateKey())
    }

    /// Generates and persists a fresh X25519 keypair for this installation (preserving `clientID`).
    @discardableResult
    public func regenerateKeyPair() throws -> String {
        let pair = E2EKeyPair.generate()
        try store.set(pair.privateKey, for: Self.privateKeyAccount)
        return pair.publicKey
    }

    public func clientID() throws -> String {
        if let existing = try store.string(for: Self.clientIDAccount), !existing.isEmpty {
            return existing
        }
        let generated = "ios_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())"
        try store.set(generated, for: Self.clientIDAccount)
        return generated
    }
}
