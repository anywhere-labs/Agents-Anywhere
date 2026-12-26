// iOS Keychain implementation of `AAClientCore.SecretStore`.
// Lives in the platform app target so `AAClientCore` stays 100% free of `import Security`.

import AAClientCore
import Foundation
import Security

nonisolated struct KeychainError: Error, CustomStringConvertible, Sendable {
    let status: OSStatus
    var description: String { "Keychain error \(status)" }

    init(status: OSStatus) {
        self.status = status
    }
}

/// Generic-password Keychain items under one service, readable after first unlock on this device only
/// (never synced through iCloud Keychain so the client's X25519 key stays bound to this installation).
nonisolated struct KeychainStore: SecretStore, Sendable {
    let service: String

    // Intentionally distinct from legacy v2 Keychain service so v2 -> v3 in-place upgrades never read legacy items.
    init(service: String = "dev.agentsanywhere.v3") {
        self.service = service
    }

    private func query(_ key: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
    }

    func data(for key: String) throws -> Data? {
        var q = query(key)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return result as? Data
    }

    func set(_ data: Data, for key: String) throws {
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

    func remove(_ key: String) throws {
        let status = SecItemDelete(query(key) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw KeychainError(status: status) }
    }
}
