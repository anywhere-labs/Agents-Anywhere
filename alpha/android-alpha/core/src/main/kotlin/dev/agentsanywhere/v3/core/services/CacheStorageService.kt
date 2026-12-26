/*
 * Cordis-Lite v0.3 Layer 2 peripheral `CacheStorageService` contract, strict key/namespace
 * path-traversal validator (`CacheStorageKeyValidator`), lightweight `NamespacedCacheStorage`
 * view, `CacheStore` adapter, and deterministic `InMemoryCacheStorage` test driver.
 *
 * Designed for large offline snapshot blobs (devices, session slices, subscription usage) with
 * 0ms cold-start warm preload and strict multi-account namespace isolation across Android, iOS,
 * and future HarmonyOS `@ohos.file.fs` drivers.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.cache.CacheStore
import dev.agentsanywhere.v3.core.push.NotificationEventId
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.write

/** Thrown when a `namespace` or `key` violates [CacheStorageKeyValidator] path-safety rules. */
public class InvalidCacheStorageKeyException(message: String) : IllegalArgumentException(message)

/**
 * Path-traversal and filesystem-safety validator shared by all [CacheStorageService] drivers.
 *
 * Rejects blank identifiers, `.` / `..` segments (including any `..` substring), forward or
 * backward slashes (`/` / `\`), NUL bytes, ASCII control characters (`< 0x20` or `0x7F`), and
 * segments exceeding [MAX_SEGMENT_BYTES] UTF-8 bytes.
 */
public object CacheStorageKeyValidator {
    public const val MAX_SEGMENT_BYTES: Int = 255

    public fun validateNamespace(namespace: String): String =
        validateSegment(namespace, kind = "namespace")

    public fun validateKey(key: String): String =
        validateSegment(key, kind = "key")

    /**
     * Collision-free, deterministic, cross-platform identical account cache namespace encoder:
     * `<readableSafePrefix>--<sha256_32hex>` (128-bit SHA-256 hex digest of raw UTF-8 bytes).
     *
     * Guarantees:
     * - Strictly `[A-Za-z0-9_-]` ASCII bytes (35–66 chars, always well below [MAX_SEGMENT_BYTES]).
     * - Zero collisions for `"a:b"` / `"a_b"` / `"a..b"` / `"ab"`, case variants (even on
     *   case-insensitive filesystems), Unicode, and >250-char strings differing only at the end.
     * - Byte-for-byte identical output across Android, iOS, and future HarmonyOS drivers.
     */
    public fun accountNamespace(rawAccountId: String): String {
        val rawBytes = rawAccountId.toByteArray(Charsets.UTF_8)
        val digestHex = NotificationEventId.sha256Hex(rawAccountId).take(32)
        val buf = StringBuilder(minOf(rawBytes.size, 64))
        var lastDash = false
        for (byte in rawBytes) {
            val u = byte.toInt() and 0xFF
            val isWord = (u in 'A'.code..'Z'.code) ||
                (u in 'a'.code..'z'.code) ||
                (u in '0'.code..'9'.code) ||
                u == '_'.code
            if (isWord) {
                buf.append(u.toChar())
                lastDash = false
            } else if (buf.isNotEmpty() && !lastDash) {
                buf.append('-')
                lastDash = true
            }
        }
        val prefix = buf.toString()
            .trim('-')
            .take(32)
            .trimEnd('-')
            .ifEmpty { "acct" }
        return validateNamespace("$prefix--$digestHex")
    }

    /**
     * Deterministically maps an arbitrary scope identifier into a validated, collision-free,
     * filesystem-safe namespace. Blank identifiers fall back to [fallback]; all non-blank inputs
     * delegate to [accountNamespace] so distinct identifiers never share a cache directory.
     */
    public fun sanitizeNamespace(raw: String, fallback: String = "default"): String {
        val safeFallback = validateNamespace(fallback)
        if (raw.isBlank()) return safeFallback
        return accountNamespace(raw)
    }

    /**
     * Losslessly encodes an already-validated namespace or key into a single safe path segment.
     * Characters in `[A-Za-z0-9._-]` pass through unchanged (preserving existing on-disk filenames),
     * while any other allowed character (such as `:` in `"account:u1"` or `%`) is percent-encoded.
     */
    public fun encodeFileSegment(validated: String, kind: String = "key"): String {
        validateSegment(validated, kind)
        val out = StringBuilder(validated.length)
        for (byte in validated.toByteArray(Charsets.UTF_8)) {
            val u = byte.toInt() and 0xFF
            val isUnreserved = (u in 'A'.code..'Z'.code) ||
                (u in 'a'.code..'z'.code) ||
                (u in '0'.code..'9'.code) ||
                u == '.'.code ||
                u == '_'.code ||
                u == '-'.code
            if (isUnreserved) {
                out.append(u.toChar())
            } else {
                out.append('%')
                out.append(HEX_CHARS[(u ushr 4) and 0x0F])
                out.append(HEX_CHARS[u and 0x0F])
            }
        }
        val encoded = out.toString()
        if (encoded.length > MAX_SEGMENT_BYTES) {
            throw InvalidCacheStorageKeyException("Encoded cache $kind exceeds $MAX_SEGMENT_BYTES bytes")
        }
        return encoded
    }

    /** Reverses [encodeFileSegment], returning `null` if [encoded] contains malformed escapes. */
    public fun decodeFileSegment(encoded: String): String? {
        if (encoded.isEmpty()) return null
        val bytes = ByteArrayOutputStream(encoded.length)
        var i = 0
        while (i < encoded.length) {
            val ch = encoded[i]
            if (ch == '%') {
                if (i + 2 >= encoded.length) return null
                val hi = hexDigit(encoded[i + 1])
                val lo = hexDigit(encoded[i + 2])
                if (hi < 0 || lo < 0) return null
                bytes.write((hi shl 4) or lo)
                i += 3
            } else {
                bytes.write(ch.code and 0xFF)
                i += 1
            }
        }
        val decoded = bytes.toByteArray().toString(Charsets.UTF_8)
        return runCatching { validateSegment(decoded, "key") }.getOrNull()
    }

    private fun validateSegment(value: String, kind: String): String {
        if (value.isBlank()) {
            throw InvalidCacheStorageKeyException("Cache $kind must not be blank")
        }
        if (value == "." || value == ".." || value.contains("..")) {
            throw InvalidCacheStorageKeyException("Cache $kind must not contain path traversal ('..'): '$value'")
        }
        for (ch in value) {
            if (ch == '/' || ch == '\\') {
                throw InvalidCacheStorageKeyException("Cache $kind must not contain path separators: '$value'")
            }
            if (ch == '\u0000' || ch.code < 0x20 || ch.code == 0x7F) {
                throw InvalidCacheStorageKeyException("Cache $kind must not contain control characters")
            }
        }
        if (value.toByteArray(Charsets.UTF_8).size > MAX_SEGMENT_BYTES) {
            throw InvalidCacheStorageKeyException("Cache $kind exceeds $MAX_SEGMENT_BYTES UTF-8 bytes")
        }
        return value
    }

    private fun hexDigit(ch: Char): Int = when (ch) {
        in '0'..'9' -> ch - '0'
        in 'A'..'F' -> 10 + (ch - 'A')
        in 'a'..'f' -> 10 + (ch - 'a')
        else -> -1
    }

    private val HEX_CHARS = charArrayOf(
        '0', '1', '2', '3', '4', '5', '6', '7',
        '8', '9', 'A', 'B', 'C', 'D', 'E', 'F',
    )
}

/**
 * Layer 2 peripheral service for namespaced, non-secret offline snapshot persistence.
 *
 * Implementations MUST:
 * - Validate `namespace` and `key` with [CacheStorageKeyValidator] before any I/O.
 * - Isolate namespaces strictly so `clear(namespace)` never touches sibling namespaces.
 * - Perform atomic writes (`temp + atomic rename`) in file-backed drivers.
 * - Return `null` gracefully when an entry is missing or corrupted on disk (never crash reads).
 */
public interface CacheStorageService {
    public fun readBytes(namespace: String, key: String): ByteArray?
    public fun writeBytes(namespace: String, key: String, data: ByteArray)
    public fun remove(namespace: String, key: String)
    public fun clear(namespace: String)
    public fun listKeys(namespace: String): List<String>

    public fun readText(namespace: String, key: String): String? =
        readBytes(namespace, key)?.toString(Charsets.UTF_8)

    public fun writeText(namespace: String, key: String, text: String) {
        writeBytes(namespace, key, text.toByteArray(Charsets.UTF_8))
    }

    public fun forNamespace(namespace: String): NamespacedCacheStorage =
        NamespacedCacheStorage(
            storage = this,
            namespace = CacheStorageKeyValidator.validateNamespace(namespace),
        )
}

/** Lightweight immutable view pinned to a single validated [namespace]. */
public class NamespacedCacheStorage(
    private val storage: CacheStorageService,
    public val namespace: String,
) {
    init {
        CacheStorageKeyValidator.validateNamespace(namespace)
    }

    public fun readBytes(key: String): ByteArray? = storage.readBytes(namespace, key)
    public fun writeBytes(key: String, data: ByteArray) = storage.writeBytes(namespace, key, data)
    public fun readText(key: String): String? = storage.readText(namespace, key)
    public fun writeText(key: String, text: String) = storage.writeText(namespace, key, text)
    public fun remove(key: String) = storage.remove(namespace, key)
    public fun clear() = storage.clear(namespace)
    public fun listKeys(): List<String> = storage.listKeys(namespace)

    /**
     * Adapts this namespace into the legacy [CacheStore] text interface used by [LocalCache] and
     * [SubscriptionUsageStore]. Defaults to appending `".json"` so existing Android on-disk files
     * (`devices.json`, `slice_*.json`, `subscription_usage_cache_v1.json`) stay 100% compatible.
     */
    public fun asCacheStore(keySuffix: String = ".json"): CacheStore =
        CacheStorageStoreAdapter(this, keySuffix)
}

private class CacheStorageStoreAdapter(
    private val namespaced: NamespacedCacheStorage,
    private val keySuffix: String,
) : CacheStore {
    private fun effectiveKey(key: String): String {
        CacheStorageKeyValidator.validateKey(key)
        return if (keySuffix.isNotEmpty() && !key.endsWith(keySuffix)) "$key$keySuffix" else key
    }

    override fun read(key: String): String? = namespaced.readText(effectiveKey(key))
    override fun write(key: String, value: String) = namespaced.writeText(effectiveKey(key), value)
    override fun delete(key: String) = namespaced.remove(effectiveKey(key))
    override fun clear() = namespaced.clear()
}

/**
 * Pure JVM thread-safe in-memory [CacheStorageService] test driver with operation counters and
 * write fault injection. Enforces identical [CacheStorageKeyValidator] rules as production drivers.
 */
public class InMemoryCacheStorage : CacheStorageService {
    private val lock = ReentrantReadWriteLock()
    private val store = LinkedHashMap<String, LinkedHashMap<String, ByteArray>>()
    private val readCounter = AtomicLong(0L)
    private val writeCounter = AtomicLong(0L)
    private val removeCounter = AtomicLong(0L)
    private val clearCounter = AtomicLong(0L)
    private val listCounter = AtomicLong(0L)

    @Volatile
    private var injectedWriteError: Throwable? = null

    public val readCount: Long get() = readCounter.get()
    public val writeCount: Long get() = writeCounter.get()
    public val removeCount: Long get() = removeCounter.get()
    public val clearCount: Long get() = clearCounter.get()
    public val listCount: Long get() = listCounter.get()

    public fun injectWriteError(error: Throwable?) {
        injectedWriteError = error
    }

    public fun resetStats() {
        readCounter.set(0L)
        writeCounter.set(0L)
        removeCounter.set(0L)
        clearCounter.set(0L)
        listCounter.set(0L)
    }

    public fun namespaces(): Set<String> = lock.read { store.keys.toSet() }

    override fun readBytes(namespace: String, key: String): ByteArray? {
        val validNs = CacheStorageKeyValidator.validateNamespace(namespace)
        val validKey = CacheStorageKeyValidator.validateKey(key)
        readCounter.incrementAndGet()
        return lock.read { store[validNs]?.get(validKey)?.copyOf() }
    }

    override fun writeBytes(namespace: String, key: String, data: ByteArray) {
        val validNs = CacheStorageKeyValidator.validateNamespace(namespace)
        val validKey = CacheStorageKeyValidator.validateKey(key)
        writeCounter.incrementAndGet()
        injectedWriteError?.let { throw it }
        val copy = data.copyOf()
        lock.write {
            store.getOrPut(validNs) { LinkedHashMap() }[validKey] = copy
        }
    }

    override fun remove(namespace: String, key: String) {
        val validNs = CacheStorageKeyValidator.validateNamespace(namespace)
        val validKey = CacheStorageKeyValidator.validateKey(key)
        removeCounter.incrementAndGet()
        lock.write {
            val bucket = store[validNs] ?: return@write
            bucket.remove(validKey)
            if (bucket.isEmpty()) store.remove(validNs)
        }
    }

    override fun clear(namespace: String) {
        val validNs = CacheStorageKeyValidator.validateNamespace(namespace)
        clearCounter.incrementAndGet()
        lock.write {
            store.remove(validNs)
        }
    }

    override fun listKeys(namespace: String): List<String> {
        val validNs = CacheStorageKeyValidator.validateNamespace(namespace)
        listCounter.incrementAndGet()
        return lock.read {
            store[validNs]?.keys?.sorted() ?: emptyList()
        }
    }
}
