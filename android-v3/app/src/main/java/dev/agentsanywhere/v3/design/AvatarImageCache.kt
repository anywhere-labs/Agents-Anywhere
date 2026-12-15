package dev.agentsanywhere.v3.design

import android.content.Context
import android.graphics.BitmapFactory
import android.util.Log
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Lightweight two-level (L1 memory `LruCache` + L2 `cacheDir/aa_avatars` disk cache) avatar loader
 * matching iOS `AccountAvatarView.swift` and Web `UserAvatar`:
 * - Zero `Referer` header (`referrerPolicy="no-referrer"`) so upstream OIDC / QQ / GitHub CDNs never 403.
 * - Single-flight deduplication across concurrent Compose surfaces (Sidebar, Settings, Account, Collaborators).
 * - Two-pass `BitmapFactory` downsampling to prevent huge upstream images from wasting memory.
 * - Disk cache makes avatars appear immediately across cold restarts and while offline.
 */
object AvatarImageCache {
    private const val TAG = "AAAvatarCache"
    private const val MAX_MEMORY_ENTRIES = 64
    private const val MAX_DISK_FILES = 128
    private const val MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024 // 10 MiB hard cap
    private const val TARGET_MAX_DIMENSION_PX = 256
    private const val FAILED_RETRY_COOLDOWN_MS = 30_000L

    private val memoryCache = LruCache<String, ImageBitmap>(MAX_MEMORY_ENTRIES)
    private val inFlight = ConcurrentHashMap<String, CompletableDeferred<ImageBitmap?>>()
    private val failedAtMs = ConcurrentHashMap<String, Long>()

    private val httpClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .followRedirects(true)
            .followSslRedirects(true)
            .build()
    }

    /** Synchronous memory lookup for zero-flicker first composition frame. */
    fun peekMemory(url: String?): ImageBitmap? {
        if (url.isNullOrBlank()) return null
        return synchronized(memoryCache) { memoryCache.get(url) }
    }

    /** Clears cooldown + cached entry for [url] (or all entries if null) when the user explicitly refreshes profile. */
    fun clearFailureCooldown(url: String? = null) {
        if (url == null) {
            failedAtMs.clear()
        } else {
            failedAtMs.remove(url)
        }
    }

    suspend fun load(context: Context, url: String): ImageBitmap? {
        peekMemory(url)?.let { return it }

        val recentFail = failedAtMs[url]
        if (recentFail != null && System.currentTimeMillis() - recentFail < FAILED_RETRY_COOLDOWN_MS) {
            return null
        }

        val created = CompletableDeferred<ImageBitmap?>()
        val existing = inFlight.putIfAbsent(url, created)
        if (existing != null) {
            return existing.await()
        }

        val appContext = context.applicationContext
        val result = try {
            withContext(Dispatchers.IO) {
                loadFromDisk(appContext, url)?.let { bmp ->
                    putMemory(url, bmp)
                    return@withContext bmp
                }
                val bytes = downloadAvatarBytes(url) ?: return@withContext null
                val decoded = decodeDownsampled(bytes, TARGET_MAX_DIMENSION_PX) ?: return@withContext null
                saveToDisk(appContext, url, bytes)
                putMemory(url, decoded)
                failedAtMs.remove(url)
                decoded
            }
        } catch (err: Throwable) {
            Log.d(TAG, "Avatar fetch failed for $url: ${err.message}")
            null
        } finally {
            inFlight.remove(url, created)
        }
        if (result == null) {
            failedAtMs[url] = System.currentTimeMillis()
        }
        created.complete(result)
        return result
    }

    private fun putMemory(url: String, bitmap: ImageBitmap) {
        synchronized(memoryCache) {
            memoryCache.put(url, bitmap)
        }
    }

    private fun downloadAvatarBytes(url: String): ByteArray? {
        val req = Request.Builder()
            .url(url)
            .removeHeader("Referer")
            .header("Accept", "image/*,*/*;q=0.8")
            .get()
            .build()
        httpClient.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) {
                Log.d(TAG, "Avatar HTTP ${resp.code} for $url")
                return null
            }
            val body = resp.body
            val contentLength = body.contentLength()
            if (contentLength > MAX_DOWNLOAD_BYTES) return null
            val stream = body.byteStream()
            val out = ByteArrayOutputStream(contentLength.takeIf { it > 0 }?.toInt() ?: 16 * 1024)
            val buf = ByteArray(16 * 1024)
            var total = 0
            while (true) {
                val read = stream.read(buf)
                if (read <= 0) break
                total += read
                if (total > MAX_DOWNLOAD_BYTES) return null
                out.write(buf, 0, read)
            }
            return out.toByteArray().takeIf { it.isNotEmpty() }
        }
    }

    private fun decodeDownsampled(bytes: ByteArray, maxDim: Int): ImageBitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val w = bounds.outWidth
        val h = bounds.outHeight
        if (w <= 0 || h <= 0) return null
        var sample = 1
        while ((w / sample) > maxDim * 2 || (h / sample) > maxDim * 2) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
        return bmp.asImageBitmap()
    }

    private fun diskFile(context: Context, url: String): File {
        val dir = File(context.cacheDir, "aa_avatars")
        if (!dir.exists()) dir.mkdirs()
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(url.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        return File(dir, "$digest.img")
    }

    private fun loadFromDisk(context: Context, url: String): ImageBitmap? {
        val file = diskFile(context, url)
        if (!file.isFile || file.length() <= 0L) return null
        val bytes = runCatching { file.readBytes() }.getOrNull() ?: return null
        val decoded = decodeDownsampled(bytes, TARGET_MAX_DIMENSION_PX)
        if (decoded != null) {
            runCatching { file.setLastModified(System.currentTimeMillis()) }
        } else {
            runCatching { file.delete() }
        }
        return decoded
    }

    private fun saveToDisk(context: Context, url: String, bytes: ByteArray) {
        runCatching {
            val target = diskFile(context, url)
            val tmp = File(target.parentFile, "${target.name}.tmp")
            tmp.writeBytes(bytes)
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
            val dir = target.parentFile ?: return
            val files = dir.listFiles()?.filter { it.isFile && it.name.endsWith(".img") }.orEmpty()
            if (files.size > MAX_DISK_FILES) {
                files.sortedBy { it.lastModified() }
                    .take(files.size - MAX_DISK_FILES)
                    .forEach { it.delete() }
            }
        }
    }
}
