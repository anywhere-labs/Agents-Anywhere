package dev.agentsanywhere.v3.platform

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.Log
import androidx.browser.customtabs.CustomTabColorSchemeParams
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.FileProvider
import java.io.File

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

    fun writePreviewFile(context: Context, fileName: String, bytes: ByteArray): File {
        val dir = File(context.cacheDir, "preview").apply { mkdirs() }
        val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "document.bin" }
        return File(dir, safeName).apply { writeBytes(bytes) }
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
