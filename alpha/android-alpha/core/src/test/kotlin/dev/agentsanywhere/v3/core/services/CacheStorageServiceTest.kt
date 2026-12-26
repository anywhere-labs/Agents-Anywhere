package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.generated.SubscriptionUsageResponse
import dev.agentsanywhere.v3.core.merge.DeviceSessionSlicePayload
import dev.agentsanywhere.v3.core.merge.MergedSessionSummary
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.sync.SubscriptionUsageStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class CacheStorageServiceTest {

    @Test
    fun inMemoryCacheStorageRoundTripCountersAndDefensiveCopy() {
        val storage = InMemoryCacheStorage()
        val original = byteArrayOf(1, 2, 3, 4)

        assertNull(storage.readBytes("account:u1", "blob.bin"))
        storage.writeBytes("account:u1", "blob.bin", original)
        // Mutating caller buffer after write must not corrupt stored bytes.
        original[0] = 99
        val loaded = storage.readBytes("account:u1", "blob.bin")
        assertContentEquals(byteArrayOf(1, 2, 3, 4), loaded)
        // Mutating returned buffer must not corrupt stored bytes.
        loaded!![1] = 88
        assertContentEquals(byteArrayOf(1, 2, 3, 4), storage.readBytes("account:u1", "blob.bin"))

        storage.writeText("account:u1", "greeting.txt", "你好 Wave B")
        assertEquals("你好 Wave B", storage.readText("account:u1", "greeting.txt"))
        assertEquals(listOf("blob.bin", "greeting.txt"), storage.listKeys("account:u1"))

        storage.remove("account:u1", "blob.bin")
        assertNull(storage.readBytes("account:u1", "blob.bin"))
        assertEquals(listOf("greeting.txt"), storage.listKeys("account:u1"))

        assertEquals(5L, storage.readCount)
        assertEquals(2L, storage.writeCount)
        assertEquals(1L, storage.removeCount)
        assertEquals(2L, storage.listCount)

        storage.clear("account:u1")
        assertEquals(1L, storage.clearCount)
        assertTrue(storage.listKeys("account:u1").isEmpty())
        assertTrue(storage.namespaces().isEmpty())

        storage.resetStats()
        assertEquals(0L, storage.readCount)
        assertEquals(0L, storage.writeCount)
    }

    @Test
    fun pathTraversalControlCharsAndBlankIdentifiersAreRejectedAcrossAllOperations() {
        val storage = InMemoryCacheStorage()
        val badValues = listOf(
            "",
            "   ",
            ".",
            "..",
            "../secret",
            "a..b",
            "dir/file",
            "dir\\file",
            "bad\u0000key",
            "line\nbreak",
            "tab\tchar",
            "del\u007Fchar",
            "a".repeat(256),
        )

        for (bad in badValues) {
            assertFailsWith<InvalidCacheStorageKeyException>("readBytes namespace=$bad") {
                storage.readBytes(bad, "ok.json")
            }
            assertFailsWith<InvalidCacheStorageKeyException>("readBytes key=$bad") {
                storage.readBytes("default", bad)
            }
            assertFailsWith<InvalidCacheStorageKeyException>("writeBytes namespace=$bad") {
                storage.writeBytes(bad, "ok.json", byteArrayOf(1))
            }
            assertFailsWith<InvalidCacheStorageKeyException>("writeBytes key=$bad") {
                storage.writeBytes("default", bad, byteArrayOf(1))
            }
            assertFailsWith<InvalidCacheStorageKeyException>("remove namespace=$bad") {
                storage.remove(bad, "ok.json")
            }
            assertFailsWith<InvalidCacheStorageKeyException>("remove key=$bad") {
                storage.remove("default", bad)
            }
            assertFailsWith<InvalidCacheStorageKeyException>("clear namespace=$bad") {
                storage.clear(bad)
            }
            assertFailsWith<InvalidCacheStorageKeyException>("listKeys namespace=$bad") {
                storage.listKeys(bad)
            }
            assertFailsWith<InvalidCacheStorageKeyException>("forNamespace=$bad") {
                storage.forNamespace(bad)
            }
        }
    }

    @Test
    fun segmentEncodingPreservesLegacyNamesAndAvoidsCollisions() {
        assertEquals(
            "https___v3.agents-anywhere.com_api_control__usr_123",
            CacheStorageKeyValidator.sanitizeNamespace("https://v3.agents-anywhere.com/api/control::usr_123"),
        )
        assertEquals("default", CacheStorageKeyValidator.sanitizeNamespace("   "))
        assertEquals("default", CacheStorageKeyValidator.sanitizeNamespace("."))
        assertEquals("a_b", CacheStorageKeyValidator.sanitizeNamespace("a..b"))

        // Legacy unreserved characters pass through unchanged.
        assertEquals("devices.json", CacheStorageKeyValidator.encodeFileSegment("devices.json"))
        assertEquals("slice_abc-123_XYZ.json", CacheStorageKeyValidator.encodeFileSegment("slice_abc-123_XYZ.json"))

        // Colon and percent encode losslessly with zero collisions.
        val encColon = CacheStorageKeyValidator.encodeFileSegment("account:u1", kind = "namespace")
        val encUnderscore = CacheStorageKeyValidator.encodeFileSegment("account_u1", kind = "namespace")
        val encLiteralPct = CacheStorageKeyValidator.encodeFileSegment("account%3Au1", kind = "namespace")
        assertTrue(encColon != encUnderscore)
        assertTrue(encColon != encLiteralPct)
        assertEquals("account:u1", CacheStorageKeyValidator.decodeFileSegment(encColon))
        assertEquals("account_u1", CacheStorageKeyValidator.decodeFileSegment(encUnderscore))
        assertEquals("account%3Au1", CacheStorageKeyValidator.decodeFileSegment(encLiteralPct))
    }

    @Test
    fun multiAccountNamespacesAreStrictlyIsolatedOnClearAndRemove() {
        val storage = InMemoryCacheStorage()
        val acctA = storage.forNamespace("account:alpha")
        val acctB = storage.forNamespace("account:beta")
        val lan = storage.forNamespace("lan-local")

        acctA.writeText("devices.json", """["a"]""")
        acctB.writeText("devices.json", """["b"]""")
        lan.writeText("devices.json", """["lan"]""")

        acctA.clear()
        assertNull(acctA.readText("devices.json"))
        assertEquals("""["b"]""", acctB.readText("devices.json"))
        assertEquals("""["lan"]""", lan.readText("devices.json"))

        acctB.remove("devices.json")
        assertNull(acctB.readText("devices.json"))
        assertEquals("""["lan"]""", lan.readText("devices.json"))
    }

    @Test
    fun localCacheAndSubscriptionUsagePureMemoryRoundTripAndCorruptDataResilience() = runBlocking {
        val storage = InMemoryCacheStorage()
        val ns = CacheStorageKeyValidator.sanitizeNamespace("https://alpha.agents-anywhere.com/api/control::usr_1")
        val cache = LocalCache(storage, ns)

        val dev = ListDevicesResponseDeviceRecord(
            id = "dev-1",
            name = "MacBook Pro",
            platform = "macos",
            connectorVersion = "3.0.1",
            modeHint = "normal",
            presence = "online",
            createdAt = "2026-12-26T00:00:00Z",
            lastSeenAt = "2026-12-26T00:00:00Z",
        )
        val slice = DeviceSessionSlicePayload(
            projects = listOf("/work/repo"),
            sessions = listOf(
                MergedSessionSummary(
                    id = "claude:s1",
                    title = "Wave B Cache",
                    agent = "claude",
                    deviceId = "dev-1",
                    cwd = "/work/repo",
                    state = "idle",
                    updatedAt = "2026-12-26T00:00:00Z",
                ),
            ),
        )
        cache.saveDevices(listOf(dev))
        cache.saveSessionSlice("dev-1", slice)
        assertEquals(listOf(dev), cache.devices())
        assertEquals(slice, cache.sessionSlice("dev-1"))
        assertEquals(mapOf("dev-1" to slice), cache.allSessionSlices(listOf("dev-1", "dev-missing")))

        // Corrupt JSON payloads degrade gracefully instead of crashing.
        storage.writeBytes(ns, "devices.json", "{truncated-json".toByteArray())
        assertTrue(cache.devices().isEmpty())

        // Write error injection does not crash LocalCache best-effort writes.
        storage.injectWriteError(IOException("disk full"))
        cache.saveDevices(listOf(dev))
        storage.injectWriteError(null)

        // Corrupt legacy snapshot_index containing an illegal traversal key never throws.
        storage.writeText(ns, "snapshot_index.json", """["../escape","valid_old_snap"]""")
        storage.writeText(ns, "valid_old_snap.json", """{"old":true}""")
        cache.purgeLegacySnapshots()
        assertNull(storage.readText(ns, "valid_old_snap.json"))
        assertNull(storage.readText(ns, "snapshot_index.json"))

        // SubscriptionUsageStore pure-memory cold-start warm preload + corrupt data recovery.
        val scope = Scope.root("cache-usage-test", dispatcher = Dispatchers.Default)
        try {
            val clock = FakeClockService(initialNowMs = 1_750_000_000_000L)
            val usageStore = SubscriptionUsageStore(
                ownerScope = scope,
                cacheStore = storage.forNamespace(ns).asCacheStore(),
                clockService = clock,
                fetcher = { _, agentId, _ ->
                    SubscriptionUsageResponse(
                        agentId = agentId,
                        supported = true,
                        cached = false,
                        usage = SubscriptionUsageResponse.Usage(
                            status = "ok",
                            plan = "Max 20x",
                            windows = listOf(
                                SubscriptionUsageResponse.Usage.Window(
                                    name = "five_hour",
                                    usedPercent = 32.0,
                                    resetsAt = null,
                                ),
                            ),
                            extra = null,
                            credits = null,
                            error = null,
                            queriedAt = clock.nowMs().toDouble(),
                        ),
                    )
                },
            )
            usageStore.load("dev-1", "claude", force = false)?.join()
            assertEquals("Max 20x", usageStore.get("dev-1", "claude").usage?.plan)

            // Fresh store cold-starts immediately from InMemoryCacheStorage at 0ms.
            val warmStore = SubscriptionUsageStore(
                ownerScope = scope,
                cacheStore = storage.forNamespace(ns).asCacheStore(),
                clockService = clock,
                fetcher = { _, _, _ -> error("should not fetch during 0ms warm read") },
            )
            val hydrated = warmStore.get("dev-1", "claude")
            assertEquals("Max 20x", hydrated.usage?.plan)
            assertEquals(true, hydrated.response?.cached)

            // Corrupt usage JSON falls back cleanly to empty.
            storage.writeBytes(ns, "subscription_usage_cache_v1.json", byteArrayOf(0xFF.toByte(), 0x00, 0x7B))
            val corruptStore = SubscriptionUsageStore(
                ownerScope = scope,
                cacheStore = storage.forNamespace(ns).asCacheStore(),
                clockService = clock,
                fetcher = { _, _, _ -> error("not called") },
            )
            assertNull(corruptStore.get("dev-1", "claude").response)
        } finally {
            scope.dispose()
        }
    }

    @Test
    fun mountPeripheralServicesRegistersCacheStorageOnScope() {
        val scope = Scope.root("peripheral-cache-test")
        try {
            val mem = InMemoryCacheStorage()
            val mounted = mountPeripheralServices(
                scope = scope,
                http = MockHttpService(),
                secretStore = InMemorySecretStoreService(),
                clock = FakeClockService(),
                cacheStorage = mem,
            )
            assertSame(mem, mounted.cacheStorage)
            assertSame(mem, scope.require(PeripheralKeys.cacheStorage))
        } finally {
            scope.disposeAsync()
        }
    }
}
