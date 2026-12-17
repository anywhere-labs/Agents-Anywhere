/*
 * In-memory lock-free cached + Android Keystore (`AES-256-GCM`) backed store for pinned E2EE
 * device public keys (`DeviceTrustRecord`) and lock-badge classification.
 *
 * Invariants:
 * - Anti-downgrade & anti-key-swap: once a device ID is pinned (`requireE2ee = true`), it can
 *   never silently downgrade to plaintext or accept a rotated public key without explicit user
 *   confirmation and unpinning.
 * - Never allow `TrustStore` material to enter `WebView` or JS context (`allowBackup="false"`).
 *
 * Gotchas:
 * - Uses `AAJsonWithDefaults` (`ignoreUnknownKeys = true`) so persisted trust records stay
 *   forward- and backward-compatible across app upgrades.
 */
package dev.agentsanywhere.v3.core.security

import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant

@Serializable
data class DeviceTrustRecord(
    @SerialName("device_id") val deviceId: String,
    @SerialName("device_pub") val devicePub: String,
    @SerialName("require_e2ee") val requireE2ee: Boolean = true,
    @SerialName("trust_tier") val trustTier: String = "verified_app",
    @SerialName("paired_at") val pairedAt: String = Instant.now().toString(),
    @SerialName("device_name_hint") val deviceNameHint: String? = null,
)

/**
 * Per-account pinned device trust store persisted in [SecureStore].
 * Once a device is pinned here (`requireE2ee = true`), the client refuses any plaintext downgrade
 * (`e2e_required_locally`) or key substitution (`device_pub_mismatch`).
 */
class TrustStore(
    private val secureStore: SecureStore,
    accountScope: String = "default",
) {
    private val lock = Any()
    private val storageKey = "aa.v3.trust.${Base64Url.encode(accountScope.toByteArray(Charsets.UTF_8))}"

    // Immutable write-through in-memory cache so UI reads (`isDevicePaired`, `isDeviceDowngraded`,
    // `requiresE2ee`) stay O(1) lock-free RAM lookups instead of triggering hardware Keystore Binder IPCs.
    @Volatile
    private var cachedMap: Map<String, DeviceTrustRecord>? = null

    /** Pre-loads persisted pins into memory (call from `Dispatchers.IO` on startup/sign-in). */
    fun warmCache() {
        currentMap()
    }

    fun record(deviceId: String): DeviceTrustRecord? = currentMap()[deviceId]

    fun all(): List<DeviceTrustRecord> = currentMap().values.sortedBy { it.deviceId }

    fun localE2eeDeviceIds(): Set<String> =
        currentMap().values.filter { it.requireE2ee }.map { it.deviceId }.toSet()

    fun save(record: DeviceTrustRecord) = synchronized(lock) {
        require(record.deviceId.isNotBlank()) { "deviceId must not be blank" }
        Base64Url.decode32(record.devicePub, "device_pub")
        val next = currentMapLocked().toMutableMap()
        next[record.deviceId] = record
        persistMap(next)
        cachedMap = next.toMap()
    }

    /**
     * Refreshes ONLY the cached display name hint (`device_name_hint`) on an existing trust record.
     * Never alters `devicePub`, `requireE2ee`, `trustTier`, or `pairedAt`.
     * Returns `true` if a persisted record was updated.
     */
    fun updateNameHint(deviceId: String, name: String?): Boolean {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: return false
        val fastExisting = cachedMap?.get(deviceId)
        if (cachedMap != null && (fastExisting == null || fastExisting.deviceNameHint == trimmed)) {
            return false
        }
        return synchronized(lock) {
            val current = currentMapLocked()
            val existing = current[deviceId] ?: return@synchronized false
            if (existing.deviceNameHint == trimmed) return@synchronized false
            val next = current.toMutableMap()
            next[deviceId] = existing.copy(deviceNameHint = trimmed)
            persistMap(next)
            cachedMap = next.toMap()
            true
        }
    }

    fun remove(deviceId: String): DeviceTrustRecord? = synchronized(lock) {
        val next = currentMapLocked().toMutableMap()
        val removed = next.remove(deviceId)
        if (removed != null) {
            persistMap(next)
            cachedMap = next.toMap()
        }
        removed
    }

    fun clear() = synchronized(lock) {
        secureStore.remove(storageKey)
        cachedMap = emptyMap()
    }

    private fun currentMap(): Map<String, DeviceTrustRecord> {
        cachedMap?.let { return it }
        return synchronized(lock) { currentMapLocked() }
    }

    private fun currentMapLocked(): Map<String, DeviceTrustRecord> {
        cachedMap?.let { return it }
        val loaded = loadMap()
        cachedMap = loaded
        return loaded
    }

    private fun loadMap(): Map<String, DeviceTrustRecord> {
        val raw = secureStore.get(storageKey) ?: return emptyMap()
        return runCatching {
            AAJsonWithDefaults.decodeFromString<Map<String, DeviceTrustRecord>>(raw)
        }.getOrDefault(emptyMap())
    }

    private fun persistMap(map: Map<String, DeviceTrustRecord>) {
        if (map.isEmpty()) {
            secureStore.remove(storageKey)
            return
        }
        secureStore.put(storageKey, AAJsonWithDefaults.encodeToString(map))
    }
}
