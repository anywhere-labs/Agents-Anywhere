/*
 * Canonical Cordis-Lite Layer 2 peripheral service (`KvStorageService`) for non-sensitive,
 * structured local key-value persistence with synchronous boot hydration and async write-back.
 *
 * 1:1 mirror of iOS `AAClientCore/Services/KvStorageService.swift`.
 *
 * Security boundary: `KvStorageService` is strictly for non-sensitive client preferences and UI
 * state. Credentials, OAuth tokens, E2EE keys, and Sync PINs MUST live in `SecretStoreService`.
 */
package dev.agentsanywhere.v3.core.services

import java.util.concurrent.atomic.AtomicInteger

/** Typed non-sensitive value persisted by [KvStorageService]. */
public sealed interface KvValue {
    public data class BoolValue(public val value: Boolean) : KvValue
    public data class Int64Value(public val value: Long) : KvValue
    public data class DoubleValue(public val value: Double) : KvValue
    public data class StringValue(public val value: String) : KvValue
    public data class StringListValue(public val value: List<String>) : KvValue
    public data class StringMapValue(public val value: Map<String, String>) : KvValue

    public val asBool: Boolean?
        get() = (this as? BoolValue)?.value

    public val asInt64: Long?
        get() = when (this) {
            is Int64Value -> value
            is DoubleValue -> if (value.isFinite()) value.toLong() else null
            else -> null
        }

    public val asDouble: Double?
        get() = when (this) {
            is DoubleValue -> value
            is Int64Value -> value.toDouble()
            else -> null
        }

    public val asString: String?
        get() = (this as? StringValue)?.value

    public val asStringList: List<String>?
        get() = (this as? StringListValue)?.value

    public val asStringMap: Map<String, String>?
        get() = (this as? StringMapValue)?.value
}

/**
 * Platform-agnostic Layer 2 key-value storage backend.
 *
 * Implementations back this with Android `SharedPreferences`, iOS `UserDefaults`, Web
 * `localStorage`, Desktop JSON store, or [InMemoryKvStorage] for pure unit tests.
 */
public interface KvStorageService {
    /**
     * Synchronously loads all key-value entries in [namespace] for zero-flicker cold-start
     * hydration. Returns `null` only for purely asynchronous storage backends (e.g. DataStore /
     * ArkData), in which case callers fall back to [loadAll].
     */
    public fun loadAllSync(namespace: String): Map<String, KvValue>?

    /** Asynchronously loads all key-value entries in [namespace]. */
    public suspend fun loadAll(namespace: String): Map<String, KvValue>

    /** Asynchronously persists [value] under [key] within [namespace]. */
    public suspend fun set(namespace: String, key: String, value: KvValue)

    /** Asynchronously removes [key] from [namespace]. */
    public suspend fun remove(namespace: String, key: String)

    /** Flushes any pending platform writes to durable storage (optionally scoped to [namespace]). */
    public suspend fun flush(namespace: String? = null)
}

/**
 * Pure JVM thread-safe in-memory [KvStorageService] for unit, contract, and app-entry tests.
 *
 * Supports optional write counters (`writeCount`, `removeCount`, `flushCount`) so tests can verify
 * write-once legacy migration backfill and dispose-time flush guarantees deterministically.
 */
public class InMemoryKvStorage(
    initialData: Map<String, Map<String, KvValue>> = emptyMap(),
) : KvStorageService {
    private val lock = Any()
    private val namespaces: MutableMap<String, MutableMap<String, KvValue>> = LinkedHashMap()
    private val writes = AtomicInteger(0)
    private val removes = AtomicInteger(0)
    private val flushes = AtomicInteger(0)

    init {
        for ((ns, entries) in initialData) {
            namespaces[ns] = LinkedHashMap(entries)
        }
    }

    public val writeCount: Int get() = writes.get()
    public val removeCount: Int get() = removes.get()
    public val flushCount: Int get() = flushes.get()

    /** Test helper to synchronously seed entries into [namespace] before hydration. */
    public fun seed(namespace: String, entries: Map<String, KvValue>) {
        synchronized(lock) {
            val map = namespaces.getOrPut(namespace) { LinkedHashMap() }
            map.putAll(entries)
        }
    }

    /** Test helper to synchronously inspect the current snapshot of [namespace]. */
    public fun snapshot(namespace: String): Map<String, KvValue> = synchronized(lock) {
        namespaces[namespace]?.toMap() ?: emptyMap()
    }

    /** Test helper to synchronously inspect a single key in [namespace]. */
    public fun rawValue(namespace: String, key: String): KvValue? = synchronized(lock) {
        namespaces[namespace]?.get(key)
    }

    override fun loadAllSync(namespace: String): Map<String, KvValue> = synchronized(lock) {
        namespaces[namespace]?.toMap() ?: emptyMap()
    }

    override suspend fun loadAll(namespace: String): Map<String, KvValue> = loadAllSync(namespace)

    override suspend fun set(namespace: String, key: String, value: KvValue) {
        synchronized(lock) {
            namespaces.getOrPut(namespace) { LinkedHashMap() }[key] = value
        }
        writes.incrementAndGet()
    }

    override suspend fun remove(namespace: String, key: String) {
        synchronized(lock) {
            namespaces[namespace]?.remove(key)
        }
        removes.incrementAndGet()
    }

    override suspend fun flush(namespace: String?) {
        flushes.incrementAndGet()
    }
}
