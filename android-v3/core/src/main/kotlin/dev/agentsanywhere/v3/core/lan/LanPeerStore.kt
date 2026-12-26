package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.SecureStore
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.nowIso

/**
 * Account-independent persistent store for paired direct LAN / VPN devices (`docs/v3/lan-mode-spec.md` §1.2).
 *
 * Stored inside [SecureStore] under a single installation-scoped key (`aa.v3.lan.peers`) so signing in,
 * signing out, or switching cloud accounts NEVER drops or modifies LAN device pairings.
 */
class LanPeerStore(
    private val secureStore: SecureStore,
    private val clock: ClockService,
    private val storageKey: String = DEFAULT_STORAGE_KEY,
) {
    private val lock = Any()

    fun all(): List<LanPeerRecord> = synchronized(lock) {
        loadMap().values.sortedWith(
            compareBy<LanPeerRecord> { it.name.lowercase() }.thenBy { it.peerDeviceId },
        )
    }

    fun get(peerDeviceId: String): LanPeerRecord? = synchronized(lock) {
        loadMap()[peerDeviceId]
    }

    fun upsert(record: LanPeerRecord): LanPeerRecord = synchronized(lock) {
        require(record.peerDeviceId.isNotBlank()) { "peerDeviceId must not be blank" }
        Base64Url.decode32(record.e2ePublicKey, "e2e_public_key")
        val normalized = record.copy(
            name = record.name.trim().ifEmpty { record.peerDeviceId },
            cloudDeviceId = record.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() },
            deviceColor = record.deviceColor?.trim()?.lowercase()?.takeIf { it.isNotEmpty() },
            endpoints = LanCrypto.dedupeEndpoints(record.endpoints),
            addedAt = record.addedAt.ifBlank { clock.nowIso() },
        )
        val next = loadMap().toMutableMap()
        next[normalized.peerDeviceId] = normalized
        persistMap(next)
        normalized
    }

    fun updateConnectionSuccess(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        remoteEndpoints: List<LanEndpoint>?,
        hello: LanHelloPayload? = null,
        connectedAtIso: String = clock.nowIso(),
    ): LanPeerRecord? = synchronized(lock) {
        val map = loadMap().toMutableMap()
        val existing = map[peerDeviceId] ?: return@synchronized null
        val mergedEndpoints = LanCrypto.mergeEndpoints(
            existingEndpoints = existing.endpoints,
            remoteEndpoints = remoteEndpoints.orEmpty(),
            winningEndpoint = winningEndpoint,
        )
        val updated = existing.copy(
            cloudDeviceId = hello?.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() } ?: existing.cloudDeviceId,
            name = hello?.deviceName?.trim()?.takeIf { it.isNotEmpty() } ?: existing.name,
            deviceColor = if (hello != null) {
                hello.deviceColor?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
            } else {
                existing.deviceColor
            },
            platform = hello?.platform?.trim()?.takeIf { it.isNotEmpty() } ?: existing.platform,
            endpoints = mergedEndpoints,
            lastGoodEndpoint = winningEndpoint.key,
            lastConnectedAt = connectedAtIso,
        )
        map[peerDeviceId] = updated
        persistMap(map)
        updated
    }

    fun updatePinnedEndpoint(peerDeviceId: String, pinnedEndpointKey: String?): LanPeerRecord? = synchronized(lock) {
        val map = loadMap().toMutableMap()
        val existing = map[peerDeviceId] ?: return@synchronized null
        val clean = pinnedEndpointKey?.trim()?.takeIf { it.isNotEmpty() }
        val updated = existing.copy(pinnedEndpoint = clean)
        map[peerDeviceId] = updated
        persistMap(map)
        updated
    }

    fun addCustomEndpoint(peerDeviceId: String, endpoint: LanEndpoint): LanPeerRecord? = synchronized(lock) {
        val map = loadMap().toMutableMap()
        val existing = map[peerDeviceId] ?: return@synchronized null
        val custom = endpoint.copy(kind = LanEndpointKind.CUSTOM.wire)
        val merged = LanCrypto.dedupeEndpoints(listOf(custom) + existing.endpoints)
            .sortedBy { it.endpointKind.priority }
        val updated = existing.copy(endpoints = merged)
        map[peerDeviceId] = updated
        persistMap(map)
        updated
    }

    fun removeCustomEndpoint(peerDeviceId: String, endpointKey: String): LanPeerRecord? = synchronized(lock) {
        val map = loadMap().toMutableMap()
        val existing = map[peerDeviceId] ?: return@synchronized null
        val target = endpointKey.trim().lowercase()
        val remaining = existing.endpoints.filterNot { it.key.lowercase() == target }
        val nextPinned = existing.pinnedEndpoint?.takeUnless { it.lowercase() == target }
        val nextLastGood = existing.lastGoodEndpoint?.takeUnless { it.lowercase() == target }
        val updated = existing.copy(
            endpoints = remaining,
            pinnedEndpoint = nextPinned,
            lastGoodEndpoint = nextLastGood,
        )
        map[peerDeviceId] = updated
        persistMap(map)
        updated
    }

    fun updateAppearance(
        peerDeviceId: String,
        name: String? = null,
        hasColorPatch: Boolean = false,
        color: String? = null,
        endpoints: List<LanEndpoint>? = null,
    ): LanPeerRecord? = synchronized(lock) {
        val map = loadMap().toMutableMap()
        val existing = map[peerDeviceId] ?: return@synchronized null
        val nextName = name?.trim()?.takeIf { it.isNotEmpty() } ?: existing.name
        val nextColor = if (hasColorPatch) {
            color?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        } else {
            existing.deviceColor
        }
        val nextEndpoints = if (endpoints != null) {
            LanCrypto.mergeEndpoints(existing.endpoints, endpoints)
        } else {
            existing.endpoints
        }
        val updated = existing.copy(
            name = nextName,
            deviceColor = nextColor,
            endpoints = nextEndpoints,
        )
        if (updated == existing) return@synchronized existing
        map[peerDeviceId] = updated
        persistMap(map)
        updated
    }

    fun remove(peerDeviceId: String): LanPeerRecord? = synchronized(lock) {
        val map = loadMap().toMutableMap()
        val removed = map.remove(peerDeviceId)
        if (removed != null) {
            persistMap(map)
        }
        removed
    }

    fun clear() = synchronized(lock) {
        secureStore.remove(storageKey)
    }

    private fun loadMap(): Map<String, LanPeerRecord> {
        val raw = secureStore.get(storageKey) ?: return emptyMap()
        return runCatching {
            AAJsonWithDefaults.decodeFromString<Map<String, LanPeerRecord>>(raw)
        }.getOrDefault(emptyMap())
    }

    private fun persistMap(map: Map<String, LanPeerRecord>) {
        if (map.isEmpty()) {
            secureStore.remove(storageKey)
            return
        }
        secureStore.put(storageKey, AAJsonWithDefaults.encodeToString(map))
    }

    companion object {
        const val DEFAULT_STORAGE_KEY = "aa.v3.lan.peers"
    }
}
