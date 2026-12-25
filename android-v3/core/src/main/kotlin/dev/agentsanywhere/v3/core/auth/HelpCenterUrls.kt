package dev.agentsanywhere.v3.core.auth

import java.net.URI

/**
 * Resolves the Help Center (`/help`) URL for the active Agents Anywhere backend.
 *
 * Resolution priority:
 * 1. Explicit [webOrigin] advertised by the control server (when valid HTTP(S)).
 * 2. Active [serverUrl] normalized to its Web origin by stripping any trailing `/api/control`
 *    mount path and trailing slashes (preserving scheme, host, port, and any reverse-proxy prefix).
 * 3. Official cloud fallback (`https://v3.agents-anywhere.com/help`) when signed out or invalid.
 */
object HelpCenterUrls {
    const val DEFAULT_CLOUD_WEB_ORIGIN = "https://v3.agents-anywhere.com"
    const val DEFAULT_CLOUD_HELP_URL = "$DEFAULT_CLOUD_WEB_ORIGIN/help"
    private const val CONTROL_API_SUFFIX = "/api/control"
    private const val HELP_PATH = "/help"

    val defaultCloudWebOrigin: String
        get() = dev.agentsanywhere.v3.core.AppChannelConfig.current.defaultCloudWebOrigin

    val defaultCloudHelpUrl: String
        get() = "$defaultCloudWebOrigin$HELP_PATH"

    fun resolveWebOrigin(
        serverUrl: String?,
        webOrigin: String? = null,
        fallbackCloudOrigin: String = defaultCloudWebOrigin,
    ): String {
        normalizeBaseUrl(webOrigin, stripControlSuffix = false)?.let { return it }
        normalizeBaseUrl(serverUrl, stripControlSuffix = true)?.let { return it }
        normalizeBaseUrl(fallbackCloudOrigin, stripControlSuffix = true)?.let { return it }
        return DEFAULT_CLOUD_WEB_ORIGIN
    }

    private val HELP_SLUG_SEGMENT_RE = Regex("^[a-z0-9][a-z0-9-]{0,63}$")

    fun validateHelpSlug(raw: String?): String? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        val parts = trimmed.split('/')
        if (parts.size !in 1..2) return null
        if (parts.any { !HELP_SLUG_SEGMENT_RE.matches(it) }) return null
        return parts.joinToString("/")
    }

    fun resolveHelpUrl(
        serverUrl: String?,
        webOrigin: String? = null,
        slug: String? = null,
        fallbackCloudOrigin: String = defaultCloudWebOrigin,
    ): String {
        val base = resolveWebOrigin(
            serverUrl = serverUrl,
            webOrigin = webOrigin,
            fallbackCloudOrigin = fallbackCloudOrigin,
        )
        val root = if (base.endsWith(HELP_PATH, ignoreCase = true)) base else "$base$HELP_PATH"
        val validSlug = validateHelpSlug(slug) ?: return root
        return "$root/$validSlug"
    }

    private fun normalizeBaseUrl(raw: String?, stripControlSuffix: Boolean): String? {
        val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        if (trimmed.startsWith("//")) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https" && scheme != "http") return null
        val host = uri.host?.takeIf { it.isNotBlank() }?.lowercase() ?: return null
        val hostPort = if (uri.port != -1) "$host:${uri.port}" else host

        var path = uri.rawPath.orEmpty().trimEnd('/')
        if (stripControlSuffix && path.endsWith(CONTROL_API_SUFFIX, ignoreCase = true)) {
            path = path.dropLast(CONTROL_API_SUFFIX.length).trimEnd('/')
        }
        return "$scheme://$hostPort$path"
    }
}
