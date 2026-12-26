/*
 * Versioned, transactional, forward-compatible configuration migration pipeline (`ConfigMigration`
 * + `MigrationTx`) and standard cross-platform v0 -> v1 migration builders.
 *
 * 1:1 mirror of iOS `AAClientCore/Config/ConfigMigration.swift`.
 */
package dev.agentsanywhere.v3.core.config

import dev.agentsanywhere.v3.core.services.KvValue

/**
 * Isolated staging transaction passed into a [ConfigMigration].
 *
 * All mutations are staged in memory and committed atomically by [LocalConfigService] together
 * with advancing `__config.schema_version` ONLY if the migration completes without throwing.
 * If the migration throws midway, zero partial writes or device claim markers are committed and
 * the schema version remains unchanged so the next startup can retry idempotently.
 */
public class MigrationTx internal constructor(
    public val scope: ConfigScope,
    public val accountId: String?,
    initialTarget: Map<String, KvValue>,
    initialDevice: Map<String, KvValue>,
) {
    private val targetView: MutableMap<String, KvValue> = LinkedHashMap(initialTarget)
    private val deviceView: MutableMap<String, KvValue> = LinkedHashMap(initialDevice)

    internal val stagedTargetWrites: MutableMap<String, KvValue> = LinkedHashMap()
    internal val stagedTargetRemovals: MutableSet<String> = LinkedHashSet()
    internal val stagedDeviceClaims: MutableMap<String, KvValue> = LinkedHashMap()

    /** Reads [rawKey] from the current target namespace view (including earlier writes in this tx). */
    public fun get(rawKey: String): KvValue? = targetView[rawKey]

    /**
     * Stages [value] under [rawKey] ONLY if [rawKey] is not already present in the target
     * namespace (naturally idempotent; never overwrites an existing canonical value).
     */
    public fun setIfAbsent(rawKey: String, value: KvValue): Boolean {
        assertWritableKey(rawKey)
        if (targetView.containsKey(rawKey)) return false
        targetView[rawKey] = value
        stagedTargetRemovals.remove(rawKey)
        stagedTargetWrites[rawKey] = value
        return true
    }

    /** Unconditionally stages [value] under [rawKey] in the target namespace. */
    public fun set(rawKey: String, value: KvValue) {
        assertWritableKey(rawKey)
        targetView[rawKey] = value
        stagedTargetRemovals.remove(rawKey)
        stagedTargetWrites[rawKey] = value
    }

    /** Stages removal of [rawKey] from the target namespace. */
    public fun remove(rawKey: String) {
        assertWritableKey(rawKey)
        targetView.remove(rawKey)
        stagedTargetWrites.remove(rawKey)
        stagedTargetRemovals.add(rawKey)
    }

    /** Lists all non-meta keys in the target namespace starting with [prefix]. */
    public fun keysWithPrefix(prefix: String): Set<String> =
        targetView.keys
            .filterTo(LinkedHashSet()) { !it.startsWith(ConfigKeySecurity.META_PREFIX) && it.startsWith(prefix) }

    /** Read-only lookup into the `"device"` namespace snapshot (used by Device -> Account migrations). */
    public fun deviceGet(rawKey: String): KvValue? = deviceView[rawKey]

    /** Read-only prefix scan of non-meta keys in the `"device"` namespace. */
    public fun deviceKeysWithPrefix(prefix: String): Set<String> =
        deviceView.keys
            .filterTo(LinkedHashSet()) { !it.startsWith(ConfigKeySecurity.META_PREFIX) && it.startsWith(prefix) }

    /** Returns `true` if [claimKey] was already claimed in the `"device"` namespace. */
    public fun isDeviceLegacyKeyClaimed(claimKey: String): Boolean =
        deviceView["${LocalConfigService.CLAIMED_LEGACY_PREFIX}$claimKey"]?.asBool == true

    /**
     * One-shot claim marker for Device -> Account legacy migrations: records
     * `__config.claimed.<claimKey> = true` in the `"device"` namespace and returns `true` ONLY
     * for the first account that claims it. Subsequent accounts see `false` and never inherit
     * the previous account's legacy device-global state.
     */
    public fun claimDeviceLegacyKey(claimKey: String): Boolean {
        val trimmed = claimKey.trim()
        require(trimmed.isNotEmpty()) { "claimKey must not be blank" }
        ConfigKeySecurity.assertSafeKeyId(trimmed)
        val markerKey = "${LocalConfigService.CLAIMED_LEGACY_PREFIX}$trimmed"
        if (deviceView[markerKey]?.asBool == true) return false
        val markerVal = KvValue.BoolValue(true)
        deviceView[markerKey] = markerVal
        stagedDeviceClaims[markerKey] = markerVal
        return true
    }

    /** Helper that migrates a typed [ConfigKey] from its first matching legacy key via [setIfAbsent]. */
    public fun <T> migrateKeyIfAbsent(key: ConfigKey<T>): Boolean {
        if (get(key.id) != null) return false
        when (key.scope) {
            ConfigScope.Device, ConfigScope.Scoped -> {
                for (legacyKey in key.legacyKeys) {
                    val raw = get(legacyKey) ?: continue
                    val decoded = key.decodeRaw(raw) ?: continue
                    val encoded = key.encode(decoded) ?: continue
                    return setIfAbsent(key.id, encoded)
                }
                return false
            }

            ConfigScope.Account -> {
                val aid = accountId ?: return false
                // 1) Per-account dynamic legacy keys: account namespace first, then single-claim
                // from device namespace so hashCode-colliding accounts (e.g. "Aa" vs "BB") never cross-bleed.
                for (dynamicKey in key.dynamicLegacyKeys?.invoke(aid).orEmpty()) {
                    val fromAccount = get(dynamicKey)
                    if (fromAccount != null) {
                        val decoded = key.decodeRaw(fromAccount) ?: continue
                        val encoded = key.encode(decoded) ?: continue
                        return setIfAbsent(key.id, encoded)
                    }
                    val fromDevice = deviceGet(dynamicKey) ?: continue
                    val decoded = key.decodeRaw(fromDevice) ?: continue
                    val encoded = key.encode(decoded) ?: continue
                    if (claimDeviceLegacyKey(dynamicKey)) {
                        return setIfAbsent(key.id, encoded)
                    }
                }
                // 2) Flat legacy keys: account namespace first, then single-claim from device namespace.
                for (legacyKey in key.legacyKeys) {
                    val fromAccount = get(legacyKey)
                    if (fromAccount != null) {
                        val decoded = key.decodeRaw(fromAccount) ?: continue
                        val encoded = key.encode(decoded) ?: continue
                        return setIfAbsent(key.id, encoded)
                    }
                    val fromDevice = deviceGet(legacyKey) ?: continue
                    val decoded = key.decodeRaw(fromDevice) ?: continue
                    val encoded = key.encode(decoded) ?: continue
                    if (claimDeviceLegacyKey(legacyKey)) {
                        return setIfAbsent(key.id, encoded)
                    }
                }
                return false
            }
        }
    }

    /**
     * Migrates all dynamic keys matching [legacyPrefix] into [canonicalPrefix] via [setIfAbsent],
     * preserving original legacy keys for rollback safety.
     */
    public fun migratePrefixIfAbsent(
        legacyPrefix: String,
        canonicalPrefix: String,
        transform: (KvValue) -> KvValue? = { it },
    ) {
        for (rawKey in keysWithPrefix(legacyPrefix)) {
            val suffix = rawKey.removePrefix(legacyPrefix)
            if (suffix.isEmpty()) continue
            val canonicalKey = "$canonicalPrefix$suffix"
            if (get(canonicalKey) != null) continue
            val rawVal = get(rawKey) ?: continue
            val transformed = transform(rawVal) ?: continue
            setIfAbsent(canonicalKey, transformed)
        }
    }

    private fun assertWritableKey(rawKey: String) {
        require(rawKey.isNotBlank()) { "Migration key must not be blank" }
        ConfigKeySecurity.assertSafeKeyId(rawKey)
    }
}

/** Thrown when a migration chain has duplicate versions, gaps, invalid scope, or missing next step. */
public class InvalidConfigMigrationChainException(
    message: String,
) : IllegalArgumentException(message)

/** Validates strict contiguous migration chains per scope (`fromVersion -> toVersion`). */
public object ConfigMigrationValidator {
    public fun validateAll(migrations: List<ConfigMigration>): Pair<List<ConfigMigration>, List<ConfigMigration>> {
        val scoped = migrations.filter { it.scope == ConfigScope.Scoped }
        if (scoped.isNotEmpty()) {
            throw InvalidConfigMigrationChainException(
                "Migrations cannot target ConfigScope.Scoped directly; register under Device or Account scope",
            )
        }
        val device = validateScopeChain(migrations.filter { it.scope == ConfigScope.Device }, ConfigScope.Device)
        val account = validateScopeChain(migrations.filter { it.scope == ConfigScope.Account }, ConfigScope.Account)
        return device to account
    }

    public fun validateScopeChain(
        migrations: List<ConfigMigration>,
        scope: ConfigScope,
    ): List<ConfigMigration> {
        if (migrations.isEmpty()) return emptyList()
        val seenFrom = HashSet<Int>()
        val seenTo = HashSet<Int>()
        for (m in migrations) {
            if (!seenFrom.add(m.fromVersion)) {
                throw InvalidConfigMigrationChainException(
                    "Duplicate migration fromVersion=${m.fromVersion} in $scope scope",
                )
            }
            if (!seenTo.add(m.toVersion)) {
                throw InvalidConfigMigrationChainException(
                    "Duplicate migration toVersion=${m.toVersion} in $scope scope",
                )
            }
        }
        val sorted = migrations.sortedBy { it.fromVersion }
        for (i in 0 until sorted.lastIndex) {
            val current = sorted[i]
            val next = sorted[i + 1]
            if (current.toVersion != next.fromVersion) {
                throw InvalidConfigMigrationChainException(
                    "Discontiguous migration chain in $scope scope: ${current.fromVersion}->${current.toVersion} followed by ${next.fromVersion}->${next.toVersion}",
                )
            }
        }
        return sorted
    }
}

/** A single versioned schema migration step for either [ConfigScope.Device] or [ConfigScope.Account]. */
public data class ConfigMigration(
    public val fromVersion: Int,
    public val toVersion: Int,
    public val scope: ConfigScope,
    public val migrate: (MigrationTx) -> Unit,
) {
    init {
        require(fromVersion >= 0) { "fromVersion must be >= 0" }
        require(toVersion > fromVersion) { "toVersion ($toVersion) must be > fromVersion ($fromVersion)" }
    }
}

/** Standard cross-platform v0 -> v1 migration steps derived from `ClientConfigKeys`. */
public object ClientConfigMigrations {
    public const val CURRENT_SCHEMA_VERSION: Int = 1

    /**
     * Builds the canonical v0 -> v1 migration steps for both Device and Account scopes.
     *
     * - Preserves legacy keys on v0 -> v1 for rollback and cold-process compatibility.
     * - Normalizes enum aliases (`centered -> center`, `xl -> extraLarge`), unit changes
     *   (`lastCheckedAt` seconds -> ms), and structural upgrades (`update_ignored_version`
     *   single string -> sorted `StringList`, `shared_device_colors` JSON string -> `StringMap`).
     * - Uses `claimDeviceLegacyKey` for flat Device -> Account legacy keys so only the first
     *   account inherits them (zero cross-account bleed).
     */
    public fun standardV0ToV1(
        platform: String = "android",
        extraDeviceMigrator: ((MigrationTx) -> Unit)? = null,
        extraAccountMigrator: ((MigrationTx) -> Unit)? = null,
    ): List<ConfigMigration> {
        val onlyWhenBgKey = ClientConfigKeys.notificationsOnlyWhenBackground(platform)
        val deviceMigration = ConfigMigration(
            fromVersion = 0,
            toVersion = CURRENT_SCHEMA_VERSION,
            scope = ConfigScope.Device,
        ) { tx ->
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
            tx.migrateKeyIfAbsent(ClientConfigKeys.connectionServerUrl)
            tx.migrateKeyIfAbsent(ClientConfigKeys.connectionWebOrigin)
            tx.migrateKeyIfAbsent(ClientConfigKeys.connectionLanOnlyMode)
            tx.migrateKeyIfAbsent(ClientConfigKeys.appPrivacyConsented)
            tx.migrateKeyIfAbsent(ClientConfigKeys.appOnboardingSeen)
            tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryEnabled)
            tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryAnonId)
            tx.migrateKeyIfAbsent(ClientConfigKeys.telemetryAnonIdMonth)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesAllowPrerelease)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesAutoDownload)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesIgnoredVersions)
            tx.migrateKeyIfAbsent(ClientConfigKeys.updatesLastCheckedAtMs)
            extraDeviceMigrator?.invoke(tx)
        }

        val accountMigration = ConfigMigration(
            fromVersion = 0,
            toVersion = CURRENT_SCHEMA_VERSION,
            scope = ConfigScope.Account,
        ) { tx ->
            tx.migrateKeyIfAbsent(ClientConfigKeys.notificationsSharedActivity)
            tx.migrateKeyIfAbsent(ClientConfigKeys.workspaceSharedDeviceColors)
            extraAccountMigrator?.invoke(tx)
        }

        return listOf(deviceMigration, accountMigration)
    }
}
