package dev.agentsanywhere.v3.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import dev.agentsanywhere.v3.core.cache.CacheStore
import dev.agentsanywhere.v3.core.security.SecureStore
import java.io.File
import java.security.KeyStore
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.write
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Hardware-backed [SecureStore] encrypting secrets (Refresh Token, X25519 private key,
 * TrustStore device pins) with AES-256-GCM under a non-exportable Android Keystore key.
 * Each value uses a fresh 12-byte IV and binds the preference key as GCM AAD.
 * Secrets NEVER cross into JS / WebView.
 */
class KeystoreSecureStore(context: Context) : SecureStore {
    private val prefs = context.getSharedPreferences("aa.v3.secure", Context.MODE_PRIVATE)

    private val key: SecretKey by lazy {
        val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (ks.getEntry(ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey
            ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
                init(
                    KeyGenParameterSpec.Builder(
                        ALIAS,
                        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                    )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .setKeySize(256)
                        .build(),
                )
                generateKey()
            }
    }

    @Synchronized
    override fun get(key: String): String? {
        val stored = prefs.getString(key, null) ?: return null
        return try {
            val bytes = Base64.decode(stored, Base64.NO_WRAP)
            if (bytes.size <= IV_BYTES) return null
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, this.key, GCMParameterSpec(128, bytes, 0, IV_BYTES))
            cipher.updateAAD(key.toByteArray(Charsets.UTF_8))
            String(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES), Charsets.UTF_8)
        } catch (err: javax.crypto.AEADBadTagException) {
            Log.w(TAG, "Secure value '$key' failed GCM tag check; clearing corrupted entry")
            prefs.edit().remove(key).commit()
            null
        } catch (err: IllegalArgumentException) {
            Log.w(TAG, "Secure value '$key' malformed Base64; clearing corrupted entry")
            prefs.edit().remove(key).commit()
            null
        } catch (err: Exception) {
            Log.w(TAG, "Secure value '$key' temporarily unreadable (${err.javaClass.simpleName}); preserving entry")
            null
        }
    }

    @Synchronized
    override fun put(key: String, value: String) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, this.key)
        cipher.updateAAD(key.toByteArray(Charsets.UTF_8))
        val sealed = cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        // Use synchronous commit() so single-use rotating refresh tokens are durably flushed before returning.
        prefs.edit().putString(key, Base64.encodeToString(sealed, Base64.NO_WRAP)).commit()
    }

    @Synchronized
    override fun remove(key: String) {
        prefs.edit().remove(key).commit()
    }

    private companion object {
        const val TAG = "AAv3Sec"
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "aa.v3.secure.master"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
        const val IV_BYTES = 12
    }
}

/**
 * Atomic file-backed offline cache in app-private storage (`files/cache-v3/<key>.json`).
 * Excluded from system backups via `android:allowBackup="false"`. Stores non-secret read-only snapshots only.
 */
class FileCacheStore(context: Context, accountScope: String = "default") : CacheStore {
    private val safeScope = accountScope.replace(SANITIZE_REGEX, "_").ifBlank { "default" }
    private val dir = File(File(context.filesDir, "cache-v3"), safeScope)
    private val clearLock = ReentrantReadWriteLock()
    private val keyLocks = ConcurrentHashMap<String, Any>()

    private fun lockFor(key: String): Any = keyLocks.computeIfAbsent(key) { Any() }

    private fun fileFor(key: String): File =
        File(dir, key.replace(SANITIZE_REGEX, "_") + ".json")

    override fun read(key: String): String? = clearLock.read {
        synchronized(lockFor(key)) {
            fileFor(key).takeIf { it.exists() }?.runCatching { readText(Charsets.UTF_8) }?.getOrNull()
        }
    }

    override fun write(key: String, value: String) = clearLock.read {
        synchronized(lockFor(key)) {
            if (!dir.exists()) dir.mkdirs()
            val target = fileFor(key)
            val tmp = File(dir, "${target.name}.tmp")
            tmp.writeText(value, Charsets.UTF_8)
            if (!tmp.renameTo(target)) {
                target.writeText(value, Charsets.UTF_8)
                tmp.delete()
            }
        }
    }

    override fun delete(key: String) {
        clearLock.read {
            synchronized(lockFor(key)) {
                fileFor(key).delete()
            }
        }
    }

    override fun clear() = clearLock.write {
        dir.listFiles()?.forEach { it.delete() }
        keyLocks.clear()
    }

    private companion object {
        val SANITIZE_REGEX = Regex("[^A-Za-z0-9._-]")
    }
}
