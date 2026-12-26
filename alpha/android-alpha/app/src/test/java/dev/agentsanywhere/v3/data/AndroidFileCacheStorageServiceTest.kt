package dev.agentsanywhere.v3.data

import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.services.CacheStorageKeyValidator
import dev.agentsanywhere.v3.core.services.InvalidCacheStorageKeyException
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

class AndroidFileCacheStorageServiceTest {
    private lateinit var tempDir: File

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("aa-file-cache-test").toFile()
    }

    @After
    fun tearDown() {
        tempDir.deleteRecursively()
    }

    @Test
    fun atomicWritePreservesLegacyFileCacheStoreLayoutAndLeavesNoTmpFiles() {
        val service = AndroidFileCacheStorageService(tempDir)
        val rawAccountKey = "https://v3.agents-anywhere.com/api/control::usr_123"
        val ns = CacheStorageKeyValidator.sanitizeNamespace(rawAccountKey)
        val cache = LocalCache(service, rawAccountKey)

        val dev = ListDevicesResponseDeviceRecord(
            id = "dev-1",
            name = "Workstation",
            platform = "macos",
            connectorVersion = "3.0.1",
            modeHint = "normal",
            presence = "online",
            createdAt = "2026-12-26T00:00:00Z",
            lastSeenAt = "2026-12-26T00:00:00Z",
        )
        cache.saveDevices(listOf(dev))

        // Exact legacy path on disk: <root>/<safeScope>/devices.json
        val expectedFile = File(File(tempDir, ns), "devices.json")
        assertTrue("Expected legacy cache file at ${expectedFile.path}", expectedFile.isFile)
        assertEquals(listOf(dev), cache.devices())

        // Zero leftover .tmp staging files in namespace directory.
        val leftoverTmp = File(tempDir, ns).listFiles().orEmpty().filter { it.name.endsWith(".tmp") }
        assertTrue("Expected no leftover .tmp files, found $leftoverTmp", leftoverTmp.isEmpty())
    }

    @Test
    fun namespaceIsolationAndColonEncodingWorkOnDisk() {
        val service = AndroidFileCacheStorageService(tempDir)
        service.writeBytes("account:a", "snap.bin", byteArrayOf(10, 20))
        service.writeBytes("account_a", "snap.bin", byteArrayOf(30, 40))

        assertArrayEquals(byteArrayOf(10, 20), service.readBytes("account:a", "snap.bin"))
        assertArrayEquals(byteArrayOf(30, 40), service.readBytes("account_a", "snap.bin"))
        assertEquals(listOf("snap.bin"), service.listKeys("account:a"))

        service.clear("account:a")
        assertNull(service.readBytes("account:a", "snap.bin"))
        assertArrayEquals(byteArrayOf(30, 40), service.readBytes("account_a", "snap.bin"))
    }

    @Test
    fun pathTraversalIsRejectedBeforeTouchingDisk() {
        val service = AndroidFileCacheStorageService(tempDir)
        val attacks = listOf("../escape", "..", "a/b", "a\\b", "bad\u0000name", " ")
        for (attack in attacks) {
            val nsFailed = runCatching { service.writeBytes(attack, "ok.json", byteArrayOf(1)) }
                .exceptionOrNull() is InvalidCacheStorageKeyException
            assertTrue("Expected InvalidCacheStorageKeyException for namespace=$attack", nsFailed)

            val keyFailed = runCatching { service.writeBytes("default", attack, byteArrayOf(1)) }
                .exceptionOrNull() is InvalidCacheStorageKeyException
            assertTrue("Expected InvalidCacheStorageKeyException for key=$attack", keyFailed)
        }
        assertFalse(File(tempDir.parentFile, "escape").exists())
    }

    @Test
    fun unreadableOrDirectoryCollisionReturnsNullGracefully() {
        val service = AndroidFileCacheStorageService(tempDir)
        val fakeDirAsKey = File(File(tempDir, "default"), "corrupt.json")
        fakeDirAsKey.mkdirs()
        assertNull(service.readBytes("default", "corrupt.json"))
    }
}
