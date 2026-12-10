package dev.agentsanywhere.v3.core.cache

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.aap.AapSnapshotMetadata
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.security.Base64Url
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

/** Platform-agnostic key-value file cache (non-secret offline read-only cache). */
interface CacheStore {
    fun read(key: String): String?
    fun write(key: String, value: String)
    fun delete(key: String)
    fun clear()
}

class InMemoryCacheStore : CacheStore {
    private val map = ConcurrentHashMap<String, String>()
    override fun read(key: String): String? = map[key]
    override fun write(key: String, value: String) {
        map[key] = value
    }

    override fun delete(key: String) {
        map.remove(key)
    }

    override fun clear() {
        map.clear()
    }
}

@Serializable
data class CachedAapSnapshot(
    @SerialName("device_id") val deviceId: String,
    @SerialName("session_id") val sessionId: String,
    /** Complete raw AAP v0.1 `Snapshot` JSON handed straight to WebView when offline (`aap.cached`). */
    val snapshot: JsonElement,
    @SerialName("saved_at") val savedAt: String = Instant.now().toString(),
) {
    fun metadata(): AapSnapshotMetadata? =
        runCatching { AAJson.decodeFromJsonElement<AapSnapshotMetadata>(snapshot) }.getOrNull()
}

/**
 * Offline read-only cache for devices, per-device session/project slices, and bounded recent raw AAP snapshots.
 * Mirrors iOS `LocalCache` with an LRU index capping cached conversation snapshots to bound disk footprint.
 */
class LocalCache(
    private val store: CacheStore,
    private val maxSnapshots: Int = DEFAULT_MAX_SNAPSHOTS,
) {
    private val lock = Any()

    fun saveDevices(devices: List<ListDevicesResponseDeviceRecord>) = synchronized(lock) {
        runCatching {
            store.write(DEVICES_KEY, AAJsonWithDefaults.encodeToString(ListSerializer(ListDevicesResponseDeviceRecord.serializer()), devices))
        }
    }

    fun devices(): List<ListDevicesResponseDeviceRecord> = synchronized(lock) {
        val raw = store.read(DEVICES_KEY) ?: return emptyList()
        runCatching {
            AAJson.decodeFromString(ListSerializer(ListDevicesResponseDeviceRecord.serializer()), raw)
        }.getOrDefault(emptyList())
    }

    fun saveSessionSlice(deviceId: String, slice: DeviceSessionSlicePayload) = synchronized(lock) {
        runCatching {
            store.write(sliceKey(deviceId), AAJsonWithDefaults.encodeToString(DeviceSessionSlicePayload.serializer(), slice))
        }
    }

    fun sessionSlice(deviceId: String): DeviceSessionSlicePayload? = synchronized(lock) {
        val raw = store.read(sliceKey(deviceId)) ?: return null
        runCatching { AAJson.decodeFromString(DeviceSessionSlicePayload.serializer(), raw) }.getOrNull()
    }

    fun allSessionSlices(deviceIds: Collection<String>): Map<String, DeviceSessionSlicePayload> = synchronized(lock) {
        buildMap {
            for (id in deviceIds) {
                sessionSlice(id)?.let { put(id, it) }
            }
        }
    }

    fun saveConversationSnapshot(cached: CachedAapSnapshot) = synchronized(lock) {
        val key = snapshotKey(cached.deviceId, cached.sessionId)
        runCatching {
            store.write(key, AAJsonWithDefaults.encodeToString(CachedAapSnapshot.serializer(), cached))
            val index = readSnapshotIndex().filterNot { it == key }.toMutableList()
            index.add(0, key)
            while (index.size > maxSnapshots) {
                val evicted = index.removeAt(index.lastIndex)
                store.delete(evicted)
            }
            store.write(SNAPSHOT_INDEX_KEY, AAJsonWithDefaults.encodeToString(ListSerializer(String.serializer()), index))
        }
    }

    fun conversationSnapshot(deviceId: String, sessionId: String): CachedAapSnapshot? = synchronized(lock) {
        val raw = store.read(snapshotKey(deviceId, sessionId)) ?: return null
        runCatching { AAJson.decodeFromString(CachedAapSnapshot.serializer(), raw) }.getOrNull()
    }

    fun cachedSnapshotCount(): Int = synchronized(lock) {
        readSnapshotIndex().size
    }

    fun clear() = synchronized(lock) {
        store.clear()
    }

    private fun readSnapshotIndex(): List<String> {
        val raw = store.read(SNAPSHOT_INDEX_KEY) ?: return emptyList()
        return runCatching {
            AAJson.decodeFromString(ListSerializer(String.serializer()), raw)
        }.getOrDefault(emptyList())
    }

    private fun safeId(raw: String): String = Base64Url.encode(raw.toByteArray(Charsets.UTF_8))
    private fun sliceKey(deviceId: String): String = "slice_${safeId(deviceId)}"
    private fun snapshotKey(deviceId: String, sessionId: String): String = "snap_${safeId("$deviceId::$sessionId")}"

    companion object {
        const val DEFAULT_MAX_SNAPSHOTS = 20
        private const val DEVICES_KEY = "devices"
        private const val SNAPSHOT_INDEX_KEY = "snapshot_index"
    }
}
