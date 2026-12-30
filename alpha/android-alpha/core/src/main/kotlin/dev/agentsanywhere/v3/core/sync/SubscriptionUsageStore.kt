package dev.agentsanywhere.v3.core.sync

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.services.ClockService

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.cache.CacheStore
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer

/**
 * Shared client-side subscription usage store mirroring `web-v3/lib/workbench/subscription-usage.ts` (PR #1060):
 * - Detached from UI lifecycle: closing a sheet/popover NEVER cancels an in-flight RPC.
 * - Maximizes caching: 10-minute TTL for `status == "ok"` (60s for `signed_out`/`expired`/`refresh_pending`).
 * - Persists the last valid `status == "ok"` snapshot per `(deviceId, agentId)` into [CacheStore] (zero secrets)
 *   for 0ms warm cold-start renders without skeleton flashes.
 * - Deduplicates concurrent RPCs per `(deviceId, agentId)` with generation guards against `invalidate()`.
 * - Stale-while-revalidate (SWR): if `refresh = false` returns an already-stale device cache (`cached == true`
 *   and age >= TTL), immediately publishes the cached snapshot with `loading = true` and joins the device's
 *   detached background refresh via `refresh = true`.
 * - Preserves valid cached data on transient refresh errors; never caches error responses.
 * - Client-clock freshness (`liveAt < 60_000ms` & `!cached` => [UsageFreshness.LIVE], otherwise [UsageFreshness.CACHED]).
 */
enum class UsageFreshness {
    LIVE,
    CACHED,
}

data class SubscriptionUsageEntry(
    val response: SubscriptionUsageResponse? = null,
    val loading: Boolean = false,
    val error: String? = null,
    /** Client clock ms when last confirmed with the device (0 if hydrated from disk or error). */
    val fetchedAt: Long = 0L,
    /** Client clock ms when a live (`cached == false`) response arrived (0 if served from cache). */
    val liveAt: Long = 0L,
) {
    val usage: SubscriptionUsageResponse.Usage? get() = response?.usage

    fun freshness(nowMs: Long): UsageFreshness? {
        val resp = response ?: return null
        val u = resp.usage ?: return null
        if (!resp.supported || u.status != "ok") return null
        if (!resp.cached && liveAt > 0L && nowMs - liveAt < SubscriptionUsageStore.USAGE_LIVE_WINDOW_MS) {
            return UsageFreshness.LIVE
        }
        return UsageFreshness.CACHED
    }
}

@Serializable
private data class PersistedUsageRecord(
    val response: SubscriptionUsageResponse,
    val savedAt: Long,
)

class SubscriptionUsageStore(
    private val ownerScope: Scope,
    private val cacheStore: CacheStore,
    private val clockService: ClockService,
    private val fetcher: suspend (deviceId: String, agentId: String, refresh: Boolean) -> SubscriptionUsageResponse,
) {
    private fun clock(): Long = clockService.nowMs()
    private data class InflightTask(
        val job: Job,
        @Volatile var forced: Boolean,
        val generation: Long,
    )

    private val lock = Any()
    private val entries = HashMap<String, SubscriptionUsageEntry>()
    private val inflight = HashMap<String, InflightTask>()
    private val generations = HashMap<String, Long>()
    private var persistedLoaded = false
    private val persisted = HashMap<String, SubscriptionUsageEntry>()

    private val _version = MutableStateFlow(0L)
    val version: StateFlow<Long> = _version.asStateFlow()

    fun get(deviceId: String?, agentId: String?): SubscriptionUsageEntry {
        if (deviceId.isNullOrBlank() || agentId.isNullOrBlank()) return EMPTY_ENTRY
        synchronized(lock) {
            entries[memKey(deviceId, agentId)]?.let { return it }
            ensurePersistedLoadedLocked()
            return persisted[storageKey(deviceId, agentId)] ?: EMPTY_ENTRY
        }
    }

    /**
     * Trigger a detached subscription usage load (returns immediately with `null` if in-memory TTL is still valid).
     * Callers should NOT tie the returned [Job] to UI cancellation; closing UI leaves the RPC running.
     */
    fun load(deviceId: String, agentId: String, force: Boolean = false): Job? {
        if (deviceId.isBlank() || agentId.isBlank() || ownerScope.isDisposed) return null
        val k = memKey(deviceId, agentId)
        val now = clock()
        synchronized(lock) {
            if (ownerScope.isDisposed) return null
            val cur = entries[k] ?: run {
                ensurePersistedLoadedLocked()
                persisted[storageKey(deviceId, agentId)]
            }
            if (!force && cur != null && cur.response != null && cur.fetchedAt > 0L) {
                val u = cur.response.usage
                if (!cur.response.supported || (u != null && u.status != "error")) {
                    val ttl = if (u != null) ttlForUsage(u) else USAGE_CACHE_TTL_MS
                    if (now - cur.fetchedAt < ttl) {
                        return null
                    }
                }
            }
            val gen = generations[k] ?: 0L
            val running = inflight[k]
            if (running != null && running.generation == gen && (!force || running.forced)) {
                return running.job
            }
            val base = cur ?: EMPTY_ENTRY
            entries[k] = base.copy(loading = true, error = if (force) null else base.error)
            bumpVersionLocked()

            lateinit var task: InflightTask
            val job = ownerScope.coroutineScope.launch(start = CoroutineStart.LAZY) {
                runLoad(deviceId, agentId, k, gen, force) { task }
            }
            task = InflightTask(job = job, forced = force, generation = gen)
            inflight[k] = task
            job.start()
            return job
        }
    }

    fun invalidate(deviceId: String, agentId: String) {
        if (deviceId.isBlank() || agentId.isBlank()) return
        val k = memKey(deviceId, agentId)
        val sk = storageKey(deviceId, agentId)
        synchronized(lock) {
            generations[k] = (generations[k] ?: 0L) + 1L
            inflight.remove(k)
            entries[k] = EMPTY_ENTRY
            removePersistedLocked(sk)
            bumpVersionLocked()
        }
    }

    fun invalidateDevice(deviceId: String) {
        if (deviceId.isBlank()) return
        val memPrefix = "$deviceId\u0000"
        val diskPrefix = "$deviceId:"
        synchronized(lock) {
            val memKeys = (entries.keys + inflight.keys + generations.keys).filter { it.startsWith(memPrefix) }.distinct()
            for (k in memKeys) {
                generations[k] = (generations[k] ?: 0L) + 1L
                inflight.remove(k)
                entries[k] = EMPTY_ENTRY
            }
            ensurePersistedLoadedLocked()
            val diskKeys = persisted.keys.filter { it.startsWith(diskPrefix) }.toList()
            if (diskKeys.isNotEmpty()) {
                val map = readPersistedMapLocked()
                for (sk in diskKeys) {
                    persisted.remove(sk)
                    map.remove(sk)
                }
                writePersistedMapLocked(map)
            }
            bumpVersionLocked()
        }
    }

    fun clearAll() {
        synchronized(lock) {
            for (k in (entries.keys + inflight.keys + generations.keys).toList()) {
                generations[k] = (generations[k] ?: 0L) + 1L
            }
            inflight.clear()
            entries.clear()
            persisted.clear()
            persistedLoaded = true
            cacheStore.delete(PERSISTED_USAGE_KEY)
            bumpVersionLocked()
        }
    }

    private suspend fun runLoad(
        deviceId: String,
        agentId: String,
        k: String,
        gen: Long,
        force: Boolean,
        taskProvider: () -> InflightTask,
    ) {
        fun isCurrent(): Boolean = synchronized(lock) { (generations[k] ?: 0L) == gen }

        try {
            val res = fetcher(deviceId, agentId, force)
            if (!isCurrent()) return
            val receivedAt = clock()

            if (!res.supported) {
                synchronized(lock) {
                    if ((generations[k] ?: 0L) != gen) return
                    removePersistedLocked(storageKey(deviceId, agentId))
                    entries[k] = SubscriptionUsageEntry(
                        response = res,
                        loading = false,
                        error = null,
                        fetchedAt = receivedAt,
                        liveAt = 0L,
                    )
                    bumpVersionLocked()
                }
                return
            }

            val usage = res.usage
            val queriedAtMs = usage?.queriedAt?.toLong() ?: 0L
            val isStaleDeviceCache =
                !force &&
                    res.cached &&
                    usage != null &&
                    usage.status != "error" &&
                    queriedAtMs > 0L &&
                    (receivedAt - queriedAtMs) >= ttlForUsage(usage)

            if (isStaleDeviceCache) {
                // Immediately surface the device's cached snapshot while joining its detached background refresh.
                taskProvider().forced = true
                synchronized(lock) {
                    if ((generations[k] ?: 0L) != gen) return
                    if (usage.status == "ok") persistResponseLocked(deviceId, agentId, res, receivedAt)
                    entries[k] = SubscriptionUsageEntry(
                        response = res,
                        loading = true,
                        error = null,
                        fetchedAt = receivedAt,
                        liveAt = 0L,
                    )
                    bumpVersionLocked()
                }
                try {
                    val fresh = fetcher(deviceId, agentId, true)
                    if (!isCurrent()) return
                    val freshReceivedAt = clock()
                    val freshUsage = fresh.usage
                    synchronized(lock) {
                        if ((generations[k] ?: 0L) != gen) return
                        if (fresh.supported && freshUsage != null && freshUsage.status != "error") {
                            persistResponseLocked(deviceId, agentId, fresh, freshReceivedAt)
                            entries[k] = SubscriptionUsageEntry(
                                response = fresh,
                                loading = false,
                                error = null,
                                fetchedAt = freshReceivedAt,
                                liveAt = if (fresh.cached) 0L else freshReceivedAt,
                            )
                        } else {
                            // Preserve valid cached snapshot if silent background revalidation returned an error.
                            val prev = entries[k] ?: EMPTY_ENTRY
                            entries[k] = prev.copy(loading = false, fetchedAt = 0L, liveAt = 0L)
                        }
                        bumpVersionLocked()
                    }
                } catch (err: CancellationException) {
                    throw err
                } catch (_: Throwable) {
                    if (!isCurrent()) return
                    synchronized(lock) {
                        if ((generations[k] ?: 0L) != gen) return
                        val prev = entries[k] ?: EMPTY_ENTRY
                        entries[k] = prev.copy(loading = false, fetchedAt = 0L, liveAt = 0L)
                        bumpVersionLocked()
                    }
                }
                return
            }

            if (usage != null && usage.status == "error") {
                synchronized(lock) {
                    if ((generations[k] ?: 0L) != gen) return
                    val prevResp = entries[k]?.response
                        ?: persisted[storageKey(deviceId, agentId)]?.response
                    if (prevResp != null && prevResp.supported && prevResp.usage != null && prevResp.usage.status != "error") {
                        entries[k] = SubscriptionUsageEntry(
                            response = prevResp,
                            loading = false,
                            error = usage.error ?: l10n("获取订阅用量失败"),
                            fetchedAt = 0L,
                            liveAt = entries[k]?.liveAt ?: 0L,
                        )
                    } else {
                        entries[k] = SubscriptionUsageEntry(
                            response = res,
                            loading = false,
                            error = null,
                            fetchedAt = 0L,
                            liveAt = 0L,
                        )
                    }
                    bumpVersionLocked()
                }
                return
            }

            synchronized(lock) {
                if ((generations[k] ?: 0L) != gen) return
                persistResponseLocked(deviceId, agentId, res, receivedAt)
                entries[k] = SubscriptionUsageEntry(
                    response = res,
                    loading = false,
                    error = null,
                    fetchedAt = receivedAt,
                    liveAt = if (res.cached) 0L else receivedAt,
                )
                bumpVersionLocked()
            }
        } catch (err: CancellationException) {
            throw err
        } catch (err: Throwable) {
            if (!isCurrent()) return
            synchronized(lock) {
                if ((generations[k] ?: 0L) != gen) return
                val prev = entries[k] ?: persisted[storageKey(deviceId, agentId)] ?: EMPTY_ENTRY
                entries[k] = prev.copy(
                    loading = false,
                    error = err.message ?: l10n("请求失败"),
                    fetchedAt = 0L,
                )
                bumpVersionLocked()
            }
        } finally {
            synchronized(lock) {
                val running = inflight[k]
                if (running != null && running.generation == gen && running === runCatching { taskProvider() }.getOrNull()) {
                    inflight.remove(k)
                }
            }
        }
    }

    private fun ensurePersistedLoadedLocked() {
        if (persistedLoaded) return
        persistedLoaded = true
        val map = readPersistedMapLocked()
        for ((sk, rec) in map) {
            val u = rec.response.usage
            if (rec.response.supported && u != null && u.status == "ok" && u.queriedAt.isFinite()) {
                persisted[sk] = SubscriptionUsageEntry(
                    response = rec.response.copy(cached = true),
                    loading = false,
                    error = null,
                    fetchedAt = 0L,
                    liveAt = 0L,
                )
            }
        }
    }

    private fun persistResponseLocked(
        deviceId: String,
        agentId: String,
        res: SubscriptionUsageResponse,
        nowMs: Long,
    ) {
        ensurePersistedLoadedLocked()
        val sk = storageKey(deviceId, agentId)
        val map = readPersistedMapLocked()
        val u = res.usage
        if (res.supported && u != null && u.status == "ok") {
            val cachedCopy = res.copy(cached = true)
            map[sk] = PersistedUsageRecord(response = cachedCopy, savedAt = nowMs)
            persisted[sk] = SubscriptionUsageEntry(
                response = cachedCopy,
                loading = false,
                error = null,
                fetchedAt = 0L,
                liveAt = 0L,
            )
        } else {
            map.remove(sk)
            persisted.remove(sk)
        }
        writePersistedMapLocked(map)
    }

    private fun removePersistedLocked(sk: String) {
        ensurePersistedLoadedLocked()
        persisted.remove(sk)
        val map = readPersistedMapLocked()
        if (map.remove(sk) != null) {
            writePersistedMapLocked(map)
        }
    }

    private fun readPersistedMapLocked(): MutableMap<String, PersistedUsageRecord> {
        val raw = cacheStore.read(PERSISTED_USAGE_KEY) ?: return LinkedHashMap()
        return runCatching {
            val decoded = AAJson.decodeFromString(
                MapSerializer(String.serializer(), PersistedUsageRecord.serializer()),
                raw,
            )
            val out = LinkedHashMap<String, PersistedUsageRecord>()
            for ((k, v) in decoded) {
                val u = v.response.usage
                if (v.response.supported && u != null && u.status == "ok" && u.queriedAt.isFinite()) {
                    out[k] = v.copy(response = v.response.copy(cached = true))
                }
            }
            out
        }.getOrElse { LinkedHashMap() }
    }

    private fun writePersistedMapLocked(map: MutableMap<String, PersistedUsageRecord>) {
        runCatching {
            if (map.isEmpty()) {
                cacheStore.delete(PERSISTED_USAGE_KEY)
                return
            }
            val payload = if (map.size > MAX_PERSISTED_ENTRIES) {
                map.entries
                    .sortedByDescending { it.value.savedAt }
                    .take(MAX_PERSISTED_ENTRIES)
                    .associate { it.key to it.value }
            } else {
                map
            }
            cacheStore.write(
                PERSISTED_USAGE_KEY,
                AAJsonWithDefaults.encodeToString(
                    MapSerializer(String.serializer(), PersistedUsageRecord.serializer()),
                    payload,
                ),
            )
        }
    }

    private fun bumpVersionLocked() {
        _version.value = _version.value + 1L
    }

    private fun memKey(deviceId: String, agentId: String): String = "$deviceId\u0000$agentId"
    private fun storageKey(deviceId: String, agentId: String): String = "$deviceId:$agentId"

    companion object {
        const val USAGE_CACHE_TTL_MS: Long = 10L * 60_000L
        const val USAGE_NON_OK_TTL_MS: Long = 60_000L
        const val USAGE_LIVE_WINDOW_MS: Long = 60_000L
        const val USAGE_RPC_TIMEOUT_MS: Long = 60_000L
        private const val MAX_PERSISTED_ENTRIES = 32
        private const val PERSISTED_USAGE_KEY = "subscription_usage_cache_v1"

        private val EMPTY_ENTRY = SubscriptionUsageEntry()

        fun ttlForUsage(usage: SubscriptionUsageResponse.Usage): Long =
            if (usage.status == "ok") USAGE_CACHE_TTL_MS else USAGE_NON_OK_TTL_MS

        /** Compact relative age string matching Web v3 (`刚刚` / `3分钟前` / `2小时前` / `2天前`). */
        fun formatUsageAgeZh(queriedAtMs: Long, nowMs: Long): String {
            val elapsedMs = (nowMs - queriedAtMs).coerceAtLeast(0L)
            if (elapsedMs < 60_000L) return l10n("刚刚")
            val minutes = (elapsedMs / 60_000L).toInt()
            if (minutes < 60) return l10n("{0}分钟前", minutes)
            val hours = minutes / 60
            if (hours < 48) return l10n("{0}小时前", hours)
            val days = hours / 24
            return l10n("{0}天前", days)
        }
    }
}
