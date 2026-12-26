// Versioned, transactional, forward-compatible configuration migration pipeline (`ConfigMigration`
// + `MigrationTx`) and standard cross-platform v0 -> v1 migration builders.
//
// 1:1 mirror of Android `:core/config/ConfigMigration.kt`.

import Foundation

/// Thrown when a migration transaction attempts to write or claim a blank key.
public enum MigrationTxError: Error, Sendable, Equatable, CustomStringConvertible {
    case blankKey
    case blankClaimKey

    public var description: String {
        switch self {
        case .blankKey: return "Migration key must not be blank"
        case .blankClaimKey: return "claimKey must not be blank"
        }
    }
}

/// Thrown when a migration chain has duplicate versions, gaps, invalid scope, or missing next step.
public struct InvalidConfigMigrationChainError: Error, Sendable, Equatable, CustomStringConvertible {
    public let message: String

    public init(_ message: String) {
        self.message = message
    }

    public var description: String { message }
}

/// Validates strict contiguous migration chains per scope (`fromVersion -> toVersion`).
public enum ConfigMigrationValidator {
    public static func validateAll(
        _ migrations: [ConfigMigration]
    ) throws -> (device: [ConfigMigration], account: [ConfigMigration]) {
        if migrations.contains(where: { $0.scope == .scoped }) {
            throw InvalidConfigMigrationChainError(
                "Migrations cannot target ConfigScope.scoped directly; register under .device or .account scope"
            )
        }
        let device = try validateScopeChain(migrations.filter { $0.scope == .device }, scope: .device)
        let account = try validateScopeChain(migrations.filter { $0.scope == .account }, scope: .account)
        return (device, account)
    }

    public static func validateScopeChain(
        _ migrations: [ConfigMigration],
        scope: ConfigScope
    ) throws -> [ConfigMigration] {
        guard !migrations.isEmpty else { return [] }
        var seenFrom = Set<Int>()
        var seenTo = Set<Int>()
        for m in migrations {
            if !seenFrom.insert(m.fromVersion).inserted {
                throw InvalidConfigMigrationChainError(
                    "Duplicate migration fromVersion=\(m.fromVersion) in \(scope) scope"
                )
            }
            if !seenTo.insert(m.toVersion).inserted {
                throw InvalidConfigMigrationChainError(
                    "Duplicate migration toVersion=\(m.toVersion) in \(scope) scope"
                )
            }
        }
        let sorted = migrations.sorted { $0.fromVersion < $1.fromVersion }
        for i in 0..<(sorted.count - 1) {
            let current = sorted[i]
            let next = sorted[i + 1]
            if current.toVersion != next.fromVersion {
                throw InvalidConfigMigrationChainError(
                    "Discontiguous migration chain in \(scope) scope: \(current.fromVersion)->\(current.toVersion) followed by \(next.fromVersion)->\(next.toVersion)"
                )
            }
        }
        return sorted
    }
}

/// Isolated staging transaction passed into a `ConfigMigration`.
///
/// All mutations are staged in memory and committed atomically by `LocalConfigService` together
/// with advancing `__config.schema_version` ONLY if the migration completes without throwing.
/// If the migration throws midway, zero partial writes or device claim markers are committed and
/// the schema version remains unchanged so the next startup can retry idempotently.
public final class MigrationTx {
    public let scope: ConfigScope
    public let accountID: String?

    private var targetView: [String: KvValue]
    private var deviceView: [String: KvValue]

    var stagedTargetWrites: [String: KvValue] = [:]
    var stagedTargetRemovals: Set<String> = []
    var stagedDeviceClaims: [String: KvValue] = [:]

    init(
        scope: ConfigScope,
        accountID: String?,
        initialTarget: [String: KvValue],
        initialDevice: [String: KvValue]
    ) {
        self.scope = scope
        self.accountID = accountID
        self.targetView = initialTarget
        self.deviceView = initialDevice
    }

    /// Reads `rawKey` from the current target namespace view (including earlier writes in this tx).
    public func get(_ rawKey: String) -> KvValue? {
        targetView[rawKey]
    }

    /// Stages `value` under `rawKey` ONLY if `rawKey` is not already present in the target
    /// namespace (naturally idempotent; never overwrites an existing canonical value).
    @discardableResult
    public func setIfAbsent(_ rawKey: String, _ value: KvValue) throws -> Bool {
        try assertWritableKey(rawKey)
        guard targetView[rawKey] == nil else { return false }
        targetView[rawKey] = value
        stagedTargetRemovals.remove(rawKey)
        stagedTargetWrites[rawKey] = value
        return true
    }

    /// Unconditionally stages `value` under `rawKey` in the target namespace.
    public func set(_ rawKey: String, _ value: KvValue) throws {
        try assertWritableKey(rawKey)
        targetView[rawKey] = value
        stagedTargetRemovals.remove(rawKey)
        stagedTargetWrites[rawKey] = value
    }

    /// Stages removal of `rawKey` from the target namespace.
    public func remove(_ rawKey: String) throws {
        try assertWritableKey(rawKey)
        targetView.removeValue(forKey: rawKey)
        stagedTargetWrites.removeValue(forKey: rawKey)
        stagedTargetRemovals.insert(rawKey)
    }

    /// Lists all non-meta keys in the target namespace starting with `prefix`.
    public func keysWithPrefix(_ prefix: String) -> Set<String> {
        var result = Set<String>()
        for key in targetView.keys where !key.hasPrefix(ConfigKeySecurity.metaPrefix) && key.hasPrefix(prefix) {
            result.insert(key)
        }
        return result
    }

    /// Read-only lookup into the `"device"` namespace snapshot (used by Device -> Account migrations).
    public func deviceGet(_ rawKey: String) -> KvValue? {
        deviceView[rawKey]
    }

    /// Read-only prefix scan of non-meta keys in the `"device"` namespace.
    public func deviceKeysWithPrefix(_ prefix: String) -> Set<String> {
        var result = Set<String>()
        for key in deviceView.keys where !key.hasPrefix(ConfigKeySecurity.metaPrefix) && key.hasPrefix(prefix) {
            result.insert(key)
        }
        return result
    }

    /// Returns `true` if `claimKey` was already claimed in the `"device"` namespace.
    public func isDeviceLegacyKeyClaimed(_ claimKey: String) -> Bool {
        deviceView["\(LocalConfigService.claimedLegacyPrefix)\(claimKey)"]?.asBool == true
    }

    /// One-shot claim marker for Device -> Account legacy migrations: records
    /// `__config.claimed.<claimKey> = true` in the `"device"` namespace and returns `true` ONLY
    /// for the first account that claims it. Subsequent accounts see `false` and never inherit
    /// the previous account's legacy device-global state.
    @discardableResult
    public func claimDeviceLegacyKey(_ claimKey: String) throws -> Bool {
        let trimmed = claimKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw MigrationTxError.blankClaimKey }
        try ConfigKeySecurity.assertSafeKeyID(trimmed)
        let markerKey = "\(LocalConfigService.claimedLegacyPrefix)\(trimmed)"
        if deviceView[markerKey]?.asBool == true {
            return false
        }
        let markerVal = KvValue.bool(true)
        deviceView[markerKey] = markerVal
        stagedDeviceClaims[markerKey] = markerVal
        return true
    }

    /// Helper that migrates a typed `ConfigKey` from its first matching legacy key via `setIfAbsent`.
    @discardableResult
    public func migrateKeyIfAbsent<T>(_ key: ConfigKey<T>) throws -> Bool {
        if get(key.id) != nil { return false }
        switch key.scope {
        case .device, .scoped:
            for legacyKey in key.legacyKeys {
                guard let raw = get(legacyKey),
                      let decoded = key.decodeRaw(raw),
                      let encoded = key.encode(decoded)
                else { continue }
                return try setIfAbsent(key.id, encoded)
            }
            return false

        case .account:
            guard let aid = accountID else { return false }
            // 1) Per-account dynamic legacy keys: account namespace first, then single-claim
            // from device namespace so hashCode-colliding accounts (e.g. "Aa" vs "BB") never cross-bleed.
            if let dynamicKeys = key.dynamicLegacyKeys?(aid) {
                for dynamicKey in dynamicKeys {
                    if let fromAccount = get(dynamicKey) {
                        guard let decoded = key.decodeRaw(fromAccount),
                              let encoded = key.encode(decoded)
                        else { continue }
                        return try setIfAbsent(key.id, encoded)
                    }
                    guard let fromDevice = deviceGet(dynamicKey),
                          let decoded = key.decodeRaw(fromDevice),
                          let encoded = key.encode(decoded)
                    else { continue }
                    if try claimDeviceLegacyKey(dynamicKey) {
                        return try setIfAbsent(key.id, encoded)
                    }
                }
            }
            // 2) Flat legacy keys: account namespace first, then single-claim from device namespace.
            for legacyKey in key.legacyKeys {
                if let fromAccount = get(legacyKey) {
                    guard let decoded = key.decodeRaw(fromAccount),
                          let encoded = key.encode(decoded)
                    else { continue }
                    return try setIfAbsent(key.id, encoded)
                }
                guard let fromDevice = deviceGet(legacyKey),
                      let decoded = key.decodeRaw(fromDevice),
                      let encoded = key.encode(decoded)
                else { continue }
                if try claimDeviceLegacyKey(legacyKey) {
                    return try setIfAbsent(key.id, encoded)
                }
            }
            return false
        }
    }

    /// Migrates all dynamic keys matching `legacyPrefix` into `canonicalPrefix` via `setIfAbsent`,
    /// preserving original legacy keys for rollback safety.
    public func migratePrefixIfAbsent(
        legacyPrefix: String,
        canonicalPrefix: String,
        transform: (KvValue) -> KvValue? = { $0 }
    ) throws {
        for rawKey in keysWithPrefix(legacyPrefix) {
            let suffix = String(rawKey.dropFirst(legacyPrefix.count))
            guard !suffix.isEmpty else { continue }
            let canonicalKey = "\(canonicalPrefix)\(suffix)"
            if get(canonicalKey) != nil { continue }
            guard let rawVal = get(rawKey),
                  let transformed = transform(rawVal)
            else { continue }
            try setIfAbsent(canonicalKey, transformed)
        }
    }

    private func assertWritableKey(_ rawKey: String) throws {
        let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw MigrationTxError.blankKey }
        try ConfigKeySecurity.assertSafeKeyID(trimmed)
    }
}

/// A single versioned schema migration step for either `.device` or `.account`.
public struct ConfigMigration: Sendable {
    public let fromVersion: Int
    public let toVersion: Int
    public let scope: ConfigScope
    public let migrate: @Sendable (MigrationTx) throws -> Void

    public init(
        fromVersion: Int,
        toVersion: Int,
        scope: ConfigScope,
        migrate: @escaping @Sendable (MigrationTx) throws -> Void
    ) {
        precondition(fromVersion >= 0, "fromVersion must be >= 0")
        precondition(toVersion > fromVersion, "toVersion must be > fromVersion")
        self.fromVersion = fromVersion
        self.toVersion = toVersion
        self.scope = scope
        self.migrate = migrate
    }
}

/// Standard cross-platform v0 -> v1 migration steps derived from `ClientConfigKeys`.
public enum ClientConfigMigrations {
    public static let currentSchemaVersion = 1

    /// Builds the canonical v0 -> v1 migration steps for both Device and Account scopes.
    ///
    /// - Preserves legacy keys on v0 -> v1 for rollback and cold-process compatibility.
    /// - Normalizes enum aliases (`centered -> center`, `xl -> extraLarge`), unit changes
    ///   (`lastCheckedAt` seconds -> ms), and structural upgrades (`update_ignored_version`
    ///   single string -> sorted `StringList`, `shared_device_colors` JSON string -> `StringMap`).
    /// - Uses `claimDeviceLegacyKey` for flat Device -> Account legacy keys so only the first
    ///   account inherits them (zero cross-account bleed).
    public static func standardV0ToV1(
        platform: String = "ios",
        extraDeviceMigrator: (@Sendable (MigrationTx) throws -> Void)? = nil,
        extraAccountMigrator: (@Sendable (MigrationTx) throws -> Void)? = nil
    ) -> [ConfigMigration] {
        let onlyWhenBgKey = ClientConfigKeys.notificationsOnlyWhenBackground(platform: platform)
        let deviceMigration = ConfigMigration(
            fromVersion: 0,
            toVersion: currentSchemaVersion,
            scope: .device
        ) { tx in
            try tx.migrateKeyIfAbsent(ClientConfigKeys.uiAppearance)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.uiSortMode)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.uiChatFontSize)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.chatDetail)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.chatSubagentDetail)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.chatSendWhileRunning)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.composerPlacement)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.chatAutoReorderSessionOnSend)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.chatAutoReorderProjectOnSend)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsPushEnabled)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnApproval)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnQuestion)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsQuestionSound)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnComplete)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnError)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsSound)
            try tx.migrateKeyIfAbsent(onlyWhenBgKey)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.connectionServerURL)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.connectionWebOrigin)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.connectionLanOnlyMode)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.appPrivacyConsented)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.appOnboardingSeen)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryEnabled)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryAnonID)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryAnonIDMonth)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.updatesAllowPrerelease)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.updatesAutoDownload)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.updatesIgnoredVersions)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.updatesLastCheckedAtMs)
            try extraDeviceMigrator?(tx)
        }

        let accountMigration = ConfigMigration(
            fromVersion: 0,
            toVersion: currentSchemaVersion,
            scope: .account
        ) { tx in
            try tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsSharedActivity)
            try tx.migrateKeyIfAbsent(ClientConfigKeys.workspaceSharedDeviceColors)
            try extraAccountMigrator?(tx)
        }

        return [deviceMigration, accountMigration]
    }
}
