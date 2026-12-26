/*
 * Typed local configuration key descriptors, scope/storage metadata, and sensitive-key denylist
 * guard implementing `alpha/contracts/aa-v3/client-config.json`.
 *
 * 1:1 mirror of iOS `AAClientCore/Config/ConfigKey.swift`.
 */
package dev.agentsanywhere.v3.core.config

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.services.KvValue
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlin.math.roundToLong

/** Lifecycle & isolation scope of a [ConfigKey]. */
public enum class ConfigScope {
    /** Persisted once per device/install under the `"device"` namespace. */
    Device,

    /** Persisted per authenticated account under `"account:<accountId>"`; isolated across accounts. */
    Account,

    /**
     * Entity-relative key whose storage key is automatically prefixed by the active
     * `LocalConfigDomain.scoped(prefix, scope)` view (e.g. `"device.<id>.<key>"` or
     * `"device.<id>.conv.<sid>.<key>"`) inside that view's partition (`device` or `account:<id>`).
     */
    Scoped,
}

/** Underlying storage partition hint (e.g. standard preferences vs iOS App Group suite). */
public enum class ConfigStorageDomain {
    Device,
    Account,
    AppGroup,
}

/** Thrown when a caller attempts to declare, read, or write a credential-like key in [LocalConfigService]. */
public class SensitiveConfigKeyException(
    public val keyId: String,
) : IllegalArgumentException(
    "Refusing to store or read sensitive key '$keyId' in LocalConfigService; use SecretStoreService instead",
)

/** Thrown when a caller attempts to declare, read, or write a reserved `__config.*` meta key. */
public class ReservedConfigMetaKeyException(
    public val keyId: String,
) : IllegalArgumentException(
    "Refusing to access reserved internal config meta key '$keyId' directly",
)

/** Runtime denylist guard blocking credentials/secrets and reserved `__config.*` meta keys. */
public object ConfigKeySecurity {
    public const val META_PREFIX: String = "__config."

    public val DENYLIST: List<String> = listOf(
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
    )

    public fun isReservedMetaKeyId(keyId: String): Boolean =
        keyId.trim().startsWith(META_PREFIX)

    public fun isSensitiveKeyId(keyId: String): Boolean {
        val lower = keyId.trim().lowercase()
        if (lower.isEmpty()) return false
        return DENYLIST.any { lower.contains(it) }
    }

    public fun assertSafeKeyId(keyId: String) {
        if (isReservedMetaKeyId(keyId)) {
            throw ReservedConfigMetaKeyException(keyId)
        }
        if (isSensitiveKeyId(keyId)) {
            throw SensitiveConfigKeyException(keyId)
        }
    }
}

/** Type-erased handle to a [ConfigKey] for grouping and multi-key observation (`watchGroup`). */
public interface AnyConfigKey {
    public val id: String
    public val scope: ConfigScope
    public val storageDomain: ConfigStorageDomain
    public val legacyKeys: List<String>
    public val isChromePref: Boolean
    public val securityCheckId: String
}

/**
 * Strongly typed descriptor for a non-sensitive client local configuration entry.
 *
 * Encapsulates canonical key ID, scope, default value, legacy key fallback(s), codec, and
 * value normalization (enum allowlists, alias rewriting, list deduplication, timestamp scaling).
 */
public class ConfigKey<T>(
    override val id: String,
    override val scope: ConfigScope = ConfigScope.Device,
    override val storageDomain: ConfigStorageDomain =
        if (scope == ConfigScope.Account) ConfigStorageDomain.Account else ConfigStorageDomain.Device,
    public val defaultValue: T,
    override val legacyKeys: List<String> = emptyList(),
    public val dynamicLegacyKeys: ((accountId: String) -> List<String>)? = null,
    override val isChromePref: Boolean = false,
    override val securityCheckId: String = id,
    public val decode: (KvValue) -> T?,
    public val encode: (T) -> KvValue?,
    public val normalize: (T) -> T = { it },
) : AnyConfigKey {
    init {
        require(id.isNotBlank()) { "ConfigKey.id must not be blank" }
        ConfigKeySecurity.assertSafeKeyId(securityCheckId)
    }

    public fun decodeRaw(raw: KvValue): T? = decode(raw)?.let(normalize)

    public companion object {
        private const val EPOCH_SECONDS_THRESHOLD_LONG: Long = 100_000_000_000L
        private const val EPOCH_SECONDS_THRESHOLD_DOUBLE: Double = 100_000_000_000.0

        public fun string(
            id: String,
            defaultValue: String,
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            dynamicLegacyKeys: ((String) -> List<String>)? = null,
            isChromePref: Boolean = false,
            securityCheckId: String = id,
            normalize: (String) -> String = { it },
        ): ConfigKey<String> = ConfigKey(
            id = id,
            scope = scope,
            storageDomain = storageDomain,
            defaultValue = defaultValue,
            legacyKeys = legacyKeys,
            dynamicLegacyKeys = dynamicLegacyKeys,
            isChromePref = isChromePref,
            securityCheckId = securityCheckId,
            decode = { raw -> raw.asString },
            encode = { value -> KvValue.StringValue(value) },
            normalize = normalize,
        )

        public fun nullableString(
            id: String,
            defaultValue: String? = null,
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            dynamicLegacyKeys: ((String) -> List<String>)? = null,
            isChromePref: Boolean = false,
            securityCheckId: String = id,
            normalize: (String?) -> String? = { it?.trim()?.takeIf(String::isNotEmpty) },
        ): ConfigKey<String?> = ConfigKey(
            id = id,
            scope = scope,
            storageDomain = storageDomain,
            defaultValue = defaultValue,
            legacyKeys = legacyKeys,
            dynamicLegacyKeys = dynamicLegacyKeys,
            isChromePref = isChromePref,
            securityCheckId = securityCheckId,
            decode = { raw -> raw.asString?.trim()?.takeIf(String::isNotEmpty) },
            encode = { value -> value?.trim()?.takeIf(String::isNotEmpty)?.let(KvValue::StringValue) },
            normalize = normalize,
        )

        public fun enumString(
            id: String,
            defaultValue: String,
            allowedValues: Set<String>,
            aliases: Map<String, String> = emptyMap(),
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            isChromePref: Boolean = false,
        ): ConfigKey<String> {
            val normalizeFn: (String) -> String = { raw ->
                val trimmed = raw.trim()
                val mapped = aliases[trimmed] ?: trimmed
                if (mapped in allowedValues) mapped else defaultValue
            }
            return ConfigKey(
                id = id,
                scope = scope,
                storageDomain = storageDomain,
                defaultValue = defaultValue,
                legacyKeys = legacyKeys,
                isChromePref = isChromePref,
                decode = { raw -> raw.asString?.let(normalizeFn) },
                encode = { value -> KvValue.StringValue(normalizeFn(value)) },
                normalize = normalizeFn,
            )
        }

        public fun boolean(
            id: String,
            defaultValue: Boolean,
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            dynamicLegacyKeys: ((String) -> List<String>)? = null,
            isChromePref: Boolean = false,
            securityCheckId: String = id,
        ): ConfigKey<Boolean> = ConfigKey(
            id = id,
            scope = scope,
            storageDomain = storageDomain,
            defaultValue = defaultValue,
            legacyKeys = legacyKeys,
            dynamicLegacyKeys = dynamicLegacyKeys,
            isChromePref = isChromePref,
            securityCheckId = securityCheckId,
            decode = { raw ->
                when (raw) {
                    is KvValue.BoolValue -> raw.value
                    is KvValue.Int64Value -> raw.value != 0L
                    is KvValue.StringValue -> when (raw.value.trim().lowercase()) {
                        "true", "1" -> true
                        "false", "0" -> false
                        else -> null
                    }
                    else -> null
                }
            },
            encode = { value -> KvValue.BoolValue(value) },
        )

        public fun nullableBoolean(
            id: String,
            defaultValue: Boolean? = null,
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            isChromePref: Boolean = false,
        ): ConfigKey<Boolean?> = ConfigKey(
            id = id,
            scope = scope,
            storageDomain = storageDomain,
            defaultValue = defaultValue,
            legacyKeys = legacyKeys,
            isChromePref = isChromePref,
            decode = { raw ->
                when (raw) {
                    is KvValue.BoolValue -> raw.value
                    is KvValue.Int64Value -> raw.value != 0L
                    is KvValue.StringValue -> when (raw.value.trim().lowercase()) {
                        "true", "1" -> true
                        "false", "0" -> false
                        else -> null
                    }
                    else -> null
                }
            },
            encode = { value -> value?.let(KvValue::BoolValue) },
        )

        public fun nullableEpochMs(
            id: String,
            defaultValue: Long? = null,
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            isChromePref: Boolean = false,
        ): ConfigKey<Long?> = ConfigKey(
            id = id,
            scope = scope,
            storageDomain = storageDomain,
            defaultValue = defaultValue,
            legacyKeys = legacyKeys,
            isChromePref = isChromePref,
            decode = { raw -> decodeEpochMs(raw) },
            encode = { value -> value?.takeIf { it > 0L }?.let(KvValue::Int64Value) },
            normalize = { value -> value?.takeIf { it > 0L } },
        )

        public fun stringList(
            id: String,
            defaultValue: List<String> = emptyList(),
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            isChromePref: Boolean = false,
            sortedDistinct: Boolean = true,
        ): ConfigKey<List<String>> {
            val normalizeFn: (List<String>) -> List<String> = { items ->
                val cleaned = items.map { it.trim() }.filter { it.isNotEmpty() }
                if (sortedDistinct) cleaned.distinct().sorted() else cleaned
            }
            return ConfigKey(
                id = id,
                scope = scope,
                storageDomain = storageDomain,
                defaultValue = defaultValue,
                legacyKeys = legacyKeys,
                isChromePref = isChromePref,
                decode = { raw ->
                    when (raw) {
                        is KvValue.StringListValue -> normalizeFn(raw.value)
                        is KvValue.StringValue -> {
                            val trimmed = raw.value.trim()
                            if (trimmed.isEmpty()) emptyList() else listOf(trimmed)
                        }
                        else -> null
                    }
                },
                encode = { value -> KvValue.StringListValue(normalizeFn(value)) },
                normalize = normalizeFn,
            )
        }

        public fun stringMap(
            id: String,
            defaultValue: Map<String, String> = emptyMap(),
            scope: ConfigScope = ConfigScope.Device,
            storageDomain: ConfigStorageDomain = defaultDomain(scope),
            legacyKeys: List<String> = emptyList(),
            dynamicLegacyKeys: ((String) -> List<String>)? = null,
            isChromePref: Boolean = false,
            normalizeEntry: ((key: String, value: String) -> String?)? = null,
        ): ConfigKey<Map<String, String>> {
            val normalizeFn: (Map<String, String>) -> Map<String, String> = { rawMap ->
                buildMap {
                    for ((k, v) in rawMap) {
                        val trimmedKey = k.trim()
                        if (trimmedKey.isEmpty()) continue
                        val resolved = if (normalizeEntry != null) {
                            normalizeEntry(trimmedKey, v)
                        } else {
                            v.trim().takeIf(String::isNotEmpty)
                        }
                        if (resolved != null) {
                            put(trimmedKey, resolved)
                        }
                    }
                }
            }
            return ConfigKey(
                id = id,
                scope = scope,
                storageDomain = storageDomain,
                defaultValue = defaultValue,
                legacyKeys = legacyKeys,
                dynamicLegacyKeys = dynamicLegacyKeys,
                isChromePref = isChromePref,
                decode = { raw ->
                    when (raw) {
                        is KvValue.StringMapValue -> normalizeFn(raw.value)
                        is KvValue.StringValue -> parseJsonStringMap(raw.value)?.let(normalizeFn)
                        else -> null
                    }
                },
                encode = { value -> KvValue.StringMapValue(normalizeFn(value)) },
                normalize = normalizeFn,
            )
        }

        /** Entity-relative boolean key intended for `LocalConfigDomain.scoped(prefix, scope)`. */
        public fun scopedBoolean(
            id: String,
            defaultValue: Boolean = false,
            legacyKeys: List<String> = emptyList(),
        ): ConfigKey<Boolean> = boolean(
            id = id,
            defaultValue = defaultValue,
            scope = ConfigScope.Scoped,
            legacyKeys = legacyKeys,
        )

        /** Entity-relative string key intended for `LocalConfigDomain.scoped(prefix, scope)`. */
        public fun scopedString(
            id: String,
            defaultValue: String = "",
            legacyKeys: List<String> = emptyList(),
        ): ConfigKey<String> = string(
            id = id,
            defaultValue = defaultValue,
            scope = ConfigScope.Scoped,
            legacyKeys = legacyKeys,
        )

        /** Dynamic boolean key validated against [prefix] so arbitrary runtime suffixes never false-positive. */
        public fun dynamicBoolean(
            prefix: String,
            suffix: String,
            defaultValue: Boolean = false,
            legacyKeys: List<String> = emptyList(),
        ): ConfigKey<Boolean> {
            ConfigKeySecurity.assertSafeKeyId(prefix)
            return boolean(
                id = "$prefix$suffix",
                defaultValue = defaultValue,
                scope = ConfigScope.Device,
                legacyKeys = legacyKeys,
                securityCheckId = prefix,
            )
        }

        /** Dynamic string key validated against [prefix] so arbitrary runtime suffixes never false-positive. */
        public fun dynamicString(
            prefix: String,
            suffix: String,
            defaultValue: String = "",
            legacyKeys: List<String> = emptyList(),
        ): ConfigKey<String> {
            ConfigKeySecurity.assertSafeKeyId(prefix)
            return string(
                id = "$prefix$suffix",
                defaultValue = defaultValue,
                scope = ConfigScope.Device,
                legacyKeys = legacyKeys,
                securityCheckId = prefix,
            )
        }

        private fun defaultDomain(scope: ConfigScope): ConfigStorageDomain =
            if (scope == ConfigScope.Account) ConfigStorageDomain.Account else ConfigStorageDomain.Device

        private fun decodeEpochMs(raw: KvValue): Long? = when (raw) {
            is KvValue.Int64Value -> scaleEpochLong(raw.value)
            is KvValue.DoubleValue -> scaleEpochDouble(raw.value)
            is KvValue.StringValue -> {
                val trimmed = raw.value.trim()
                trimmed.toLongOrNull()?.let(::scaleEpochLong)
                    ?: trimmed.toDoubleOrNull()?.let(::scaleEpochDouble)
            }
            else -> null
        }

        private fun scaleEpochLong(value: Long): Long? {
            if (value <= 0L) return null
            return if (value < EPOCH_SECONDS_THRESHOLD_LONG) value * 1000L else value
        }

        private fun scaleEpochDouble(value: Double): Long? {
            if (!value.isFinite() || value <= 0.0) return null
            return if (value < EPOCH_SECONDS_THRESHOLD_DOUBLE) {
                (value * 1000.0).roundToLong()
            } else {
                value.roundToLong()
            }
        }

        private fun parseJsonStringMap(raw: String): Map<String, String>? = runCatching {
            val obj = AAJson.parseToJsonElement(raw) as? JsonObject ?: return null
            buildMap {
                for ((k, v) in obj) {
                    val str = (v as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                    if (str != null) put(k, str)
                }
            }
        }.getOrNull()
    }
}
