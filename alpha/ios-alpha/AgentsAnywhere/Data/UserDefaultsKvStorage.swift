// iOS production Layer 2 `KvStorageService` backed by `UserDefaults`.
//
// Safely distinguishes `Bool`, `Int64`, `Double`, `String`, `[String]`, `[String: String]`, and
// UTF-8 `Data` (for legacy JSON payloads like `aa.v3.newSession.lastStart`) via CoreFoundation
// type checks (`CFBooleanGetTypeID` / `CFNumberIsFloatType`), eliminating NSNumber ambiguity.

import AAClientCore
import CoreFoundation
import Foundation

final class UserDefaultsKvStorage: KvStorageService, @unchecked Sendable {
    static let accountStoragePrefix = "acct::"
    static let customNamespaceStoragePrefix = "ns::"

    private let defaults: UserDefaults
    private let appGroupDefaults: UserDefaults?

    init(
        defaults: UserDefaults = .standard,
        appGroupSuiteName: String? = nil
    ) {
        self.defaults = defaults
        self.appGroupDefaults = appGroupSuiteName.flatMap { UserDefaults(suiteName: $0) }
    }

    static func storagePrefix(for namespace: String) -> String {
        if namespace == LocalConfigService.deviceNamespace {
            return ""
        }
        if namespace.hasPrefix(LocalConfigService.accountNamespacePrefix) {
            let accountID = String(namespace.dropFirst(LocalConfigService.accountNamespacePrefix.count))
            return "\(accountStoragePrefix)\(accountID)::"
        }
        return "\(customNamespaceStoragePrefix)\(namespace)::"
    }

    static func physicalKey(namespace: String, key: String) -> String {
        "\(storagePrefix(for: namespace))\(key)"
    }

    private func targetDefaults(for namespace: String) -> UserDefaults {
        if namespace == "app_group", let appGroupDefaults {
            return appGroupDefaults
        }
        return defaults
    }

    func loadAllSync(namespace: String) -> [String: KvValue]? {
        let store = targetDefaults(for: namespace)
        let dict = store.dictionaryRepresentation()
        guard !dict.isEmpty else { return [:] }
        var result: [String: KvValue] = [:]
        if namespace == LocalConfigService.deviceNamespace {
            for (rawKey, rawVal) in dict {
                if rawKey.hasPrefix(Self.accountStoragePrefix) || rawKey.hasPrefix(Self.customNamespaceStoragePrefix) {
                    continue
                }
                if let decoded = Self.decodeRawValue(rawVal) {
                    result[rawKey] = decoded
                }
            }
        } else {
            let prefix = Self.storagePrefix(for: namespace)
            for (rawKey, rawVal) in dict where rawKey.hasPrefix(prefix) {
                let logicalKey = String(rawKey.dropFirst(prefix.count))
                guard !logicalKey.isEmpty else { continue }
                if let decoded = Self.decodeRawValue(rawVal) {
                    result[logicalKey] = decoded
                }
            }
        }
        return result
    }

    func loadAll(namespace: String) async -> [String: KvValue] {
        loadAllSync(namespace: namespace) ?? [:]
    }

    func set(namespace: String, key: String, value: KvValue) async {
        let store = targetDefaults(for: namespace)
        let physical = Self.physicalKey(namespace: namespace, key: key)
        switch value {
        case .bool(let v):
            store.set(v, forKey: physical)
        case .int64(let v):
            store.set(NSNumber(value: v), forKey: physical)
        case .double(let v):
            store.set(v, forKey: physical)
        case .string(let v):
            store.set(v, forKey: physical)
        case .stringList(let v):
            store.set(v, forKey: physical)
        case .stringMap(let v):
            store.set(v, forKey: physical)
        }
    }

    func remove(namespace: String, key: String) async {
        let store = targetDefaults(for: namespace)
        store.removeObject(forKey: Self.physicalKey(namespace: namespace, key: key))
    }

    func flush(namespace: String?) async {
        // UserDefaults persists asynchronously via cfprefsd; explicit flush is a safe no-op on iOS 26+.
    }

    static func decodeRawValue(_ raw: Any) -> KvValue? {
        if let num = raw as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() {
                return .bool(num.boolValue)
            }
            if CFNumberIsFloatType(num) {
                let d = num.doubleValue
                return d.isFinite ? .double(d) : nil
            }
            return .int64(num.int64Value)
        }
        if let str = raw as? String {
            return .string(str)
        }
        if let arr = raw as? [String] {
            return .stringList(arr)
        }
        if let dict = raw as? [String: String] {
            return .stringMap(dict)
        }
        if let data = raw as? Data, let utf8 = String(data: data, encoding: .utf8) {
            return .string(utf8)
        }
        return nil
    }
}
