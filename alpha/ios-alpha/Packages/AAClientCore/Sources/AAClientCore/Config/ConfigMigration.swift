// Versioned, transactional, forward-compatible configuration migration pipeline (`ConfigMigration`
// + `MigrationTx`) and standard cross-platform v0 -> v1 migration builders.
//
// 1:1 mirror of Android `:core/config/ConfigMigration.kt`.

import Foundation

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
    public func setIfAbsent(_ rawKey: String, _ value: KvValue) -> Bool {
        guard isWritableKey(rawKey), targetView[rawKey] == nil else { return false }
        targetView[rawKey] = value
        stagedTargetRemovals.remove(rawKey)
        stagedTargetWrites[rawKey] = value
        return true
    }

    /// Unconditionally stages `value` under `rawKey` in the target namespace.
    public func set(_ rawKey: String, _ value: KvValue) {
        guard isWritableKey(rawKey) else { return }
        targetView[rawKey] = value
        stagedTargetRemovals.remove(rawKey)
        stagedTargetWrites[rawKey] = value
    }

    /// Stages removal of `rawKey` from the target namespace.
    public func remove(_ rawKey: String) {
        guard isWritableKey(rawKey) else { return }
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
    public func claimDeviceLegacyKey(_ claimKey: String) -> Bool {
        let trimmed = claimKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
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
    public func migrateKeyIfAbsent<T>(_ key: ConfigKey<T>) -> Bool {
        if get(key.id) != nil { return false }
        switch key.scope {
        case .device, .scoped:
            for legacyKey in key.legacyKeys {
                guard let raw = get(legacyKey),
                      let decoded = key.decodeRaw(raw),
                      let encoded = key.encode(decoded)
                else { continue }
                return setIfAbsent(key.id, encoded)
            }
            return false

        case .account:
            guard let aid = accountID else { return false }
            // 1) Per-account dynamic legacy keys (isolated per accountID, never cross-bleed).
            if let dynamicKeys = key.dynamicLegacyKeys?(aid) {
                for dynamicKey in dynamicKeys {
                    guard let raw = get(dynamicKey) ?? deviceGet(dynamicKey),
                          let decoded = key.decodeRaw(raw),
                          let encoded = key.encode(decoded)
                    else { continue }
                    return setIfAbsent(key.id, encoded)
                }
            }
            // 2) Flat legacy keys: account namespace first, then single-claim from device namespace.
            for legacyKey in key.legacyKeys {
                if let fromAccount = get(legacyKey) {
                    guard let decoded = key.decodeRaw(fromAccount),
                          let encoded = key.encode(decoded)
                    else { continue }
                    return setIfAbsent(key.id, encoded)
                }
                guard let fromDevice = deviceGet(legacyKey),
                      let decoded = key.decodeRaw(fromDevice),
                      let encoded = key.encode(decoded)
                else { continue }
                if claimDeviceLegacyKey(legacyKey) {
                    return setIfAbsent(key.id, encoded)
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
    ) {
        for rawKey in keysWithPrefix(legacyPrefix) {
            let suffix = String(rawKey.dropFirst(legacyPrefix.count))
            guard !suffix.isEmpty else { continue }
            let canonicalKey = "\(canonicalPrefix)\(suffix)"
            if get(canonicalKey) != nil { continue }
            guard let rawVal = get(rawKey),
                  let transformed = transform(rawVal)
            else { continue }
            setIfAbsent(canonicalKey, transformed)
        }
    }

    private func isWritableKey(_ rawKey: String) -> Bool {
        !rawKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !ConfigKeySecurity.isReservedMetaKeyID(rawKey)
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
            tx.migrateKeyIfAbsent(ClientConfigKeys.uiAppearance)
            tx.migrateKeyIfAbsent(ClientConfigKeys.uiSortMode)
            tx.migrateKeyIfAbsent(ClientConfigKeys.uiChatFontSize)
            tx.migrateKeyIfAbsent(ClientConfigKeys.chatDetail)
            tx.migrateKeyIfAbsent(ClientConfigKeys.chatSubagentDetail)
            tx.migrateKeyIfAbsent(ClientConfigKeys.chatSendWhileRunning)
            tx.migrateKeyIfAbsent(ClientConfigKeys.composerPlacement)
            tx.migrateKeyIfAbsent(ClientConfigKeys.chatAutoReorderSessionOnSend)
            tx.migrateKeyIfAbsent(ClientConfigKeys.chatAutoReorderProjectOnSend)
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsPushEnabled)
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnApproval)
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnQuestion)
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsQuestionSound)
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnComplete)
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsOnError)
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsSound)
            tx.migrateKeyIfAbsent(onlyWhenBgKey)
            tx.migrateKeyIfAbsent(ClientConfigKeys.connectionServerURL)
            tx.migrateKeyIfAbsent(ClientConfigKeys.connectionWebOrigin)
            tx.migrateKeyIfAbsent(ClientConfigKeys.connectionLanOnlyMode)
            tx.migrateKeyIfAbsent(ClientConfigKeys.appPrivacyConsented)
            tx.migrateKeyIfAbsent(ClientConfigKeys.appOnboardingSeen)
            tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryEnabled)
            tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryAnonID)
            tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryAnonIDMonth)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesAllowPrerelease)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesAutoDownload)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesIgnoredVersions)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesLastCheckedAtMs)
            try extraDeviceMigrator?(tx)
        }

        let accountMigration = ConfigMigration(
            fromVersion: 0,
            toVersion: currentSchemaVersion,
            scope: .account
        ) { tx in
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsSharedActivity)
            tx.migrateKeyIfAbsent(ClientConfigKeys.workspaceSharedDeviceColors)
            try extraAccountMigrator?(tx)
        }

        return [deviceMigration, accountMigration]
    }
}
