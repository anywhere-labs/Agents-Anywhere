/*
 * Pure JVM, thread-safe dynamic AgentMark icon store & strict geometry validator (Wave P4-B).
 *
 * Architectural invariants:
 * - Lives strictly inside `:core` with ZERO Android SDK, Compose, `java.io.File`, `java.nio.file`,
 *   `SharedPreferences`, `System.currentTimeMillis()`, or raw `CoroutineScope` usage (passes Android Gates 1–4).
 * - Enforces identical client-side secondary geometry validation as Web (`agent-icon-store.ts`)
 *   and iOS (`DynamicAgentMarkRegistry.swift`):
 *     * `viewBox`: exactly 4 finite floats with `width > 0` and `height > 0`
 *     * `shapes`: 1..64 entries
 *     * serialized mark JSON UTF-8 bytes <= 8,192
 *     * path `d` strictly matching `/^[0-9a-zA-Z.,\s+-]+$/`
 *     * optional `stroke` in `(0, 64]`, optional `opacity` in `(0, 1]`
 * - Persists bounded JSON snapshots (<= 256 KiB, LRU eviction) strictly through Layer 2
 *   [CacheStorageService] (key `"agent_icons_v1"`).
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.generated.AgentIconEntry
import dev.agentsanywhere.v3.core.generated.AgentMark
import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull

public data class DynamicAgentRegistration(
    public val agentId: String,
    public val name: String? = null,
    public val iconHash: String? = null,
)

@Serializable
public data class AgentMarkShapeData(
    public val d: String,
    public val evenOdd: Boolean = false,
    public val stroke: Float? = null,
    public val opacity: Float = 1f,
)

public data class AgentMarkData(
    public val viewBox: String,
    public val viewBoxX: Float,
    public val viewBoxY: Float,
    public val viewBoxWidth: Float,
    public val viewBoxHeight: Float,
    public val shapes: List<AgentMarkShapeData>,
)

@Serializable
private data class PersistedMarkPayload(
    val viewBox: String,
    val shapes: List<PersistedShapePayload>,
)

@Serializable
private data class PersistedShapePayload(
    val d: String,
    val evenOdd: Boolean? = null,
    val stroke: Float? = null,
    val opacity: Float? = null,
)

@Serializable
private data class DynamicAgentMarkSnapshotPayload(
    val v: Int = 1,
    val order: List<String> = emptyList(),
    val marks: Map<String, PersistedMarkPayload> = emptyMap(),
    val agentHashes: Map<String, String> = emptyMap(),
    val deviceAgentHashes: Map<String, String> = emptyMap(),
    val names: Map<String, String> = emptyMap(),
)

public class DynamicAgentMarkStore(
    private val cacheStorage: CacheStorageService? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val namespace: String = DEFAULT_NAMESPACE,
    private val cacheKey: String = DEFAULT_CACHE_KEY,
) {
    private val lock = Any()
    private val marksByHash = LinkedHashMap<String, AgentMarkData>()
    private val lruOrder = ArrayList<String>()
    private val deviceAgentHash = LinkedHashMap<String, String>()
    private val agentHash = LinkedHashMap<String, String>()
    private val nameByAgent = LinkedHashMap<String, String>()
    private val inFlightDeviceAgentHash = HashMap<String, String>()

    private val _revision = MutableStateFlow(0L)
    public val revision: StateFlow<Long> = _revision.asStateFlow()

    /** Hydrates cached marks synchronously from [cacheStorage], re-validating every geometry entry. */
    public fun hydrateSync(): Int {
        val storage = cacheStorage ?: return 0
        val bytes = runCatching { storage.readBytes(namespace, cacheKey) }.getOrNull() ?: return 0
        return importSnapshotBytes(bytes)
    }

    /** Stores a validated wire [AgentMark] and optionally persists the updated snapshot on [persistScope]. */
    public fun putMark(
        iconHash: String,
        mark: AgentMark,
        agentId: String? = null,
        deviceId: String? = null,
        persistScope: Scope? = null,
    ): Boolean {
        val validated = validateWireMark(mark) ?: return false
        return putValidatedMark(iconHash, validated, agentId, deviceId, persistScope)
    }

    public fun putValidatedMark(
        iconHash: String,
        mark: AgentMarkData,
        agentId: String? = null,
        deviceId: String? = null,
        persistScope: Scope? = null,
    ): Boolean {
        val hash = iconHash.trim()
        if (hash.isEmpty()) return false
        var snapshotToPersist: ByteArray? = null
        val changed = synchronized(lock) {
            var mutated = false
            if (marksByHash[hash] != mark) {
                marksByHash[hash] = mark
                mutated = true
            }
            touchLruLocked(hash)
            if (agentId != null) {
                val norm = normalizeAgentId(agentId)
                if (norm.isNotEmpty()) {
                    if (agentHash[norm] != hash) {
                        agentHash[norm] = hash
                        mutated = true
                    }
                    if (!deviceId.isNullOrEmpty()) {
                        val dk = "$deviceId:$norm"
                        if (deviceAgentHash[dk] != hash) {
                            deviceAgentHash[dk] = hash
                            mutated = true
                        }
                    }
                }
            }
            trimLruLocked()
            if (mutated) {
                if (cacheStorage != null) {
                    snapshotToPersist = encodeSnapshotLocked(MAX_SNAPSHOT_BYTES)
                }
            }
            mutated
        }
        if (changed) {
            bumpRevision()
            snapshotToPersist?.let { schedulePersist(it, persistScope) }
        }
        return true
    }

    /**
     * Registers agent names & icon hashes reported by a device and returns the deduplicated list of
     * missing raw agent IDs. When [scope] and [fetcher] are supplied, automatically schedules batched
     * `get_agent_icons` RPCs bound to [scope] (max 64 IDs per call).
     */
    public fun registerAgents(
        deviceId: String,
        items: List<DynamicAgentRegistration>,
        scope: Scope? = null,
        fetcher: (suspend (List<String>) -> Map<String, AgentIconEntry>)? = null,
    ): List<String> {
        var snapshotToPersist: ByteArray? = null
        val (missing, changed) = synchronized(lock) {
            var mutated = false
            val toFetch = ArrayList<String>()
            val seenInBatch = HashSet<String>()

            for (item in items) {
                val rawId = item.agentId.trim()
                val norm = rawId.lowercase()
                if (norm.isEmpty()) continue

                val trimmedName = item.name?.trim()
                if (!trimmedName.isNullOrEmpty() && nameByAgent[norm] != trimmedName) {
                    nameByAgent[norm] = trimmedName
                    mutated = true
                }

                val hash = item.iconHash?.trim()
                if (hash.isNullOrEmpty()) continue

                val dk = "$deviceId:$norm"
                if (deviceAgentHash[dk] != hash) {
                    deviceAgentHash[dk] = hash
                    mutated = true
                }
                if (agentHash[norm] != hash) {
                    agentHash[norm] = hash
                    mutated = true
                }

                if (marksByHash[hash] == null &&
                    !inFlightDeviceAgentHash.containsKey(dk) &&
                    !inFlightDeviceAgentHash.containsValue(hash) &&
                    seenInBatch.add(norm)
                ) {
                    if (fetcher != null && scope != null && !scope.isDisposed) {
                        inFlightDeviceAgentHash[dk] = hash
                    }
                    toFetch.add(rawId)
                }
            }

            if (mutated && cacheStorage != null) {
                snapshotToPersist = encodeSnapshotLocked(MAX_SNAPSHOT_BYTES)
            }
            toFetch to mutated
        }

        if (changed) {
            bumpRevision()
            snapshotToPersist?.let { schedulePersist(it, scope) }
        }

        if (missing.isNotEmpty() && fetcher != null && scope != null && !scope.isDisposed) {
            val launched = runCatching {
                scope.launch {
                    fetchBatches(deviceId, missing, scope, fetcher)
                }
            }.isSuccess
            if (!launched) {
                failFetch(deviceId, missing)
            }
        }
        return missing
    }

    private suspend fun fetchBatches(
        deviceId: String,
        missingIds: List<String>,
        scope: Scope,
        fetcher: suspend (List<String>) -> Map<String, AgentIconEntry>,
    ) {
        var offset = 0
        while (offset < missingIds.size) {
            val end = minOf(offset + MAX_BATCH_IDS, missingIds.size)
            val chunk = missingIds.subList(offset, end)
            offset = end
            if (scope.isDisposed) {
                failFetch(deviceId, chunk)
                continue
            }
            try {
                val icons = fetcher(chunk)
                completeFetch(deviceId, chunk, icons, persistScope = scope)
            } catch (e: CancellationException) {
                failFetch(deviceId, chunk)
                throw e
            } catch (_: Throwable) {
                // Older Connectors without `get_agent_icons` or transient offline failures degrade cleanly.
                failFetch(deviceId, chunk)
            }
        }
    }

    public fun completeFetch(
        deviceId: String,
        requestedIds: List<String>,
        fetched: Map<String, AgentIconEntry>,
        persistScope: Scope? = null,
    ) {
        var snapshotToPersist: ByteArray? = null
        val changed = synchronized(lock) {
            clearInFlightLocked(deviceId, requestedIds)
            var mutated = false
            for ((agentId, entry) in fetched) {
                val hash = entry.iconHash.trim()
                if (hash.isEmpty()) continue
                val validated = validateWireMark(entry.mark) ?: continue
                val norm = normalizeAgentId(agentId)
                if (norm.isEmpty()) continue

                if (marksByHash[hash] != validated) {
                    marksByHash[hash] = validated
                    mutated = true
                }
                touchLruLocked(hash)
                val dk = "$deviceId:$norm"
                if (deviceAgentHash[dk] != hash) {
                    deviceAgentHash[dk] = hash
                    mutated = true
                }
                if (agentHash[norm] != hash) {
                    agentHash[norm] = hash
                    mutated = true
                }
            }
            trimLruLocked()
            if (mutated && cacheStorage != null) {
                snapshotToPersist = encodeSnapshotLocked(MAX_SNAPSHOT_BYTES)
            }
            mutated
        }
        if (changed) {
            bumpRevision()
            snapshotToPersist?.let { schedulePersist(it, persistScope) }
        }
    }

    public fun failFetch(deviceId: String, requestedIds: List<String>) {
        synchronized(lock) {
            clearInFlightLocked(deviceId, requestedIds)
        }
    }

    public fun markForHash(iconHash: String?): AgentMarkData? {
        val hash = iconHash?.trim().orEmpty()
        if (hash.isEmpty()) return null
        return synchronized(lock) { marksByHash[hash] }
    }

    public fun resolveMark(
        agentId: String?,
        iconHash: String? = null,
        deviceId: String? = null,
    ): AgentMarkData? = synchronized(lock) {
        val explicit = iconHash?.trim().orEmpty()
        if (explicit.isNotEmpty()) {
            marksByHash[explicit]?.let { return@synchronized it }
        }
        val norm = agentId?.let(::normalizeAgentId).orEmpty()
        if (norm.isEmpty()) return@synchronized null
        if (!deviceId.isNullOrEmpty()) {
            val dHash = deviceAgentHash["$deviceId:$norm"]
            if (dHash != null) {
                marksByHash[dHash]?.let { return@synchronized it }
            }
        }
        val latest = agentHash[norm]
        if (latest != null) {
            marksByHash[latest]?.let { return@synchronized it }
        }
        null
    }

    public fun resolveLoadedIconHash(
        agentId: String?,
        iconHash: String? = null,
        deviceId: String? = null,
    ): String? = synchronized(lock) {
        val explicit = iconHash?.trim().orEmpty()
        if (explicit.isNotEmpty() && marksByHash.containsKey(explicit)) {
            return@synchronized explicit
        }
        val norm = agentId?.let(::normalizeAgentId).orEmpty()
        if (norm.isEmpty()) return@synchronized null
        if (!deviceId.isNullOrEmpty()) {
            val dHash = deviceAgentHash["$deviceId:$norm"]
            if (dHash != null && marksByHash.containsKey(dHash)) return@synchronized dHash
        }
        val latest = agentHash[norm]
        if (latest != null && marksByHash.containsKey(latest)) latest else null
    }

    public fun displayName(agentId: String): String? {
        val norm = normalizeAgentId(agentId)
        if (norm.isEmpty()) return null
        return synchronized(lock) { nameByAgent[norm] }
    }

    public fun encodeSnapshotBytes(maxBytes: Int = MAX_SNAPSHOT_BYTES): ByteArray? = synchronized(lock) {
        encodeSnapshotLocked(maxBytes.coerceIn(1024, MAX_SNAPSHOT_BYTES))
    }

    public fun importSnapshotBytes(bytes: ByteArray, overwriteMappings: Boolean = false): Int {
        if (bytes.isEmpty() || bytes.size > MAX_SNAPSHOT_BYTES) return 0
        val decoded = runCatching {
            JSON.decodeFromString(DynamicAgentMarkSnapshotPayload.serializer(), bytes.toString(Charsets.UTF_8))
        }.getOrNull() ?: return 0
        if (decoded.v != 1) return 0

        val (imported, changed) = synchronized(lock) {
            var count = 0
            var mutated = false
            val orderedHashes = buildList {
                for (h in decoded.order) {
                    if (decoded.marks.containsKey(h)) add(h)
                }
                for (h in decoded.marks.keys.sorted()) {
                    if (h !in decoded.order) add(h)
                }
            }
            for (rawHash in orderedHashes) {
                val hash = rawHash.trim()
                val persisted = decoded.marks[rawHash] ?: continue
                if (hash.isEmpty()) continue
                val shapes = persisted.shapes.map {
                    AgentMarkShapeData(
                        d = it.d,
                        evenOdd = it.evenOdd == true,
                        stroke = it.stroke,
                        opacity = it.opacity ?: 1f,
                    )
                }
                val validated = validateShapes(persisted.viewBox, shapes) ?: continue
                if (marksByHash[hash] != validated) {
                    marksByHash[hash] = validated
                    touchLruLocked(hash)
                    count += 1
                    mutated = true
                }
            }
            for ((rawAgent, rawHash) in decoded.agentHashes) {
                val norm = normalizeAgentId(rawAgent)
                val hash = rawHash.trim()
                if (norm.isEmpty() || hash.isEmpty() || !marksByHash.containsKey(hash)) continue
                if ((overwriteMappings && agentHash[norm] != hash) || !agentHash.containsKey(norm)) {
                    agentHash[norm] = hash
                    mutated = true
                }
            }
            for ((dk, rawHash) in decoded.deviceAgentHashes) {
                val hash = rawHash.trim()
                if (dk.isEmpty() || hash.isEmpty() || !marksByHash.containsKey(hash)) continue
                if ((overwriteMappings && deviceAgentHash[dk] != hash) || !deviceAgentHash.containsKey(dk)) {
                    deviceAgentHash[dk] = hash
                    mutated = true
                }
            }
            for ((rawAgent, rawName) in decoded.names) {
                val norm = normalizeAgentId(rawAgent)
                val trimmed = rawName.trim()
                if (norm.isEmpty() || trimmed.isEmpty()) continue
                if ((overwriteMappings && nameByAgent[norm] != trimmed) || !nameByAgent.containsKey(norm)) {
                    nameByAgent[norm] = trimmed
                    mutated = true
                }
            }
            trimLruLocked()
            count to mutated
        }
        if (changed) bumpRevision()
        return imported
    }

    public fun persistNow(): Boolean {
        val storage = cacheStorage ?: return false
        val bytes = encodeSnapshotBytes(MAX_SNAPSHOT_BYTES) ?: return false
        return runCatching {
            storage.writeBytes(namespace, cacheKey, bytes)
            true
        }.getOrDefault(false)
    }

    public fun reset() {
        synchronized(lock) {
            marksByHash.clear()
            lruOrder.clear()
            deviceAgentHash.clear()
            agentHash.clear()
            nameByAgent.clear()
            inFlightDeviceAgentHash.clear()
        }
        bumpRevision()
    }

    private fun schedulePersist(bytes: ByteArray, scope: Scope?) {
        val storage = cacheStorage ?: return
        if (scope != null && !scope.isDisposed) {
            runCatching {
                scope.launch {
                    withContext(ioDispatcher) {
                        runCatching { storage.writeBytes(namespace, cacheKey, bytes) }
                    }
                }
            }
        } else {
            runCatching { storage.writeBytes(namespace, cacheKey, bytes) }
        }
    }

    private fun bumpRevision() {
        _revision.value = _revision.value + 1L
    }

    private fun touchLruLocked(hash: String) {
        lruOrder.remove(hash)
        lruOrder.add(hash)
    }

    private fun trimLruLocked() {
        while (lruOrder.size > MAX_CACHED_MARKS) {
            val oldest = lruOrder.removeAt(0)
            evictHashLocked(oldest)
        }
    }

    private fun evictHashLocked(hash: String) {
        marksByHash.remove(hash)
        agentHash.entries.removeAll { it.value == hash }
        deviceAgentHash.entries.removeAll { it.value == hash }
    }

    private fun clearInFlightLocked(deviceId: String, requestedIds: List<String>) {
        for (rawId in requestedIds) {
            val norm = normalizeAgentId(rawId)
            val dk = "$deviceId:$norm"
            inFlightDeviceAgentHash.remove(dk)
        }
    }

    private fun encodeSnapshotLocked(maxBytes: Int): ByteArray? {
        while (true) {
            val persistedMarks = LinkedHashMap<String, PersistedMarkPayload>()
            for ((hash, mark) in marksByHash) {
                persistedMarks[hash] = PersistedMarkPayload(
                    viewBox = mark.viewBox,
                    shapes = mark.shapes.map {
                        PersistedShapePayload(
                            d = it.d,
                            evenOdd = if (it.evenOdd) true else null,
                            stroke = it.stroke,
                            opacity = if (it.opacity < 1f) it.opacity else null,
                        )
                    },
                )
            }
            val payload = DynamicAgentMarkSnapshotPayload(
                v = 1,
                order = lruOrder.filter { persistedMarks.containsKey(it) },
                marks = persistedMarks,
                agentHashes = agentHash.filterValues { persistedMarks.containsKey(it) },
                deviceAgentHashes = deviceAgentHash.filterValues { persistedMarks.containsKey(it) },
                names = LinkedHashMap(nameByAgent),
            )
            val bytes = JSON.encodeToString(payload).toByteArray(Charsets.UTF_8)
            if (bytes.size <= maxBytes) return bytes
            if (lruOrder.isNotEmpty()) {
                val oldest = lruOrder.removeAt(0)
                evictHashLocked(oldest)
            } else if (nameByAgent.isNotEmpty()) {
                nameByAgent.clear()
            } else {
                return null
            }
        }
    }

    public companion object {
        public const val DEFAULT_NAMESPACE: String = "dynamic_agent_icons"
        public const val DEFAULT_CACHE_KEY: String = "agent_icons_v1"
        public const val MAX_SHAPES: Int = 64
        public const val MAX_MARK_BYTES: Int = 8_192
        public const val MAX_SNAPSHOT_BYTES: Int = 256 * 1024
        public const val MAX_BATCH_IDS: Int = 64
        public const val MAX_CACHED_MARKS: Int = 192

        private val JSON = Json {
            ignoreUnknownKeys = true
            encodeDefaults = false
        }

        @Volatile
        public var shared: DynamicAgentMarkStore = DynamicAgentMarkStore()
            private set

        public fun installShared(store: DynamicAgentMarkStore) {
            shared = store
        }

        private fun normalizeAgentId(raw: String): String = raw.trim().lowercase()

        public fun isAllowedPathData(d: String): Boolean {
            if (d.isEmpty()) return false
            for (ch in d) {
                val allowed = (ch in '0'..'9') ||
                    (ch in 'A'..'Z') ||
                    (ch in 'a'..'z') ||
                    ch == '.' ||
                    ch == ',' ||
                    ch == '+' ||
                    ch == '-' ||
                    ch == ' ' ||
                    ch == '\t' ||
                    ch == '\n' ||
                    ch == '\r'
                if (!allowed) return false
            }
            return true
        }

        public fun validateWireMark(mark: AgentMark): AgentMarkData? =
            validate(mark.viewBox, mark.shapes)

        public fun validate(viewBox: String, rawShapes: List<JsonElement>): AgentMarkData? {
            if (rawShapes.isEmpty() || rawShapes.size > MAX_SHAPES) return null
            val shapes = ArrayList<AgentMarkShapeData>(rawShapes.size)
            for (raw in rawShapes) {
                when (raw) {
                    is JsonPrimitive -> {
                        if (!raw.isString) return null
                        val d = raw.content.trim()
                        if (!isAllowedPathData(d)) return null
                        shapes.add(AgentMarkShapeData(d = d))
                    }
                    is JsonObject -> {
                        val rawD = raw["d"] as? JsonPrimitive ?: return null
                        if (!rawD.isString) return null
                        val d = rawD.content.trim()
                        if (!isAllowedPathData(d)) return null

                        val evenOddEl = raw["evenOdd"]
                        val evenOdd = if (evenOddEl != null) {
                            val b = (evenOddEl as? JsonPrimitive)?.booleanOrNull
                            if (b != true) return null
                            true
                        } else {
                            false
                        }

                        val strokeEl = raw["stroke"]
                        val stroke = if (strokeEl != null) {
                            val v = (strokeEl as? JsonPrimitive)?.doubleOrNull
                            if (v == null || !v.isFinite() || v <= 0.0 || v > 64.0) return null
                            v.toFloat()
                        } else {
                            null
                        }

                        val opacityEl = raw["opacity"]
                        val opacity = if (opacityEl != null) {
                            val v = (opacityEl as? JsonPrimitive)?.doubleOrNull
                            if (v == null || !v.isFinite() || v <= 0.0 || v > 1.0) return null
                            v.toFloat()
                        } else {
                            1f
                        }

                        shapes.add(AgentMarkShapeData(d = d, evenOdd = evenOdd, stroke = stroke, opacity = opacity))
                    }
                    else -> return null
                }
            }
            return validateShapes(viewBox, shapes)
        }

        public fun validateShapes(viewBox: String, shapes: List<AgentMarkShapeData>): AgentMarkData? {
            val parts = viewBox.trim().split(Regex("[\\s,]+")).filter { it.isNotEmpty() }
            if (parts.size != 4) return null
            val nums = parts.map { it.toFloatOrNull() ?: return null }
            if (nums.any { !it.isFinite() }) return null
            val (x, y, w, h) = nums
            if (w <= 0f || h <= 0f) return null

            if (shapes.isEmpty() || shapes.size > MAX_SHAPES) return null
            val cleaned = ArrayList<AgentMarkShapeData>(shapes.size)
            for (shape in shapes) {
                val d = shape.d.trim()
                if (!isAllowedPathData(d)) return null
                if (shape.stroke != null && (!shape.stroke.isFinite() || shape.stroke <= 0f || shape.stroke > 64f)) {
                    return null
                }
                if (!shape.opacity.isFinite() || shape.opacity <= 0f || shape.opacity > 1f) {
                    return null
                }
                cleaned.add(
                    AgentMarkShapeData(
                        d = d,
                        evenOdd = shape.evenOdd,
                        stroke = shape.stroke,
                        opacity = shape.opacity,
                    ),
                )
            }

            val canonicalVb = "${formatFloat(x)} ${formatFloat(y)} ${formatFloat(w)} ${formatFloat(h)}"
            val checkPayload = PersistedMarkPayload(
                viewBox = canonicalVb,
                shapes = cleaned.map {
                    PersistedShapePayload(
                        d = it.d,
                        evenOdd = if (it.evenOdd) true else null,
                        stroke = it.stroke,
                        opacity = if (it.opacity < 1f) it.opacity else null,
                    )
                },
            )
            val encodedSize = JSON.encodeToString(checkPayload).toByteArray(Charsets.UTF_8).size
            if (encodedSize > MAX_MARK_BYTES) return null

            return AgentMarkData(
                viewBox = canonicalVb,
                viewBoxX = x,
                viewBoxY = y,
                viewBoxWidth = w,
                viewBoxHeight = h,
                shapes = cleaned,
            )
        }

        private fun formatFloat(v: Float): String {
            val i = v.toInt()
            return if (v == i.toFloat()) i.toString() else v.toString()
        }
    }
}
