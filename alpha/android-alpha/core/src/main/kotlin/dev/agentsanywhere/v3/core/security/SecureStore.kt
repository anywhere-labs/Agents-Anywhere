package dev.agentsanywhere.v3.core.security

import io.github.t4wefan.meshcall.E2EKeyPair
import java.util.concurrent.ConcurrentHashMap

/**
 * Hardware-backed secret storage abstraction.
 * On Android, backed by Android Keystore AES-256-GCM (`KeystoreSecureStore`, `allowBackup = false`).
 * Secrets (Refresh Token, X25519 private key, TrustStore pins) NEVER cross into JS / WebView.
 */
interface SecureStore {
    fun get(key: String): String?
    fun put(key: String, value: String)
    fun remove(key: String)
}

/** Pure JVM in-memory implementation for deterministic unit tests. */
class InMemorySecureStore : SecureStore {
    private val map = ConcurrentHashMap<String, String>()

    override fun get(key: String): String? = map[key]
    override fun put(key: String, value: String) {
        map[key] = value
    }

    override fun remove(key: String) {
        map.remove(key)
    }
}

/**
 * Holds this installation's static X25519 key pair (`Noise_IK_25519_AESGCM_SHA256`).
 * Generated once on first use and persisted inside [SecureStore].
 */
class ClientIdentityStore(
    private val secureStore: SecureStore,
    private val storageKey: String = DEFAULT_KEY,
) {
    private val lock = Any()
    @Volatile
    private var cachedKeyPair: E2EKeyPair? = null

    fun getOrCreateKeyPair(): E2EKeyPair {
        cachedKeyPair?.let { return it }
        return synchronized(lock) {
            cachedKeyPair?.let { return it }
            val existingPrivate = secureStore.get(storageKey)?.takeIf { Base64Url.isValidKey32(it) }
            val resolved = if (existingPrivate != null) {
                E2EKeyPair(existingPrivate, E2EKeyPair.publicKey(existingPrivate))
            } else {
                E2EKeyPair.generate().also { fresh ->
                    secureStore.put(storageKey, fresh.privateKey)
                }
            }
            cachedKeyPair = resolved
            resolved
        }
    }

    fun privateKey(): String = getOrCreateKeyPair().privateKey

    fun publicKey(): String = getOrCreateKeyPair().publicKey

    /** Rotates this client's X25519 identity (requires re-pairing all encrypted devices). */
    fun reset(): E2EKeyPair = synchronized(lock) {
        val fresh = E2EKeyPair.generate()
        secureStore.put(storageKey, fresh.privateKey)
        cachedKeyPair = fresh
        fresh
    }

    companion object {
        const val DEFAULT_KEY = "aa.v3.client.x25519_private_key"
    }
}
