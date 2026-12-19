package dev.agentsanywhere.v3.core

import java.net.URI

/**
 * Channel-specific runtime identity populated from Android `BuildConfig.AA_*` (backed by
 * `android-v3/channel.properties`). Defaults to Stable/Release values when unconfigured
 * (e.g. pure JVM `:core` unit tests) while allowing side-by-side Alpha installs with isolated
 * applicationId, URL scheme, NSD service type, default server URL, and APK update channel.
 */
data class AppChannelConfig(
    val channel: String = DEFAULT_CHANNEL,
    val appName: String = DEFAULT_APP_NAME,
    val urlScheme: String = DEFAULT_URL_SCHEME,
    val defaultServerUrl: String = DEFAULT_SERVER_URL,
    val lanServiceType: String = DEFAULT_LAN_SERVICE_TYPE,
) {
    val isAlpha: Boolean
        get() = channel.trim().equals(ALPHA_CHANNEL, ignoreCase = true)

    val normalizedScheme: String
        get() = urlScheme.trim().lowercase().ifEmpty {
            if (isAlpha) ALPHA_URL_SCHEME else DEFAULT_URL_SCHEME
        }

    val oidcRedirectUri: String
        get() = "$normalizedScheme://auth/callback"

    val defaultCloudWebOrigin: String
        get() = deriveWebOrigin(defaultServerUrl) ?: DEFAULT_CLOUD_WEB_ORIGIN

    /** Trailing-dot mDNS / NSD service type expected by Android `NsdManager` (e.g. `_agents-anywhere._tcp.`). */
    val normalizedLanServiceType: String
        get() {
            val raw = lanServiceType.trim().ifEmpty {
                if (isAlpha) ALPHA_LAN_SERVICE_TYPE else DEFAULT_LAN_SERVICE_TYPE
            }
            return if (raw.endsWith('.')) raw else "$raw."
        }

    /** Dotless service type token for substring matching in `NsdServiceInfo.serviceType`. */
    val lanServiceTypeToken: String
        get() = normalizedLanServiceType.trimEnd('.')

    val apkAssetPrefix: String
        get() = if (isAlpha) ALPHA_APK_ASSET_PREFIX else DEFAULT_APK_ASSET_PREFIX

    val acceptedUrlSchemes: Set<String>
        get() = setOf(normalizedScheme, DEFAULT_URL_SCHEME, ALPHA_URL_SCHEME)

    fun acceptsUrlScheme(scheme: String?): Boolean {
        val clean = scheme?.trim()?.lowercase()?.takeIf { it.isNotEmpty() } ?: return false
        return clean in acceptedUrlSchemes
    }

    companion object {
        const val DEFAULT_CHANNEL = "release"
        const val ALPHA_CHANNEL = "alpha"
        const val DEFAULT_APP_NAME = "Agents Anywhere"
        const val ALPHA_APP_NAME = "Agents Anywhere Alpha"
        const val DEFAULT_URL_SCHEME = "agents-anywhere"
        const val ALPHA_URL_SCHEME = "agents-anywhere-alpha"
        const val DEFAULT_SERVER_URL = "https://v3.agents-anywhere.com/api/control"
        const val DEFAULT_CLOUD_WEB_ORIGIN = "https://v3.agents-anywhere.com"
        const val DEFAULT_LAN_SERVICE_TYPE = "_agents-anywhere._tcp."
        const val ALPHA_LAN_SERVICE_TYPE = "_agents-anywhere-alpha._tcp."
        const val DEFAULT_APK_ASSET_PREFIX = "AgentsAnywhere"
        const val ALPHA_APK_ASSET_PREFIX = "AgentsAnywhereAlpha"

        val STABLE = AppChannelConfig()

        @Volatile
        var current: AppChannelConfig = STABLE
            private set

        fun configure(config: AppChannelConfig) {
            current = config
        }

        fun configure(
            channel: String? = null,
            appName: String? = null,
            urlScheme: String? = null,
            defaultServerUrl: String? = null,
            lanServiceType: String? = null,
        ) {
            val resolvedChannel = channel?.trim()?.takeIf { it.isNotEmpty() } ?: DEFAULT_CHANNEL
            val alpha = resolvedChannel.equals(ALPHA_CHANNEL, ignoreCase = true)
            current = AppChannelConfig(
                channel = resolvedChannel,
                appName = appName?.trim()?.takeIf { it.isNotEmpty() }
                    ?: if (alpha) ALPHA_APP_NAME else DEFAULT_APP_NAME,
                urlScheme = urlScheme?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
                    ?: if (alpha) ALPHA_URL_SCHEME else DEFAULT_URL_SCHEME,
                defaultServerUrl = defaultServerUrl?.trim()?.takeIf { it.isNotEmpty() }
                    ?: DEFAULT_SERVER_URL,
                lanServiceType = lanServiceType?.trim()?.takeIf { it.isNotEmpty() }
                    ?: if (alpha) ALPHA_LAN_SERVICE_TYPE else DEFAULT_LAN_SERVICE_TYPE,
            )
        }

        fun resetToStable() {
            current = STABLE
        }

        fun deriveWebOrigin(serverUrl: String?): String? {
            val trimmed = serverUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            if (trimmed.startsWith("//")) return null
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            val scheme = uri.scheme?.lowercase() ?: return null
            if (scheme != "https" && scheme != "http") return null
            val host = uri.host?.takeIf { it.isNotBlank() }?.lowercase() ?: return null
            val hostPort = if (uri.port != -1) "$host:${uri.port}" else host
            var path = uri.rawPath.orEmpty().trimEnd('/')
            if (path.endsWith("/api/control", ignoreCase = true)) {
                path = path.dropLast("/api/control".length).trimEnd('/')
            }
            return "$scheme://$hostPort$path"
        }
    }
}
