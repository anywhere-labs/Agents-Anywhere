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

    fun record(deviceId: String): DeviceTrustRecord? = synchronized(lock) {
        loadMap()[deviceId]
    }

    fun all(): List<DeviceTrustRecord> = synchronized(lock) {
        loadMap().values.sortedBy { it.deviceId }
    }

    fun localE2eeDeviceIds(): Set<String> = synchronized(lock) {
        loadMap().values.filter { it.requireE2ee }.map { it.deviceId }.toSet()
    }

    fun save(record: DeviceTrustRecord) = synchronized(lock) {
        require(record.deviceId.isNotBlank()) { "deviceId must not be blank" }
        Base64Url.decode32(record.devicePub, "device_pub")
        val next = loadMap().toMutableMap()
        next[record.deviceId] = record
        persistMap(next)
    }

    /**
     * Refreshes ONLY the cached display name hint (`device_name_hint`) on an existing trust record.
     * Never alters `devicePub`, `requireE2ee`, `trustTier`, or `pairedAt`.
     * Returns `true` if a persisted record was updated.
     */
    fun updateNameHint(deviceId: String, name: String?): Boolean = synchronized(lock) {
        val trimmed = name?.trim()?.takeIf { it.isNotEmpty() } ?: return@synchronized false
        val current = loadMap()
        val existing = current[deviceId] ?: return@synchronized false
        if (existing.deviceNameHint == trimmed) return@synchronized false
        val next = current.toMutableMap()
        next[deviceId] = existing.copy(deviceNameHint = trimmed)
        persistMap(next)
        true
    }

    fun remove(deviceId: String): DeviceTrustRecord? = synchronized(lock) {
        val next = loadMap().toMutableMap()
        val removed = next.remove(deviceId)
        if (removed != null) {
            persistMap(next)
        }
        removed
    }

    fun clear() = synchronized(lock) {
        secureStore.remove(storageKey)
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
