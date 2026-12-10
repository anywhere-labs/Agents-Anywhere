package dev.agentsanywhere.v3.bridge

import android.content.Context
import android.net.Uri
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream
import java.io.InputStream

/**
 * Serves the pure Next.js `AA_MOBILE_EMBED=1` static export (`web-v3/out-mobile/`) from APK
 * assets (`app/src/main/assets/web-embed/`) at `https://appassets.androidplatform.net/` via
 * [WebViewAssetLoader], aligned with `docs/v3/mobile-bridge-v3.md` §8.
 *
 * Mapping root `/` directly to `assets/web-embed/` lets `/_next/static/...` resolve with zero
 * path rewriting. When serving HTML entry documents, injects a synchronous inline `<script>` right
 * after `<head>` to apply `dark`, `colorScheme`, `data-mobile-embed="true"`, `window.aaNative`, and
 * `--aa-inset-*` CSS variables before the browser paints its first frame (zero white flash).
 */
class MobileEmbedAssets(
    private val context: Context,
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

    fun intercept(uri: Uri): WebResourceResponse? {
        if (uri.scheme != "https" || uri.host != DOMAIN) return null
        return loader.shouldInterceptRequest(uri)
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

    private fun serveHtmlAsset(assetPath: String): WebResourceResponse? = runCatching {
        val rawHtml = context.assets.open(assetPath).use { it.readBytes().toString(Charsets.UTF_8) }
        val injected = injectHeadScript(rawHtml, initialBootScriptProvider())
        WebResourceResponse(
            "text/html",
            "utf-8",
            ByteArrayInputStream(injected.toByteArray(Charsets.UTF_8)),
        ).apply {
            responseHeaders = mapOf(
                "Cache-Control" to "no-store",
                "Content-Security-Policy" to STRICT_CSP,
            )
        }
    }.getOrNull()

    private fun serveAsset(assetPath: String): WebResourceResponse? = runCatching {
        val stream: InputStream = context.assets.open(assetPath)
        val mime = guessMime(assetPath)
        val encoding = if (mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") || mime.contains("svg")) "utf-8" else null
        WebResourceResponse(mime, encoding, stream).apply {
            responseHeaders = mapOf(
                "Cache-Control" to if (assetPath.contains("_next/static/")) "public, max-age=31536000, immutable" else "no-store",
            )
        }
    }.getOrNull()

    private fun injectHeadScript(html: String, scriptBody: String): String {
        val tag = "<script>$scriptBody</script>"
        val headIdx = html.indexOf("<head>", ignoreCase = true)
        if (headIdx >= 0) {
            val insertAt = headIdx + "<head>".length
            return html.substring(0, insertAt) + tag + html.substring(insertAt)
        }
        return tag + html
    }

    private fun guessMime(path: String): String = when {
        path.endsWith(".html") -> "text/html"
        path.endsWith(".js") || path.endsWith(".mjs") -> "text/javascript"
        path.endsWith(".css") -> "text/css"
        path.endsWith(".json") -> "application/json"
        path.endsWith(".txt") -> "text/plain"
        path.endsWith(".svg") -> "image/svg+xml"
        path.endsWith(".png") -> "image/png"
        path.endsWith(".jpg") || path.endsWith(".jpeg") -> "image/jpeg"
        path.endsWith(".webp") -> "image/webp"
        path.endsWith(".woff2") -> "font/woff2"
        path.endsWith(".woff") -> "font/woff"
        path.endsWith(".wasm") -> "application/wasm"
        else -> "application/octet-stream"
    }

    companion object {
        const val DOMAIN = "appassets.androidplatform.net"
        const val ORIGIN = "https://$DOMAIN"
        const val EMBED_DIR = "web-embed"
        const val PLACEHOLDER_PATH = "mobile-embed-placeholder.html"
        private const val STRICT_CSP =
            "default-src 'self' $ORIGIN; " +
                "img-src 'self' $ORIGIN data: blob:; " +
                "font-src 'self' $ORIGIN data:; " +
                "style-src 'self' $ORIGIN 'unsafe-inline'; " +
                "script-src 'self' $ORIGIN 'unsafe-inline'; " +
                "connect-src 'none';"
    }
}
