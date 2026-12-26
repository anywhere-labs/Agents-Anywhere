package dev.agentsanywhere.v3.data

import android.content.Context
import dev.agentsanywhere.v3.core.services.CacheStorageKeyValidator
import dev.agentsanywhere.v3.core.services.CacheStorageService
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.locks.ReentrantReadWriteLock
import kotlin.concurrent.read
import kotlin.concurrent.write

/**
 * Android production Layer 2 [CacheStorageService] backed by app-private files under
 * `files/cache-v3/<namespace>/<key>` (preserving existing offline cache directory compatibility).
 *
 * Invariants:
 * - Enforces [CacheStorageKeyValidator] on every `namespace` and `key` before touching the FS.
 * - Writes atomically via a unique sibling `.tmp` file + `Files.move(..., REPLACE_EXISTING)`.
 * - Tolerates missing or corrupt files on read (returns `null`, never crashes callers).
 * - Strictly isolates namespaces so [clear] deletes only the target namespace directory.
 */
class AndroidFileCacheStorageService(
    rootDir: File,
) : CacheStorageService {
    constructor(context: Context) : this(File(context.filesDir, CACHE_ROOT_DIR_NAME))

    private val rootDir: File = rootDir.absoluteFile
    private val clearLock = ReentrantReadWriteLock()
    private val entryLocks = ConcurrentHashMap<String, Any>()

    private fun entryLock(nsSegment: String, keySegment: String): Any =
        entryLocks.computeIfAbsent("$nsSegment\u0000$keySegment") { Any() }

    private fun namespaceDir(nsSegment: String): File = File(rootDir, nsSegment)

    private fun targetFile(nsDir: File, keySegment: String): File {
        val candidate = File(nsDir, keySegment)
        val canonicalDir = runCatching { nsDir.canonicalFile }.getOrElse { nsDir.absoluteFile }
        val canonicalCandidate = runCatching { candidate.canonicalFile }.getOrElse { candidate.absoluteFile }
        if (canonicalCandidate.parentFile != canonicalDir) {
            throw IllegalArgumentException("Resolved cache path escapes namespace directory")
        }
        return candidate
    }

    override fun readBytes(namespace: String, key: String): ByteArray? {
        val nsSegment = CacheStorageKeyValidator.encodeFileSegment(namespace, kind = "namespace")
        val keySegment = CacheStorageKeyValidator.encodeFileSegment(key, kind = "key")
        return clearLock.read {
            synchronized(entryLock(nsSegment, keySegment)) {
                val file = targetFile(namespaceDir(nsSegment), keySegment)
                if (!file.isFile) return@synchronized null
                runCatching { file.readBytes() }.getOrNull()
            }
        }
    }

    override fun writeBytes(namespace: String, key: String, data: ByteArray) {
        val nsSegment = CacheStorageKeyValidator.encodeFileSegment(namespace, kind = "namespace")
        val keySegment = CacheStorageKeyValidator.encodeFileSegment(key, kind = "key")
        clearLock.read {
            synchronized(entryLock(nsSegment, keySegment)) {
                val nsDir = namespaceDir(nsSegment)
                if (!nsDir.exists() && !nsDir.mkdirs() && !nsDir.isDirectory) {
                    throw IOException("Failed to create cache directory: ${nsDir.path}")
                }
                val target = targetFile(nsDir, keySegment)
                val tmp = File(nsDir, ".${keySegment}.${UUID.randomUUID()}.tmp")
                try {
                    tmp.writeBytes(data)
                    moveAtomically(tmp, target)
                } catch (err: Throwable) {
                    runCatching { tmp.delete() }
                    throw err
                }
            }
        }
    }

    override fun remove(namespace: String, key: String) {
        val nsSegment = CacheStorageKeyValidator.encodeFileSegment(namespace, kind = "namespace")
        val keySegment = CacheStorageKeyValidator.encodeFileSegment(key, kind = "key")
        clearLock.read {
            synchronized(entryLock(nsSegment, keySegment)) {
                val file = targetFile(namespaceDir(nsSegment), keySegment)
                if (file.exists()) {
                    runCatching { file.delete() }
                }
            }
        }
    }

    override fun clear(namespace: String) {
        val nsSegment = CacheStorageKeyValidator.encodeFileSegment(namespace, kind = "namespace")
        clearLock.write {
            val nsDir = namespaceDir(nsSegment)
            if (nsDir.exists()) {
                nsDir.listFiles()?.forEach { child ->
                    runCatching { child.deleteRecursively() }
                }
                runCatching { nsDir.delete() }
            }
            val lockPrefix = "$nsSegment\u0000"
            entryLocks.keys.removeIf { it.startsWith(lockPrefix) }
        }
    }

    override fun listKeys(namespace: String): List<String> {
        val nsSegment = CacheStorageKeyValidator.encodeFileSegment(namespace, kind = "namespace")
        return clearLock.read {
            val nsDir = namespaceDir(nsSegment)
            val files = nsDir.listFiles() ?: return@read emptyList()
            files.asSequence()
                .filter { it.isFile && !it.name.endsWith(".tmp") }
                .mapNotNull { CacheStorageKeyValidator.decodeFileSegment(it.name) }
                .sorted()
                .toList()
        }
    }

    private fun moveAtomically(tmp: File, target: File) {
        val movedAtomic = runCatching {
            Files.move(
                tmp.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
            true
        }.getOrDefault(false)
        if (movedAtomic) return

        val movedReplace = runCatching {
            Files.move(
                tmp.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
            )
            true
        }.getOrDefault(false)
        if (movedReplace) return

        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) {
            throw IOException("Failed to move temp cache file into ${target.path}")
        }
    }

    companion object {
        const val CACHE_ROOT_DIR_NAME: String = "cache-v3"
    }
}
