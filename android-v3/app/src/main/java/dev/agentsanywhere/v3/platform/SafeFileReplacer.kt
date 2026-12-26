package dev.agentsanywhere.v3.platform

import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

/**
 * Low-level filesystem move/rename primitives injectable for deterministic failure-injection
 * unit tests in [SafeFileReplacer].
 */
internal interface FileReplaceOps {
    fun moveAtomicReplace(source: File, target: File)
    fun moveReplace(source: File, target: File)
    fun rename(source: File, target: File): Boolean
    fun exists(file: File): Boolean
    fun delete(file: File): Boolean
}

internal object DefaultFileReplaceOps : FileReplaceOps {
    override fun moveAtomicReplace(source: File, target: File) {
        Files.move(
            source.toPath(),
            target.toPath(),
            StandardCopyOption.REPLACE_EXISTING,
            StandardCopyOption.ATOMIC_MOVE,
        )
    }

    override fun moveReplace(source: File, target: File) {
        Files.move(
            source.toPath(),
            target.toPath(),
            StandardCopyOption.REPLACE_EXISTING,
        )
    }

    override fun rename(source: File, target: File): Boolean = source.renameTo(target)
    override fun exists(file: File): Boolean = file.exists()
    override fun delete(file: File): Boolean = file.delete()
}

/**
 * Crash-safe, rollback-preserving file replacement shared by offline cache writes and verified
 * APK staging.
 *
 * Guarantees:
 * - Never pre-deletes [target] before moving [source] into place.
 * - Never falls back to non-atomic `copyTo(target, overwrite = true)` (no half-written files).
 * - Order:
 *   1. `Files.move(source, target, REPLACE_EXISTING, ATOMIC_MOVE)`
 *   2. `Files.move(source, target, REPLACE_EXISTING)`
 *   3. `source.renameTo(target)` (POSIX same-directory atomic replace)
 *   4. Backup-and-rollback fallback: if [target] exists, move `target -> unique .bak`, then
 *      move `source -> target`; if the second move fails, immediately restore `.bak -> target`
 *      and throw [IOException] so the existing [target] is never lost.
 */
internal object SafeFileReplacer {
    fun replace(
        source: File,
        target: File,
        ops: FileReplaceOps = DefaultFileReplaceOps,
    ) {
        if (runCatching { ops.moveAtomicReplace(source, target); true }.getOrDefault(false)) {
            return
        }
        if (runCatching { ops.moveReplace(source, target); true }.getOrDefault(false)) {
            return
        }
        if (ops.rename(source, target)) {
            return
        }

        if (!ops.exists(target)) {
            throw IOException("Failed to move ${source.path} into ${target.path}")
        }

        val parent = target.parentFile ?: source.parentFile
        val backup = File(parent, ".${target.name}.${UUID.randomUUID()}.bak")
        if (!ops.rename(target, backup)) {
            throw IOException("Failed to stage backup for ${target.path}; original file preserved")
        }

        if (ops.rename(source, target)) {
            runCatching { ops.delete(backup) }
            return
        }

        // Rollback: restore the original target immediately so existing content is never lost.
        val restored = runCatching { ops.moveReplace(backup, target); true }.getOrDefault(false) ||
            ops.rename(backup, target)
        if (!restored) {
            throw IOException(
                "Failed to replace ${target.path} and could not restore backup at ${backup.path}",
            )
        }
        throw IOException("Failed to move ${source.path} into ${target.path}; original file restored")
    }
}
