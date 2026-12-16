package dev.agentsanywhere.v3.platform

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.util.Log
import android.webkit.MimeTypeMap
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.FileProvider
import dev.agentsanywhere.v3.core.generated.FsReadResponse
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.UUID

/**
 * Launches Chrome Custom Tabs for OIDC authentication, port previews (`__Host-aa_preview` cookie isolation),
 * and external links so the embedded WebView never navigates away from its local origin.
 */
object CustomTabsLauncher {
    private const val TAG = "AAv3Tabs"

    fun open(context: Context, rawUrl: String, darkTheme: Boolean = false): Boolean {
        val uri = runCatching { Uri.parse(rawUrl) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase()
        if (scheme != "https" && scheme != "http") {
            Log.w(TAG, "Refused opening non-HTTP(S) URL in Custom Tabs: $scheme")
            return false
        }
        return try {
            val toolbarColor = if (darkTheme) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
            val intent = CustomTabsIntent.Builder()
                .setDefaultColorSchemeParams(
                    CustomTabColorSchemeParams.Builder().setToolbarColor(toolbarColor).build(),
                )
                .setShareState(CustomTabsIntent.SHARE_STATE_ON)
                .setShowTitle(true)
                .build()
            if (context !is android.app.Activity) {
                intent.intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            intent.launchUrl(context, uri)
            true
        } catch (err: Throwable) {
            Log.w(TAG, "CustomTabs failed (${err.message}); falling back to ACTION_VIEW")
            SystemBrowserLauncher.open(context, rawUrl)
        }
    }
}

/**
 * Opens an external HTTP(S) page (such as the Help Center) directly in the system browser via
 * `Intent.ACTION_VIEW`, safely handling [ActivityNotFoundException] on browser-less environments.
 */
object SystemBrowserLauncher {
    private const val TAG = "AAv3Browser"

    fun open(context: Context, rawUrl: String): Boolean {
        val uri = runCatching { Uri.parse(rawUrl) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase()
        if (scheme != "https" && scheme != "http") {
            Log.w(TAG, "Refused opening non-HTTP(S) URL in system browser: $scheme")
            return false
        }
        val intent = Intent(Intent.ACTION_VIEW, uri).apply {
            if (context !is android.app.Activity) {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
        return try {
            context.startActivity(intent)
            true
        } catch (err: ActivityNotFoundException) {
            Log.w(TAG, "No system browser available for $rawUrl: ${err.message}")
            false
        } catch (err: Throwable) {
            Log.w(TAG, "Failed opening system browser for $rawUrl: ${err.message}")
            false
        }
    }
}

/**
 * Opens downloaded binary documents (PDF, Office, archives) with Android's native system viewer/share sheet
 * via [FileProvider], keeping WebView strictly focused on code/markdown/diff/images.
 */
object FileIntentLauncher {
    private const val TAG = "AAv3FileIntent"
    private const val DOWNLOAD_DIR_PREFIX = "dl-"
    private const val STALE_DOWNLOAD_AGE_MS = 3_600_000L
    const val DIRECT_DOWNLOAD_MAX_BYTES = 10L * 1024L * 1024L
    const val DIRECT_DOWNLOAD_CHUNK_BYTES = 512L * 1024L

    fun writePreviewFile(context: Context, fileName: String, bytes: ByteArray): File {
        val dir = File(context.cacheDir, "preview").apply { mkdirs() }
        val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "document.bin" }
        return File(dir, safeName).apply { writeBytes(bytes) }
    }

    fun sanitizeDownloadFileName(suggested: String?, fallbackPath: String): String {
        val rawCandidate = suggested?.trim()?.takeIf { it.isNotEmpty() }
            ?: fallbackPath.substringAfterLast('/').substringAfterLast('\\')
        val cleaned = buildString(rawCandidate.length) {
            for (ch in rawCandidate) {
                val code = ch.code
                if (code < 0x20 || code == 0x7F || ch == '/' || ch == '\\' || ch == ':') {
                    append('_')
                } else {
                    append(ch)
                }
            }
        }.trim()
        return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "file" else cleaned
    }

    /**
     * Prepares a unique temp file under `cacheDir/preview/dl-<uuid>/` (covered by `file_paths.xml`)
     * for streaming device downloads and cleans up stale download folders older than 1 hour.
     */
    fun prepareDownloadFile(context: Context, fileName: String): File {
        val previewRoot = File(context.cacheDir, "preview").apply { mkdirs() }
        val cutoff = System.currentTimeMillis() - STALE_DOWNLOAD_AGE_MS
        previewRoot.listFiles()?.forEach { child ->
            if (child.isDirectory && child.name.startsWith(DOWNLOAD_DIR_PREFIX) && child.lastModified() < cutoff) {
                runCatching { child.deleteRecursively() }
            }
        }
        val dir = File(previewRoot, "$DOWNLOAD_DIR_PREFIX${UUID.randomUUID()}").apply { mkdirs() }
        val safeName = sanitizeDownloadFileName(fileName, fileName)
        return File(dir, safeName)
    }

    fun guessMimeType(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").lowercase()
        if (ext.isBlank()) return "*/*"
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
    }

    /**
     * Streams a device file in chunks into an isolated cache directory (enforcing [maxBytes])
     * and opens the Android system share sheet, cleaning up the temp folder on failure or oversize.
     */
    suspend fun downloadAndShare(
        context: Context,
        displayName: String,
        maxBytes: Long = DIRECT_DOWNLOAD_MAX_BYTES,
        chunkBytes: Long = DIRECT_DOWNLOAD_CHUNK_BYTES,
        readChunk: suspend (offsetBytes: Long, maxBytes: Long) -> FsReadResponse,
        onOversize: () -> Unit,
        onShareFailed: () -> Unit,
    ) {
        var targetFile: File? = null
        var keepFile = false
        try {
            var offset = 0L
            var totalWritten = 0L
            for (step in 0 until 64) {
                val remaining = maxBytes - totalWritten
                val requestBytes = minOf(chunkBytes, remaining + 1L)
                val res = readChunk(offset, requestBytes)
                if (offset == 0L && res.sizeBytes > maxBytes) {
                    onOversize()
                    return
                }
                val bytes = if (res.encoding == "base64") {
                    if (res.content.isEmpty()) ByteArray(0) else Base64.decode(res.content, Base64.DEFAULT)
                } else {
                    res.content.toByteArray(Charsets.UTF_8)
                }
                if (totalWritten + bytes.size > maxBytes) {
                    onOversize()
                    return
                }
                val file = targetFile ?: withContext(Dispatchers.IO) {
                    prepareDownloadFile(context, displayName)
                }.also { targetFile = it }
                val append = offset > 0L
                withContext(Dispatchers.IO) {
                    FileOutputStream(file, append).use { out ->
                        if (bytes.isNotEmpty()) out.write(bytes)
                    }
                }
                totalWritten += bytes.size
                offset += res.bytesRead
                if (res.eof || res.bytesRead == 0L || (res.sizeBytes > 0L && offset >= res.sizeBytes)) break
            }
            val file = targetFile ?: return
            val mime = guessMimeType(file.name)
            if (shareFile(context, file, mime)) {
                keepFile = true
            } else {
                onShareFailed()
            }
        } finally {
            if (!keepFile) {
                runCatching { targetFile?.parentFile?.deleteRecursively() }
            }
        }
    }

    fun openWithSystemViewer(context: Context, file: File, mimeType: String): Boolean {
        return runCatching {
            val uri = contentUriFor(context, file)
            val viewIntent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mimeType)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                if (context !is android.app.Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            val chooser = Intent.createChooser(viewIntent, file.name).apply {
                if (context !is android.app.Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(chooser)
            true
        }.getOrDefault(false)
    }

    fun shareFile(context: Context, file: File, mimeType: String): Boolean {
        return runCatching {
            val uri = contentUriFor(context, file)
            val shareIntent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(shareIntent, file.name).apply {
                if (context !is android.app.Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(chooser)
            true
        }.onFailure { Log.w(TAG, "Failed sharing ${file.name}: ${it.message}") }.getOrDefault(false)
    }

    /**
     * Throws [IllegalArgumentException] when [file] is outside the roots declared in
     * `res/xml/file_paths.xml`; callers keep this inside `runCatching` so it can never crash the app.
     */
    private fun contentUriFor(context: Context, file: File) =
        FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
}
