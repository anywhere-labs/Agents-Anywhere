/*
 * Cordis-Lite v0.3 peripheral async `SecretStoreService` contract, Android `SecureStore` adapter
 * (`SecureStoreAdapter`), and deterministic in-memory test driver (`InMemorySecretStoreService`).
 *
 * Invariants:
 * - Strictly async (`suspend`) so hardware-backed Keystore Binder IPC runs on `ioDispatcher` and
 *   never blocks the Android Main thread.
 * - OWASP hygiene: never logs or includes secret values in `toString()` or diagnostics.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.security.SecureStore
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap

public interface SecretStoreService {
    public suspend fun get(key: String): String?
    public suspend fun set(key: String, value: String)
    public suspend fun remove(key: String)
}

/**
 * Adapts a legacy synchronous [SecureStore] (e.g. Android Keystore `KeystoreSecureStore` or
 * `InMemorySecureStore`) to the async [SecretStoreService] contract on [ioDispatcher].
 */
public class SecureStoreAdapter(
    internal val underlying: SecureStore,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) : SecretStoreService {

    override suspend fun get(key: String): String? = withContext(ioDispatcher) {
        underlying.get(key)
    }

    override suspend fun set(key: String, value: String) {
        withContext(ioDispatcher) {
            underlying.put(key, value)
        }
    }

    override suspend fun remove(key: String) {
        withContext(ioDispatcher) {
            underlying.remove(key)
        }
    }
}

/** Pure in-memory async [SecretStoreService] test driver. */
public class InMemorySecretStoreService(
    initial: Map<String, String> = emptyMap(),
) : SecretStoreService {
    private val map = ConcurrentHashMap<String, String>(initial)

    override suspend fun get(key: String): String? = map[key]

    override suspend fun set(key: String, value: String) {
        map[key] = value
    }

    override suspend fun remove(key: String) {
        map.remove(key)
    }

    public fun snapshotKeys(): Set<String> = map.keys.toSet()

    public fun clear() {
        map.clear()
    }

    override fun toString(): String = "InMemorySecretStoreService(keyCount=${map.size})"
}
