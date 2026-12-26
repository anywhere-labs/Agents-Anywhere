package dev.agentsanywhere.v3.data

import dev.agentsanywhere.v3.core.cache.LocalCache
import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.services.CacheStorageKeyValidator
import dev.agentsanywhere.v3.core.services.InvalidCacheStorageKeyException
import dev.agentsanywhere.v3.platform.DefaultFileReplaceOps
import dev.agentsanywhere.v3.platform.FileReplaceOps
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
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

    @Test
    fun failedMovePreservesOriginalTargetContentWithoutPreDeleteOrLeftoverBak() {
        val seedService = AndroidFileCacheStorageService(tempDir)
        val originalBytes = """{"version":1,"stable":true}""".toByteArray(Charsets.UTF_8)
        seedService.writeBytes("acct-safe", "devices.json", originalBytes)

        // Inject failure where Files.move fails AND renaming temp -> target always fails,
        // while staging target -> .bak and restoring .bak -> target succeed.
        val failingOps = object : FileReplaceOps {
            override fun moveAtomicReplace(source: File, target: File) {
                throw IOException("simulated atomic move unsupported")
            }

            override fun moveReplace(source: File, target: File) {
                if (source.name.endsWith(".bak")) {
                    DefaultFileReplaceOps.moveReplace(source, target)
                    return
                }
                throw IOException("simulated replace move failure")
            }

            override fun rename(source: File, target: File): Boolean {
                if (source.name.endsWith(".tmp")) return false
                return DefaultFileReplaceOps.rename(source, target)
            }

            override fun exists(file: File): Boolean = DefaultFileReplaceOps.exists(file)
            override fun delete(file: File): Boolean = DefaultFileReplaceOps.delete(file)
        }

        val failingService = AndroidFileCacheStorageService(tempDir, failingOps)
        val err = runCatching {
            failingService.writeBytes("acct-safe", "devices.json", """{"version":2}""".toByteArray(Charsets.UTF_8))
        }.exceptionOrNull()
        assertTrue("Expected IOException when replacement fails, got $err", err is IOException)

        // Existing target content MUST remain 100% intact and no .tmp/.bak files may linger.
        assertArrayEquals(originalBytes, seedService.readBytes("acct-safe", "devices.json"))
        val leftovers = File(tempDir, "acct-safe").listFiles().orEmpty()
            .filter { it.name.endsWith(".tmp") || it.name.endsWith(".bak") }
        assertTrue("Expected zero leftover .tmp/.bak files, found $leftovers", leftovers.isEmpty())
    }

    @Test
    fun backupFallbackReplacesTargetAndDeletesBackupWhenDirectRenameFails() {
        val seedService = AndroidFileCacheStorageService(tempDir)
        seedService.writeBytes("acct-fb", "devices.json", "old-data".toByteArray(Charsets.UTF_8))

        val fallbackOps = object : FileReplaceOps {
            override fun moveAtomicReplace(source: File, target: File) {
                throw IOException("simulated atomic move unsupported")
            }

            override fun moveReplace(source: File, target: File) {
                throw IOException("simulated replace move unsupported")
            }

            override fun rename(source: File, target: File): Boolean {
                // Simulate platform where renameTo fails when destination exists (Windows/FAT-like),
                // but succeeds once target has been staged to .bak!
                if (source.name.endsWith(".tmp") && target.exists()) return false
                return DefaultFileReplaceOps.rename(source, target)
            }

            override fun exists(file: File): Boolean = DefaultFileReplaceOps.exists(file)
            override fun delete(file: File): Boolean = DefaultFileReplaceOps.delete(file)
        }

        val fallbackService = AndroidFileCacheStorageService(tempDir, fallbackOps)
        fallbackService.writeBytes("acct-fb", "devices.json", "new-data".toByteArray(Charsets.UTF_8))
        assertArrayEquals("new-data".toByteArray(Charsets.UTF_8), seedService.readBytes("acct-fb", "devices.json"))
        val leftovers = File(tempDir, "acct-fb").listFiles().orEmpty()
            .filter { it.name.endsWith(".tmp") || it.name.endsWith(".bak") }
        assertTrue("Expected backup to be cleaned up, found $leftovers", leftovers.isEmpty())
    }
}
