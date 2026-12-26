// iOS production Layer 2 `KvStorageService` backed by `UserDefaults`.
//
// Reads only the target app/suite persistent domain when available and filters Apple system
// global-domain noise keys (`Apple*`, `NS*`, `WebKit*`, `com.apple.*`, etc.) so `deviceCache`
// stays focused on application configuration and legacy migration keys.
// Safely distinguishes `Bool`, `Int64`, `Double`, `String`, `[String]`, `[String: String]`, and
// UTF-8 `Data` (for legacy JSON payloads like `aa.v3.newSession.lastStart`) via CoreFoundation
// type checks (`CFBooleanGetTypeID` / `CFNumberIsFloatType`), eliminating NSNumber ambiguity.

import AAClientCore
import CoreFoundation
import Foundation

final class UserDefaultsKvStorage: KvStorageService, @unchecked Sendable {
    static let accountStoragePrefix = "acct::"
    static let customNamespaceStoragePrefix = "ns::"

    private static let systemNoisePrefixes: [String] = [
        "Apple",
        "NS",
        "WebKit",
        "com.apple.",
        "UIKit",
        "_NS",
        "Metal",
        "AddingEmoji",
        "NavPanel",
        "AKLast",
        "PKLog",
        "CKPerBoot",
        "INNext",
    ]

    private static let exactSystemNoiseKeys: Set<String> = [
        "Country",
        "Languages",
    ]

    private let defaults: UserDefaults
    private let domainName: String?
    private let appGroupDefaults: UserDefaults?
    private let appGroupSuiteName: String?

    init(
        defaults: UserDefaults = .standard,
        domainName: String? = nil,
        appGroupSuiteName: String? = nil
    ) {
        self.defaults = defaults
        if let domainName {
            self.domainName = domainName
        } else if defaults === UserDefaults.standard {
            self.domainName = Bundle.main.bundleIdentifier
        } else {
            self.domainName = nil
        }
        self.appGroupSuiteName = appGroupSuiteName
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

    static func isSystemNoiseKey(_ key: String) -> Bool {
        if exactSystemNoiseKeys.contains(key) {
            return true
        }
        for prefix in systemNoisePrefixes where key.hasPrefix(prefix) {
            return true
        }
        return false
    }

    private func targetDefaults(for namespace: String) -> (UserDefaults, String?) {
        if namespace == "app_group", let appGroupDefaults {
            return (appGroupDefaults, appGroupSuiteName)
        }
        return (defaults, domainName)
    }

    func loadAllSync(namespace: String) -> [String: KvValue]? {
        let (store, resolvedDomain) = targetDefaults(for: namespace)
        // Prefer the target domain's persistent dictionary when known so NSGlobalDomain keys never
        // enter `deviceCache` (including on fresh installs where `persistentDomain` is nil).
        // Only fall back to `dictionaryRepresentation()` for custom suites created without an
        // explicit `domainName`, stripping both Apple system prefixes and `NSGlobalDomain` keys.
        let dict: [String: Any]
        let globalNoiseKeys: Set<String>
        if let resolvedDomain {
            dict = store.persistentDomain(forName: resolvedDomain) ?? [:]
            globalNoiseKeys = []
        } else {
            dict = store.dictionaryRepresentation()
            globalNoiseKeys = Set(
                (UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain) ?? [:]).keys
            )
        }
        guard !dict.isEmpty else { return [:] }
        var result: [String: KvValue] = [:]
        if namespace == LocalConfigService.deviceNamespace {
            for (rawKey, rawVal) in dict {
                if rawKey.hasPrefix(Self.accountStoragePrefix)
                    || rawKey.hasPrefix(Self.customNamespaceStoragePrefix)
                    || Self.isSystemNoiseKey(rawKey)
                    || globalNoiseKeys.contains(rawKey)
                {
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

    func set(namespace: String, key: String, value: KvValue) async throws {
        let (store, _) = targetDefaults(for: namespace)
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

    func remove(namespace: String, key: String) async throws {
        let (store, _) = targetDefaults(for: namespace)
        store.removeObject(forKey: Self.physicalKey(namespace: namespace, key: key))
    }

    func flush(namespace: String?) async throws {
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
