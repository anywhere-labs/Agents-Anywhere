// Typed local configuration key descriptors, scope/storage metadata, and sensitive-key denylist
// guard implementing `alpha/contracts/aa-v3/client-config.json`.
//
// 1:1 mirror of Android `:core/config/ConfigKey.kt`.

import Foundation

/// Lifecycle & isolation scope of a `ConfigKey`.
public enum ConfigScope: Sendable, Equatable {
    /// Persisted once per device/install under the `"device"` namespace.
    case device
    /// Persisted per authenticated account under `"account:<accountId>"`; isolated across accounts.
    case account
    /// Entity-relative key automatically prefixed by the active `LocalConfigDomain.scoped(prefix:scope:)` view.
    case scoped
}

/// Underlying storage partition hint (e.g. standard preferences vs iOS App Group suite).
public enum ConfigStorageDomain: Sendable, Equatable {
    case device
    case account
    case appGroup
}

/// Thrown when a caller attempts to declare, read, or write a credential-like key in `LocalConfigService`.
public struct SensitiveConfigKeyError: Error, Sendable, Equatable, CustomStringConvertible {
    public let keyID: String

    public init(keyID: String) {
        self.keyID = keyID
    }

    public var description: String {
        "Refusing to store or read sensitive key '\(keyID)' in LocalConfigService; use SecretStoreService instead"
    }
}

/// Thrown when a caller attempts to declare, read, or write a reserved `__config.*` meta key.
public struct ReservedConfigMetaKeyError: Error, Sendable, Equatable, CustomStringConvertible {
    public let keyID: String

    public init(keyID: String) {
        self.keyID = keyID
    }

    public var description: String {
        "Refusing to access reserved internal config meta key '\(keyID)' directly"
    }
}

/// Runtime denylist guard blocking credentials/secrets and reserved `__config.*` meta keys.
public enum ConfigKeySecurity {
    public static let metaPrefix = "__config."

    public static let denylist: [String] = [
        "token",
        "secret",
        "password",
        "passwd",
        "private_key",
        "privatekey",
        "device_pin",
        "devicepin",
        "credential",
        "refresh_token",
        "access_token",
        "cookie",
        "session_id",
        "api_key",
        "apikey",
    ]

    public static func isReservedMetaKeyID(_ keyID: String) -> Bool {
        keyID.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix(metaPrefix)
    }

    public static func isSensitiveKeyID(_ keyID: String) -> Bool {
        let lower = keyID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return false }
        return denylist.contains { lower.contains($0) }
    }

    public static func assertSafeKeyID(_ keyID: String) throws {
        if isReservedMetaKeyID(keyID) {
            throw ReservedConfigMetaKeyError(keyID: keyID)
        }
        if isSensitiveKeyID(keyID) {
            throw SensitiveConfigKeyError(keyID: keyID)
        }
    }
}

/// Type-erased handle to a `ConfigKey` for grouping and multi-key observation (`watchGroup`).
public struct AnyConfigKey: Sendable, Hashable {
    public let id: String
    public let scope: ConfigScope
    public let storageDomain: ConfigStorageDomain
    public let legacyKeys: [String]
    public let isChromePref: Bool
    public let securityCheckID: String

    public init<T>(_ key: ConfigKey<T>) {
        self.id = key.id
        self.scope = key.scope
        self.storageDomain = key.storageDomain
        self.legacyKeys = key.legacyKeys
        self.isChromePref = key.isChromePref
        self.securityCheckID = key.securityCheckID
    }

    public static func == (lhs: AnyConfigKey, rhs: AnyConfigKey) -> Bool {
        lhs.id == rhs.id && lhs.scope == rhs.scope
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(id)
        let scopeTag: Int = switch scope {
        case .device: 0
        case .account: 1
        case .scoped: 2
        }
        hasher.combine(scopeTag)
    }
}

/// Strongly typed descriptor for a non-sensitive client local configuration entry.
public struct ConfigKey<T: Sendable & Equatable>: Sendable {
    public let id: String
    public let scope: ConfigScope
    public let storageDomain: ConfigStorageDomain
    public let defaultValue: T
    public let legacyKeys: [String]
    public let dynamicLegacyKeys: (@Sendable (String) -> [String])?
    public let isChromePref: Bool
    public let securityCheckID: String
    public let decode: @Sendable (KvValue) -> T?
    public let encode: @Sendable (T) -> KvValue?
    public let normalize: @Sendable (T) -> T

    private static var epochSecondsThresholdInt64: Int64 { 100_000_000_000 }
    private static var epochSecondsThresholdDouble: Double { 100_000_000_000.0 }

    public init(
        id: String,
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        defaultValue: T,
        legacyKeys: [String] = [],
        dynamicLegacyKeys: (@Sendable (String) -> [String])? = nil,
        isChromePref: Bool = false,
        securityCheckID: String? = nil,
        decode: @escaping @Sendable (KvValue) -> T?,
        encode: @escaping @Sendable (T) -> KvValue?,
        normalize: @escaping @Sendable (T) -> T = { $0 }
    ) {
        self.id = id
        self.scope = scope
        self.storageDomain = storageDomain ?? (scope == .account ? .account : .device)
        self.defaultValue = defaultValue
        self.legacyKeys = legacyKeys
        self.dynamicLegacyKeys = dynamicLegacyKeys
        self.isChromePref = isChromePref
        self.securityCheckID = securityCheckID ?? id
        self.decode = decode
        self.encode = encode
        self.normalize = normalize
    }

    public var erased: AnyConfigKey { AnyConfigKey(self) }

    public func decodeRaw(_ raw: KvValue) -> T? {
        decode(raw).map(normalize)
    }
}

public extension ConfigKey where T == String {
    static func string(
        id: String,
        defaultValue: String,
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        dynamicLegacyKeys: (@Sendable (String) -> [String])? = nil,
        isChromePref: Bool = false,
        securityCheckID: String? = nil,
        normalize: @escaping @Sendable (String) -> String = { $0 }
    ) -> ConfigKey<String> {
        ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            dynamicLegacyKeys: dynamicLegacyKeys,
            isChromePref: isChromePref,
            securityCheckID: securityCheckID,
            decode: { $0.asString },
            encode: { .string($0) },
            normalize: normalize
        )
    }

    static func enumString(
        id: String,
        defaultValue: String,
        allowedValues: Set<String>,
        aliases: [String: String] = [:],
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        isChromePref: Bool = false
    ) -> ConfigKey<String> {
        let normalizeFn: @Sendable (String) -> String = { raw in
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            let mapped = aliases[trimmed] ?? trimmed
            return allowedValues.contains(mapped) ? mapped : defaultValue
        }
        return ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            isChromePref: isChromePref,
            decode: { raw in raw.asString.map(normalizeFn) },
            encode: { .string(normalizeFn($0)) },
            normalize: normalizeFn
        )
    }

    static func scopedString(
        id: String,
        defaultValue: String = "",
        legacyKeys: [String] = []
    ) -> ConfigKey<String> {
        ConfigKey.string(
            id: id,
            defaultValue: defaultValue,
            scope: .scoped,
            legacyKeys: legacyKeys
        )
    }

    static func dynamicString(
        prefix: String,
        suffix: String,
        defaultValue: String = "",
        legacyKeys: [String] = []
    ) -> ConfigKey<String> {
        ConfigKey.string(
            id: "\(prefix)\(suffix)",
            defaultValue: defaultValue,
            scope: .device,
            legacyKeys: legacyKeys,
            securityCheckID: prefix
        )
    }
}

public extension ConfigKey where T == String? {
    static func nullableString(
        id: String,
        defaultValue: String? = nil,
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        dynamicLegacyKeys: (@Sendable (String) -> [String])? = nil,
        isChromePref: Bool = false,
        securityCheckID: String? = nil,
        normalize: @escaping @Sendable (String?) -> String? = { value in
            guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                return nil
            }
            return trimmed
        }
    ) -> ConfigKey<String?> {
        ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            dynamicLegacyKeys: dynamicLegacyKeys,
            isChromePref: isChromePref,
            securityCheckID: securityCheckID,
            decode: { raw in
                guard let trimmed = raw.asString?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                return trimmed
            },
            encode: { value in
                guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                    return nil
                }
                return .string(trimmed)
            },
            normalize: normalize
        )
    }
}

public extension ConfigKey where T == Bool {
    static func boolean(
        id: String,
        defaultValue: Bool,
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        dynamicLegacyKeys: (@Sendable (String) -> [String])? = nil,
        isChromePref: Bool = false,
        securityCheckID: String? = nil
    ) -> ConfigKey<Bool> {
        ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            dynamicLegacyKeys: dynamicLegacyKeys,
            isChromePref: isChromePref,
            securityCheckID: securityCheckID,
            decode: { raw in
                switch raw {
                case .bool(let v): return v
                case .int64(let v): return v != 0
                case .string(let s):
                    switch s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                    case "true", "1": return true
                    case "false", "0": return false
                    default: return nil
                    }
                default: return nil
                }
            },
            encode: { .bool($0) }
        )
    }

    static func scopedBoolean(
        id: String,
        defaultValue: Bool = false,
        legacyKeys: [String] = []
    ) -> ConfigKey<Bool> {
        ConfigKey.boolean(
            id: id,
            defaultValue: defaultValue,
            scope: .scoped,
            legacyKeys: legacyKeys
        )
    }

    static func dynamicBoolean(
        prefix: String,
        suffix: String,
        defaultValue: Bool = false,
        legacyKeys: [String] = []
    ) -> ConfigKey<Bool> {
        ConfigKey.boolean(
            id: "\(prefix)\(suffix)",
            defaultValue: defaultValue,
            scope: .device,
            legacyKeys: legacyKeys,
            securityCheckID: prefix
        )
    }
}

public extension ConfigKey where T == Bool? {
    static func nullableBoolean(
        id: String,
        defaultValue: Bool? = nil,
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        isChromePref: Bool = false
    ) -> ConfigKey<Bool?> {
        ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            isChromePref: isChromePref,
            decode: { raw in
                switch raw {
                case .bool(let v): return v
                case .int64(let v): return v != 0
                case .string(let s):
                    switch s.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                    case "true", "1": return true
                    case "false", "0": return false
                    default: return nil
                    }
                default: return nil
                }
            },
            encode: { $0.map { .bool($0) } }
        )
    }
}

public extension ConfigKey where T == Int64? {
    static func nullableEpochMs(
        id: String,
        defaultValue: Int64? = nil,
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        isChromePref: Bool = false
    ) -> ConfigKey<Int64?> {
        let scaleInt64: @Sendable (Int64) -> Int64? = { v in
            guard v > 0 else { return nil }
            return v < 100_000_000_000 ? v * 1000 : v
        }
        let scaleDouble: @Sendable (Double) -> Int64? = { v in
            guard v.isFinite, v > 0 else { return nil }
            if v < 100_000_000_000.0 {
                return Int64((v * 1000.0).rounded())
            }
            return Int64(v.rounded())
        }
        return ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            isChromePref: isChromePref,
            decode: { raw in
                switch raw {
                case .int64(let v):
                    return scaleInt64(v)
                case .double(let v):
                    return scaleDouble(v)
                case .string(let s):
                    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let i = Int64(trimmed) { return scaleInt64(i) }
                    if let d = Double(trimmed) { return scaleDouble(d) }
                    return nil
                default:
                    return nil
                }
            },
            encode: { value in
                guard let value, value > 0 else { return nil }
                return .int64(value)
            },
            normalize: { value in
                guard let value, value > 0 else { return nil }
                return value
            }
        )
    }
}

public extension ConfigKey where T == [String] {
    static func stringList(
        id: String,
        defaultValue: [String] = [],
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        isChromePref: Bool = false,
        sortedDistinct: Bool = true
    ) -> ConfigKey<[String]> {
        let normalizeFn: @Sendable ([String]) -> [String] = { items in
            let cleaned = items
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
            return sortedDistinct ? Array(Set(cleaned)).sorted() : cleaned
        }
        return ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            isChromePref: isChromePref,
            decode: { raw in
                switch raw {
                case .stringList(let list):
                    return normalizeFn(list)
                case .string(let s):
                    let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                    return trimmed.isEmpty ? [] : [trimmed]
                default:
                    return nil
                }
            },
            encode: { .stringList(normalizeFn($0)) },
            normalize: normalizeFn
        )
    }
}

public extension ConfigKey where T == [String: String] {
    static func stringMap(
        id: String,
        defaultValue: [String: String] = [:],
        scope: ConfigScope = .device,
        storageDomain: ConfigStorageDomain? = nil,
        legacyKeys: [String] = [],
        dynamicLegacyKeys: (@Sendable (String) -> [String])? = nil,
        isChromePref: Bool = false,
        normalizeEntry: (@Sendable (String, String) -> String?)? = nil
    ) -> ConfigKey<[String: String]> {
        let normalizeFn: @Sendable ([String: String]) -> [String: String] = { rawMap in
            var result: [String: String] = [:]
            for (k, v) in rawMap {
                let trimmedKey = k.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmedKey.isEmpty else { continue }
                let resolved: String? = if let normalizeEntry {
                    normalizeEntry(trimmedKey, v)
                } else {
                    {
                        let tv = v.trimmingCharacters(in: .whitespacesAndNewlines)
                        return tv.isEmpty ? nil : tv
                    }()
                }
                if let resolved {
                    result[trimmedKey] = resolved
                }
            }
            return result
        }
        return ConfigKey(
            id: id,
            scope: scope,
            storageDomain: storageDomain,
            defaultValue: defaultValue,
            legacyKeys: legacyKeys,
            dynamicLegacyKeys: dynamicLegacyKeys,
            isChromePref: isChromePref,
            decode: { raw in
                switch raw {
                case .stringMap(let map):
                    return normalizeFn(map)
                case .string(let json):
                    guard let data = json.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                    else { return nil }
                    var parsed: [String: String] = [:]
                    for (k, v) in obj {
                        if let str = v as? String {
                            parsed[k] = str
                        }
                    }
                    return normalizeFn(parsed)
                default:
                    return nil
                }
            },
            encode: { .stringMap(normalizeFn($0)) },
            normalize: normalizeFn
        )
    }
}
