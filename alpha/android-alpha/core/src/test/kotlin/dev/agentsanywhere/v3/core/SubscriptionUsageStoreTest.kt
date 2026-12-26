package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.cache.InMemoryCacheStore
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import dev.agentsanywhere.v3.core.sync.UsageFreshness
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import java.util.concurrent.atomic.AtomicInteger

class SubscriptionUsageStoreTest {
    private fun okUsage(
        agentId: String = "claude",
        queriedAt: Long = 1_000_000L,
        cached: Boolean = false,
        usedPercent: Double = 28.0,
        plan: String = "Max 20x",
    ): SubscriptionUsageResponse = SubscriptionUsageResponse(
        agentId = agentId,
        supported = true,
        cached = cached,
        usage = SubscriptionUsageResponse.Usage(
            status = "ok",
            plan = plan,
            windows = listOf(
                SubscriptionUsageResponse.Usage.Window(
                    name = "five_hour",
                    usedPercent = usedPercent,
                    resetsAt = null,
                ),
            ),
            extra = null,
            credits = null,
            error = null,
            queriedAt = queriedAt.toDouble(),
        ),
    )

    private fun statusUsage(
        status: String,
        queriedAt: Long = 1_000_000L,
        cached: Boolean = false,
        error: String? = null,
    ): SubscriptionUsageResponse = SubscriptionUsageResponse(
        agentId = "claude",
        supported = true,
        cached = cached,
        usage = SubscriptionUsageResponse.Usage(
            status = status,
            plan = null,
            windows = emptyList(),
            extra = null,
            credits = null,
            error = error,
            queriedAt = queriedAt.toDouble(),
        ),
    )

    @Test
    fun `persisted ok snapshot hydrates instantly as cached and skips redundant refresh when fresh`(): Unit = runBlocking {
        val fakeClock = FakeClockService(initialNowMs = 2_000_000L)
        val disk = InMemoryCacheStore()
        val scope = Scope.root("usage-test-1", dispatcher = Dispatchers.Unconfined)

        // First store fetches live snapshot and persists it to disk.
        val store1 = SubscriptionUsageStore(
            ownerScope = scope,
            cacheStore = disk,
            clockService = fakeClock,
            fetcher = { _, _, _ -> okUsage(queriedAt = fakeClock.nowMs(), cached = false, usedPercent = 42.0) },
        )
        store1.load("dev1", "claude", force = false)?.join()
        val liveEntry = store1.get("dev1", "claude")
        assertEquals(UsageFreshness.LIVE, liveEntry.freshness(fakeClock.nowMs()))
        assertEquals(42.0, liveEntry.usage!!.windows[0].usedPercent)

        // After 60 seconds, live entry naturally ages into CACHED on client clock.
        assertEquals(UsageFreshness.CACHED, liveEntry.freshness(fakeClock.nowMs() + 60_000L))

        // Cold-start second store reads disk in 0ms before any RPC.
        val calls = mutableListOf<Boolean>()
        val store2 = SubscriptionUsageStore(
            ownerScope = scope,
            cacheStore = disk,
            clockService = fakeClock,
            fetcher = { _, _, refresh ->
                calls += refresh
                // Device cache is still fresh (< 10m old) -> must NOT follow up with refresh=true.
                okUsage(queriedAt = fakeClock.nowMs() - 2 * 60_000L, cached = true, usedPercent = 42.0)
            },
        )
        val warm = store2.get("dev1", "claude")
        assertNotNull(warm.usage)
        assertTrue(warm.response!!.cached)
        assertEquals(UsageFreshness.CACHED, warm.freshness(fakeClock.nowMs()))

        // Align with device cache once: only refresh=false is issued, zero follow-up refresh=true.
        store2.load("dev1", "claude", force = false)?.join()
        assertEquals(listOf(false), calls)
        assertEquals(UsageFreshness.CACHED, store2.get("dev1", "claude").freshness(fakeClock.nowMs()))

        // Within 10-minute in-memory TTL, re-opening issues 0 RPCs.
        fakeClock.advanceBy(5 * 60_000L)
        assertNull(store2.load("dev1", "claude", force = false))
        assertEquals(listOf(false), calls)
        scope.dispose()
    }

    @Test
    fun `stale device cache triggers SWR background refresh and updates to live`(): Unit = runBlocking {
        val now = 5_000_000L
        val disk = InMemoryCacheStore()
        val scope = Scope.root("usage-test-2", dispatcher = Dispatchers.Unconfined)
        val refreshGate = CompletableDeferred<SubscriptionUsageResponse>()
        val calls = mutableListOf<Boolean>()

        val store = SubscriptionUsageStore(
            ownerScope = scope,
            cacheStore = disk,
            clockService = FakeClockService(initialNowMs = now),
            fetcher = { _, _, refresh ->
                calls += refresh
                if (!refresh) {
                    // 12 minutes old cached snapshot from device -> stale (> 10m).
                    okUsage(queriedAt = now - 12 * 60_000L, cached = true, usedPercent = 24.0)
                } else {
                    refreshGate.await()
                }
            },
        )

        val job = store.load("dev1", "claude", force = false)!!
        // Mid-flight: old cached numbers are already visible AND loading == true!
        val mid = store.get("dev1", "claude")
        assertTrue(mid.loading)
        assertEquals(24.0, mid.usage!!.windows[0].usedPercent)
        assertEquals(UsageFreshness.CACHED, mid.freshness(now))

        // Release refresh=true with fresh live response.
        refreshGate.complete(okUsage(queriedAt = now, cached = false, usedPercent = 28.0))
        job.join()

        val done = store.get("dev1", "claude")
        assertFalse(done.loading)
        assertEquals(listOf(false, true), calls)
        assertEquals(28.0, done.usage!!.windows[0].usedPercent)
        assertEquals(UsageFreshness.LIVE, done.freshness(now))
        scope.dispose()
    }

    @Test
    fun `concurrent requests deduplicate and transient refresh error preserves last valid cache`(): Unit = runBlocking {
        val now = 3_000_000L
        val disk = InMemoryCacheStore()
        val scope = Scope.root("usage-test-3", dispatcher = Dispatchers.Unconfined)
        val rpcCount = AtomicInteger(0)
        val gate = CompletableDeferred<SubscriptionUsageResponse>()

        val store = SubscriptionUsageStore(
            ownerScope = scope,
            cacheStore = disk,
            clockService = FakeClockService(initialNowMs = now),
            fetcher = { _, _, refresh ->
                val n = rpcCount.incrementAndGet()
                if (n == 1) gate.await() else error("upstream timeout")
            },
        )

        val j1 = store.load("dev1", "claude", force = false)!!
        val j2 = store.load("dev1", "claude", force = false)!!
        assertEquals(j1, j2)
        assertEquals(1, rpcCount.get())

        gate.complete(okUsage(queriedAt = now, cached = false, usedPercent = 50.0))
        j1.join()

        // Force refresh fails -> previous valid cache MUST be preserved!
        store.load("dev1", "claude", force = true)?.join()
        val afterErr = store.get("dev1", "claude")
        assertFalse(afterErr.loading)
        assertEquals(50.0, afterErr.usage!!.windows[0].usedPercent)
        assertNotNull(afterErr.error)
        scope.dispose()
    }

    @Test
    fun `invalidate clears persisted disk cache and ignores stale inflight completion`(): Unit = runBlocking {
        val now = 4_000_000L
        val disk = InMemoryCacheStore()
        val scope = Scope.root("usage-test-4", dispatcher = Dispatchers.Unconfined)
        val gate = CompletableDeferred<SubscriptionUsageResponse>()

        val store = SubscriptionUsageStore(
            ownerScope = scope,
            cacheStore = disk,
            clockService = FakeClockService(initialNowMs = now),
            fetcher = { _, _, _ -> gate.await() },
        )

        val job = store.load("dev1", "claude", force = true)!!
        store.invalidate("dev1", "claude")
        gate.complete(okUsage(queriedAt = now, cached = false, usedPercent = 77.0))
        job.join()

        assertNull(store.get("dev1", "claude").usage)
        assertFalse(store.get("dev1", "claude").loading)
        scope.dispose()
    }

    @Test
    fun `non-ok status clears persisted cache and formats relative age cleanly`(): Unit = runBlocking {
        val now = 9_000_000L
        val disk = InMemoryCacheStore()
        val scope = Scope.root("usage-test-5", dispatcher = Dispatchers.Unconfined)
        var step = 0
        val store = SubscriptionUsageStore(
            ownerScope = scope,
            cacheStore = disk,
            clockService = FakeClockService(initialNowMs = now),
            fetcher = { _, _, _ ->
                if (step++ == 0) okUsage(queriedAt = now, cached = false)
                else statusUsage("signed_out", queriedAt = now)
            },
        )
        store.load("dev1", "claude", force = false)?.join()
        assertNotNull(store.get("dev1", "claude").usage)

        store.load("dev1", "claude", force = true)?.join()
        assertEquals("signed_out", store.get("dev1", "claude").usage!!.status)
        assertNull(store.get("dev1", "claude").freshness(now))

        // Fresh store sees no persisted ok snapshot after signed_out cleared it.
        val store2 = SubscriptionUsageStore(ownerScope = scope, cacheStore = disk, clockService = FakeClockService(initialNowMs = now), fetcher = { _, _, _ -> okUsage() })
        assertNull(store2.get("dev1", "claude").usage)

        assertEquals("刚刚", SubscriptionUsageStore.formatUsageAgeZh(now - 59_999L, now))
        assertEquals("1分钟前", SubscriptionUsageStore.formatUsageAgeZh(now - 60_000L, now))
        assertEquals("8分钟前", SubscriptionUsageStore.formatUsageAgeZh(now - 8 * 60_000L, now))
        assertEquals("59分钟前", SubscriptionUsageStore.formatUsageAgeZh(now - 59 * 60_000L, now))
        assertEquals("1小时前", SubscriptionUsageStore.formatUsageAgeZh(now - 60 * 60_000L, now))
        assertEquals("47小时前", SubscriptionUsageStore.formatUsageAgeZh(now - 47 * 3_600_000L, now))
        assertEquals("2天前", SubscriptionUsageStore.formatUsageAgeZh(now - 48 * 3_600_000L, now))
        assertEquals("3天前", SubscriptionUsageStore.formatUsageAgeZh(now - 3 * 86_400_000L, now))
        scope.dispose()
    }
}
