/*
 * Android production Layer 2 `KvStorageService` backed by `SharedPreferences` (`aa.v3.prefs`).
 *
 * Reads via `prefs.all` (untyped map) to avoid `ClassCastException` on mixed legacy types
 * (`Boolean`, `Long`, `Int`, `Float`, `String`, `Set<String>`), encodes structured values
 * (`DoubleValue`, `StringListValue`, `StringMapValue`) with a self-describing versioned envelope,
 * executes writes on `ioDispatcher`, and commits durably in `flush()`.
 */
package dev.agentsanywhere.v3.data

import android.content.SharedPreferences
import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.config.LocalConfigService
import dev.agentsanywhere.v3.core.services.KvStorageService
import dev.agentsanywhere.v3.core.services.KvValue
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put

public class SharedPreferencesKvStorage(
    private val prefs: SharedPreferences,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : KvStorageService {

    override fun loadAllSync(namespace: String): Map<String, KvValue> {
        val allEntries: Map<String, *> = prefs.all
        if (allEntries.isEmpty()) return emptyMap()
        val result = LinkedHashMap<String, KvValue>()
        if (namespace == LocalConfigService.DEVICE_NAMESPACE) {
            for ((rawKey, rawVal) in allEntries) {
                if (rawKey.startsWith(ACCOUNT_STORAGE_PREFIX) || rawKey.startsWith(CUSTOM_NS_STORAGE_PREFIX)) {
                    continue
                }
                decodeRawValue(rawVal)?.let { result[rawKey] = it }
            }
        } else {
            val prefix = storagePrefixFor(namespace)
            for ((rawKey, rawVal) in allEntries) {
                if (!rawKey.startsWith(prefix)) continue
                val logicalKey = rawKey.removePrefix(prefix)
                if (logicalKey.isEmpty()) continue
                decodeRawValue(rawVal)?.let { result[logicalKey] = it }
            }
        }
        return result
    }

    override suspend fun loadAll(namespace: String): Map<String, KvValue> =
        withContext(ioDispatcher) { loadAllSync(namespace) }

    override suspend fun set(namespace: String, key: String, value: KvValue) {
        val physicalKey = physicalKeyFor(namespace, key)
        withContext(ioDispatcher) {
            prefs.edit().apply {
                putKvValue(this, physicalKey, value)
            }.apply()
        }
    }

    override suspend fun remove(namespace: String, key: String) {
        val physicalKey = physicalKeyFor(namespace, key)
        withContext(ioDispatcher) {
            prefs.edit().remove(physicalKey).apply()
        }
    }

    override suspend fun flush(namespace: String?) {
        withContext(ioDispatcher) {
            if (!prefs.edit().commit()) {
                throw IOException("SharedPreferences.Editor.commit() returned false")
            }
        }
    }

    public companion object {
        internal const val ACCOUNT_STORAGE_PREFIX: String = "acct::"
        internal const val CUSTOM_NS_STORAGE_PREFIX: String = "ns::"

        private const val ENVELOPE_LIST_PREFIX: String = "__aa_kv_v1__:list:"
        private const val ENVELOPE_MAP_PREFIX: String = "__aa_kv_v1__:map:"
        private const val ENVELOPE_DOUBLE_PREFIX: String = "__aa_kv_v1__:double:"

        public fun storagePrefixFor(namespace: String): String = when {
            namespace == LocalConfigService.DEVICE_NAMESPACE -> ""
            namespace.startsWith(LocalConfigService.ACCOUNT_NAMESPACE_PREFIX) -> {
                val accountId = namespace.removePrefix(LocalConfigService.ACCOUNT_NAMESPACE_PREFIX)
                "$ACCOUNT_STORAGE_PREFIX$accountId::"
            }
            else -> "$CUSTOM_NS_STORAGE_PREFIX$namespace::"
        }

        public fun physicalKeyFor(namespace: String, key: String): String =
            "${storagePrefixFor(namespace)}$key"

        internal fun putKvValue(editor: SharedPreferences.Editor, key: String, value: KvValue) {
            when (value) {
                is KvValue.BoolValue -> editor.putBoolean(key, value.value)
                is KvValue.Int64Value -> editor.putLong(key, value.value)
                is KvValue.DoubleValue -> editor.putString(key, "$ENVELOPE_DOUBLE_PREFIX${value.value}")
                is KvValue.StringValue -> editor.putString(key, value.value)
                is KvValue.StringListValue -> {
                    val json = buildJsonArray {
                        for (item in value.value) add(JsonPrimitive(item))
                    }.toString()
                    editor.putString(key, "$ENVELOPE_LIST_PREFIX$json")
                }
                is KvValue.StringMapValue -> {
                    val json = buildJsonObject {
                        for ((k, v) in value.value) put(k, v)
                    }.toString()
                    editor.putString(key, "$ENVELOPE_MAP_PREFIX$json")
                }
            }
        }

        internal fun decodeRawValue(raw: Any?): KvValue? = when (raw) {
            null -> null
            is Boolean -> KvValue.BoolValue(raw)
            is Long -> KvValue.Int64Value(raw)
            is Int -> KvValue.Int64Value(raw.toLong())
            is Float -> KvValue.DoubleValue(raw.toDouble())
            is Double -> KvValue.DoubleValue(raw)
            is Set<*> -> KvValue.StringListValue(raw.filterIsInstance<String>().sorted())
            is String -> decodeStringOrEnvelope(raw)
            else -> null
        }

        private fun decodeStringOrEnvelope(raw: String): KvValue {
            if (raw.startsWith(ENVELOPE_LIST_PREFIX)) {
                val payload = raw.removePrefix(ENVELOPE_LIST_PREFIX)
                val parsed = runCatching {
                    val arr = AAJson.parseToJsonElement(payload) as? JsonArray ?: return@runCatching null
                    arr.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                }.getOrNull()
                if (parsed != null) return KvValue.StringListValue(parsed)
            } else if (raw.startsWith(ENVELOPE_MAP_PREFIX)) {
                val payload = raw.removePrefix(ENVELOPE_MAP_PREFIX)
                val parsed = runCatching {
                    val obj = AAJson.parseToJsonElement(payload) as? JsonObject ?: return@runCatching null
                    buildMap<String, String> {
                        for ((k, v) in obj) {
                            val str = (v as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull
                            if (str != null) put(k, str)
                        }
                    }
                }.getOrNull()
                if (parsed != null) return KvValue.StringMapValue(parsed)
            } else if (raw.startsWith(ENVELOPE_DOUBLE_PREFIX)) {
                val parsed = raw.removePrefix(ENVELOPE_DOUBLE_PREFIX).toDoubleOrNull()
                if (parsed != null && parsed.isFinite()) return KvValue.DoubleValue(parsed)
            }
            return KvValue.StringValue(raw)
        }
    }
}
