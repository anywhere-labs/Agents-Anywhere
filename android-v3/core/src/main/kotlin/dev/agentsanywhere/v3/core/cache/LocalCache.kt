package dev.agentsanywhere.v3.core.cache

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.security.Base64Url
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.serializer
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

/**
 * Lightweight cold-start cache storing ONLY:
 * - Device list (`devices`)
 * - Per-device session & project summary slices (`slice_<deviceId>`)
 *
 * Per iOS lesson #3 (`mobile-v3-lessons-and-android-playbook.md` §2 坑 3):
 * Full conversation timeline snapshots are intentionally NOT persisted to disk so opening a
 * conversation never flashes stale historical messages before jumping to the live stream.
 * Call [purgeLegacySnapshots] on sign-in to clean up any leftover files from earlier builds.
 */
class LocalCache(
    private val store: CacheStore,
) {
    private val lock = Any()

    fun saveDevices(devices: List<ListDevicesResponseDeviceRecord>) = synchronized(lock) {
        runCatching {
            store.write(
                DEVICES_KEY,
                AAJsonWithDefaults.encodeToString(ListSerializer(ListDevicesResponseDeviceRecord.serializer()), devices),
            )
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
            store.write(
                sliceKey(deviceId),
                AAJsonWithDefaults.encodeToString(DeviceSessionSlicePayload.serializer(), slice),
            )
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

    fun removeSessionSlice(deviceId: String) = synchronized(lock) {
        store.delete(sliceKey(deviceId))
    }

    /** Deletes any legacy conversation timeline snapshot keys written by earlier prototype builds. */
    fun purgeLegacySnapshots() = synchronized(lock) {
        val raw = store.read(LEGACY_SNAPSHOT_INDEX_KEY)
        if (raw != null) {
            val keys = runCatching {
                AAJson.decodeFromString(ListSerializer(String.serializer()), raw)
            }.getOrDefault(emptyList())
            for (k in keys) {
                store.delete(k)
            }
            store.delete(LEGACY_SNAPSHOT_INDEX_KEY)
        }
    }

    fun clear() = synchronized(lock) {
        store.clear()
    }

    private fun safeId(raw: String): String = Base64Url.encode(raw.toByteArray(Charsets.UTF_8))
    private fun sliceKey(deviceId: String): String = "slice_${safeId(deviceId)}"

    companion object {
        private const val DEVICES_KEY = "devices"
        private const val LEGACY_SNAPSHOT_INDEX_KEY = "snapshot_index"
    }
}
