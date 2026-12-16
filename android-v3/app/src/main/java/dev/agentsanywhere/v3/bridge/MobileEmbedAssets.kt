package dev.agentsanywhere.v3.bridge

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import kotlinx.coroutines.runBlocking
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.util.UUID

/**
 * Bounded in-memory binary store for zero-Base64 WebView transfers (`/__aa/blob/<token>`).
 * Keeps peak memory bounded (<= 32 MiB) and expires entries after 5 minutes.
 */
class BinaryBlobStore(
    private val maxBytes: Int = 32 * 1024 * 1024,
    private val ttlMs: Long = 5 * 60 * 1000L,
) {
    data class Entry(
        val bytes: ByteArray,
        val mimeType: String,
        val createdAtMs: Long,
    )

    private val lock = Any()
    private val entries = LinkedHashMap<String, Entry>()
    private var totalBytes = 0

    fun register(bytes: ByteArray, mimeType: String): String {
        val token = UUID.randomUUID().toString().replace("-", "")
        val now = System.currentTimeMillis()
        synchronized(lock) {
            pruneExpiredLocked(now)
            while (totalBytes + bytes.size > maxBytes && entries.isNotEmpty()) {
                val eldest = entries.entries.iterator().next()
                totalBytes -= eldest.value.bytes.size
                entries.remove(eldest.key)
            }
            entries[token] = Entry(bytes = bytes, mimeType = mimeType, createdAtMs = now)
            totalBytes += bytes.size
        }
        return "${MobileEmbedAssets.ORIGIN}/__aa/blob/$token"
    }

    fun get(token: String): Entry? = synchronized(lock) {
        val now = System.currentTimeMillis()
        pruneExpiredLocked(now)
        entries[token]
    }

    fun clear() = synchronized(lock) {
        entries.clear()
        totalBytes = 0
    }

    private fun pruneExpiredLocked(now: Long) {
        val it = entries.entries.iterator()
        while (it.hasNext()) {
            val e = it.next()
            if (now - e.value.createdAtMs > ttlMs) {
                totalBytes -= e.value.bytes.size
                it.remove()
            }
        }
    }
}

/**
 * Serves the pure Next.js `AA_MOBILE_EMBED=1` static export (`web-v3/out-mobile/`) from APK
 * assets (`app/src/main/assets/web-embed/`) at `https://appassets.androidplatform.net/` via
 * [WebViewAssetLoader], plus:
 * - `/fonts/<name>` serving the single shared `MiSansVF.ttf` copy (`assets/fonts/`)
 * - `/__aa/blob/<token>` serving zero-Base64 binary HTTP proxy responses from [BinaryBlobStore]
 * - `/__aa/device-file/<deviceId>?path=...&mime=...` streaming device images directly from
 *   `DeviceTunnelPool` on Chromium's IO thread (zero Base64 round-trip)
 * - Strict CSP + immediate `403` block for any non-local origin.
 */
class MobileEmbedAssets(
    private val context: Context,
    private val blobStore: BinaryBlobStore,
    private val deviceFileReader: () -> (suspend (deviceId: String, path: String) -> ByteArray?)?,
    private val initialBootScriptProvider: () -> String,
) {
    val hasNextEmbedBundle: Boolean =
        assetExists("$EMBED_DIR/index.html") ||
            assetExists("$EMBED_DIR/embed/index.html") ||
            assetExists("$EMBED_DIR/embed.html")

    val entryUrl: String
        get() = when {
            assetExists("$EMBED_DIR/index.html") -> "$ORIGIN/index.html"
            assetExists("$EMBED_DIR/embed/index.html") -> "$ORIGIN/embed/index.html"
            assetExists("$EMBED_DIR/embed.html") -> "$ORIGIN/embed.html"
            else -> "$ORIGIN/$PLACEHOLDER_PATH"
        }

    private val loader: WebViewAssetLoader = WebViewAssetLoader.Builder()
        .setDomain(DOMAIN)
        .addPathHandler("/") { rawPath ->
            val clean = rawPath.trimStart('/')
            when {
                clean.startsWith("fonts/") -> serveFontAsset(clean)
                clean == PLACEHOLDER_PATH -> serveHtmlAsset(PLACEHOLDER_PATH)
                hasNextEmbedBundle && isHtmlEntry(clean) -> {
                    val target = resolveHtmlAsset(clean)
                    if (target != null) serveHtmlAsset(target) else null
                }
                hasNextEmbedBundle -> serveAsset("$EMBED_DIR/$clean")
                else -> null
            }
        }
        .build()

    fun intercept(uri: Uri): WebResourceResponse {
        // Strictly block any external network access inside the embedded WebView.
        if (uri.scheme != "https" || uri.host != DOMAIN) {
            return forbiddenResponse()
        }
        val path = uri.path.orEmpty()
        if (path.startsWith("/__aa/blob/")) {
            val token = path.removePrefix("/__aa/blob/").substringBefore('/')
            val entry = blobStore.get(token) ?: return notFoundResponse()
            return WebResourceResponse(
                entry.mimeType,
                null,
                200,
                "OK",
                mapOf(
                    "Cache-Control" to "no-store",
                    "Access-Control-Allow-Origin" to ORIGIN,
                ),
                ByteArrayInputStream(entry.bytes),
            )
        }
        if (path.startsWith("/__aa/device-file/")) {
            val deviceId = Uri.decode(path.removePrefix("/__aa/device-file/").substringBefore('/'))
            val filePath = uri.getQueryParameter("path").orEmpty()
            val mime = uri.getQueryParameter("mime")?.takeIf { it.isNotBlank() } ?: guessMime(filePath)
            val reloadParam = uri.getQueryParameter("reload")?.lowercase()
            val bypassCache =
                reloadParam == "1" ||
                    reloadParam == "true" ||
                    !uri.getQueryParameter("v").isNullOrBlank()
            val reader = deviceFileReader() ?: return notFoundResponse()
            if (deviceId.isBlank() || filePath.isBlank()) return notFoundResponse()
            val bytes = runCatching { runBlocking { reader(deviceId, filePath) } }.getOrNull()
                ?: return notFoundResponse()
            return WebResourceResponse(
                mime,
                null,
                200,
                "OK",
                mapOf(
                    "Cache-Control" to if (bypassCache) "no-store" else "private, max-age=60",
                    "Access-Control-Allow-Origin" to ORIGIN,
                ),
                ByteArrayInputStream(bytes),
            )
        }
        return loader.shouldInterceptRequest(uri) ?: notFoundResponse()
    }

    private fun isHtmlEntry(clean: String): Boolean =
        clean.isEmpty() ||
            clean == "index.html" ||
            clean == "embed" ||
            clean == "embed/" ||
            clean == "embed.html" ||
            clean == "embed/index.html"

    private fun resolveHtmlAsset(clean: String): String? {
        val candidates = when (clean) {
            "", "index.html" -> listOf("$EMBED_DIR/index.html", "$EMBED_DIR/embed/index.html", "$EMBED_DIR/embed.html")
            "embed", "embed/", "embed/index.html" -> listOf("$EMBED_DIR/embed/index.html", "$EMBED_DIR/embed.html", "$EMBED_DIR/index.html")
            "embed.html" -> listOf("$EMBED_DIR/embed.html", "$EMBED_DIR/index.html")
            else -> listOf("$EMBED_DIR/$clean")
        }
        return candidates.firstOrNull { assetExists(it) }
    }

    private fun assetExists(path: String): Boolean =
        runCatching { context.assets.open(path).close(); true }.getOrDefault(false)

    private fun serveFontAsset(cleanPath: String): WebResourceResponse? {
        // Guard against traversal; serve only files directly under assets/fonts/.
        val name = cleanPath.removePrefix("fonts/")
        if (name.isBlank() || name.contains('/') || name.contains("..")) return null
        return runCatching {
            val stream: InputStream = context.assets.open("fonts/$name")
            WebResourceResponse(
                "font/ttf",
                null,
                200,
                "OK",
                mapOf(
                    "Cache-Control" to "public, max-age=31536000, immutable",
                    "Access-Control-Allow-Origin" to ORIGIN,
                ),
                stream,
            )
        }.getOrNull()
    }

    private fun serveHtmlAsset(assetPath: String): WebResourceResponse? = runCatching {
        val rawHtml = context.assets.open(assetPath).use { it.readBytes().toString(Charsets.UTF_8) }
        val injected = injectHeadBootstrap(rawHtml, initialBootScriptProvider())
        WebResourceResponse(
            "text/html",
            "utf-8",
            200,
            "OK",
            mapOf(
                "Cache-Control" to "no-store",
                "Content-Security-Policy" to STRICT_CSP,
            ),
            ByteArrayInputStream(injected.toByteArray(Charsets.UTF_8)),
        )
    }.getOrNull()

    private fun serveAsset(assetPath: String): WebResourceResponse? = runCatching {
        val stream: InputStream = context.assets.open(assetPath)
        val mime = guessMime(assetPath)
        val encoding = if (mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") || mime.contains("svg")) "utf-8" else null
        WebResourceResponse(
            mime,
            encoding,
            200,
            "OK",
            mapOf(
                "Cache-Control" to if (assetPath.contains("_next/static/")) "public, max-age=31536000, immutable" else "no-store",
            ),
            stream,
        )
    }.getOrNull()

    private fun injectHeadBootstrap(html: String, scriptBody: String): String {
        // Strip root preconnect hint so Chromium never attempts a real TCP/SSL socket to the virtual asset domain.
        val cleaned = html.replace(PRECONNECT_ROOT_REGEX, "")
        val injection = "<style>$UI_FONT_CSS</style><script>$scriptBody</script>"
        val headIdx = cleaned.indexOf("<head>", ignoreCase = true)
        if (headIdx >= 0) {
            val insertAt = headIdx + "<head>".length
            return cleaned.substring(0, insertAt) + injection + cleaned.substring(insertAt)
        }
        return injection + cleaned
    }

    private fun notFoundResponse(): WebResourceResponse =
        WebResourceResponse("text/plain", "utf-8", 404, "Not Found", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)))

    private fun forbiddenResponse(): WebResourceResponse =
        WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", mapOf("Cache-Control" to "no-store"), ByteArrayInputStream(ByteArray(0)))

    private fun guessMime(path: String): String = when {
        path.endsWith(".html") -> "text/html"
        path.endsWith(".js") || path.endsWith(".mjs") -> "text/javascript"
        path.endsWith(".css") -> "text/css"
        path.endsWith(".json") -> "application/json"
        path.endsWith(".txt") -> "text/plain"
        path.endsWith(".svg") -> "image/svg+xml"
        path.endsWith(".png") -> "image/png"
        path.endsWith(".jpg") || path.endsWith(".jpeg") -> "image/jpeg"
        path.endsWith(".gif") -> "image/gif"
        path.endsWith(".webp") -> "image/webp"
        path.endsWith(".woff2") -> "font/woff2"
        path.endsWith(".woff") -> "font/woff"
        path.endsWith(".ttf") -> "font/ttf"
        path.endsWith(".wasm") -> "application/wasm"
        else -> "application/octet-stream"
    }

    companion object {
        const val DOMAIN = "appassets.androidplatform.net"
        const val ORIGIN = "https://$DOMAIN"
        const val EMBED_DIR = "web-embed"
        const val PLACEHOLDER_PATH = "mobile-embed-placeholder.html"

        // Allows same-origin local chunks, fonts, WASM, blob/data URLs & device-file fetches
        // while blocking 100% of external network hosts.
        private const val STRICT_CSP =
            "default-src 'self' $ORIGIN; " +
                "img-src 'self' $ORIGIN data: blob:; " +
                "font-src 'self' $ORIGIN data:; " +
                "style-src 'self' $ORIGIN 'unsafe-inline'; " +
                "script-src 'self' $ORIGIN 'unsafe-inline' 'wasm-unsafe-eval'; " +
                "worker-src 'self' $ORIGIN blob:; " +
                "connect-src 'self' $ORIGIN data: blob:;"

        private val PRECONNECT_ROOT_REGEX =
            Regex("""<link\s+rel=["']preconnect["']\s+href=["']/["'][^>]*>""", RegexOption.IGNORE_CASE)

        // Single-copy unmodified `MiSansVF.ttf` shared with native Compose, with PingFang-calibrated
        // `wght` stops (`150..700`: 345 normal / 410 medium / 500 semibold / 610 bold).
        private const val UI_FONT_CSS =
            "@font-face{font-family:'AA MiSans';src:url('/fonts/MiSansVF.ttf') format('truetype');font-weight:100 900;font-style:normal;font-display:swap;}" +
                "html[data-mobile-embed=\"true\"]{--font-sans:\"AA MiSans\",Roboto,sans-serif;--font-display:\"AA MiSans\",Roboto,sans-serif;font-variation-settings:\"wght\" 345;}" +
                "html[data-mobile-embed=\"true\"] .font-normal{font-variation-settings:\"wght\" 345;}" +
                "html[data-mobile-embed=\"true\"] .font-medium{font-variation-settings:\"wght\" 410;}" +
                "html[data-mobile-embed=\"true\"] .font-semibold,html[data-mobile-embed=\"true\"] h1,html[data-mobile-embed=\"true\"] h2,html[data-mobile-embed=\"true\"] h3,html[data-mobile-embed=\"true\"] h4,html[data-mobile-embed=\"true\"] strong,html[data-mobile-embed=\"true\"] b,html[data-mobile-embed=\"true\"] th{font-variation-settings:\"wght\" 500;}" +
                "html[data-mobile-embed=\"true\"] .font-bold{font-variation-settings:\"wght\" 610;}" +
                "html[data-mobile-embed=\"true\"] code,html[data-mobile-embed=\"true\"] pre,html[data-mobile-embed=\"true\"] kbd,html[data-mobile-embed=\"true\"] .font-mono{font-variation-settings:normal;}"
    }
}
