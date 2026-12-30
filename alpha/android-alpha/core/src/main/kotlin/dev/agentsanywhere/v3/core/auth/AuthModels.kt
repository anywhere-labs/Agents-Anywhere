package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.i18n.l10n

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable
data class OidcPublicConfig(
    val issuer: String? = null,
    @SerialName("client_id") val clientId: String? = null,
    val scopes: String = "openid profile email",
    @SerialName("authorization_endpoint") val authorizationEndpoint: String? = null,
    @SerialName("token_endpoint") val tokenEndpoint: String? = null,
    @SerialName("userinfo_endpoint") val userinfoEndpoint: String? = null,
    @SerialName("jwks_uri") val jwksUri: String? = null,
    @SerialName("end_session_endpoint") val endSessionEndpoint: String? = null,
)

@Serializable
data class AuthConfigResponse(
    @SerialName("auth_mode") val authMode: String = "local",
    @SerialName("needs_bootstrap") val needsBootstrap: Boolean = false,
    @SerialName("registration_open") val registrationOpen: Boolean = false,
    @SerialName("oauth_enabled") val oauthEnabled: Boolean = false,
    @SerialName("oauth_provider_label") val oauthProviderLabel: String? = null,
    val oidc: OidcPublicConfig? = null,
    @SerialName("web_origin") val webOrigin: String? = null,
    @SerialName("terms_url") val termsUrl: String? = null,
    @SerialName("privacy_url") val privacyUrl: String? = null,
    @SerialName("server_time") val serverTime: String = "",
)

@Serializable
data class UserView(
    val id: String,
    val email: String? = null,
    @SerialName("display_name") val displayName: String = "",
    val avatar: String? = null,
    @SerialName("avatar_url") val avatarUrl: String? = null,
    val role: String = "user",
    @SerialName("is_admin") val isAdmin: Boolean? = null,
    @SerialName("created_at") val createdAt: String = "",
    val plan: String? = null,
    val entitlements: Map<String, JsonElement> = emptyMap(),
    @SerialName("active_context") val activeContext: Map<String, JsonElement>? = null,
) {
    val label: String
        get() = displayName.trim().ifEmpty { email?.trim().orEmpty().ifEmpty { id } }

    /**
     * Resolves the user's avatar URL (preferring `avatar`, falling back to `avatar_url`),
     * supporting both absolute http(s) URLs from upstream OIDC and server-relative paths.
     */
    fun resolvedAvatarUrl(serverUrl: String? = null): String? =
        resolveUserAvatarUrl(
            raw = avatar?.trim()?.takeIf { it.isNotEmpty() } ?: avatarUrl,
            serverUrl = serverUrl,
        )
}

/**
 * Resolves a raw avatar reference (absolute `http(s)://` URL or server-relative path like `/avatars/...`)
 * against [serverUrl], rejecting non-HTTP schemes (`javascript:`, `file:`, `data:`, etc.).
 * Mirrors iOS `WorkspaceStore.currentUserAvatarURL` and Web `UserAvatar`.
 */
fun resolveUserAvatarUrl(raw: String?, serverUrl: String? = null): String? {
    val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val parsed = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return null
    val scheme = parsed.scheme?.lowercase()
    if (scheme != null) {
        return if ((scheme == "https" || scheme == "http") && !parsed.host.isNullOrBlank()) {
            parsed.toString()
        } else {
            null
        }
    }
    // Block scheme-relative URLs (`//evil.example/...`) unless explicitly absolute with http(s) scheme.
    if (trimmed.startsWith("//")) return null
    val baseRaw = serverUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val baseUri = runCatching { java.net.URI(baseRaw) }.getOrNull() ?: return null
    val baseScheme = baseUri.scheme?.lowercase()
    if (baseScheme != "https" && baseScheme != "http") return null
    val resolved = runCatching { baseUri.resolve(trimmed) }.getOrNull() ?: return null
    val resolvedScheme = resolved.scheme?.lowercase()
    return if ((resolvedScheme == "https" || resolvedScheme == "http") && !resolved.host.isNullOrBlank()) {
        resolved.toString()
    } else {
        null
    }
}

@Serializable
data class LoginRequest(
    val email: String,
    val password: String,
    @SerialName("client_id") val clientId: String? = null,
    @SerialName("client_platform") val clientPlatform: String = "android",
)

@Serializable
data class RegisterRequest(
    val email: String,
    val password: String,
    @SerialName("display_name") val displayName: String = "",
    @SerialName("setup_token") val setupToken: String? = null,
    @SerialName("client_id") val clientId: String? = null,
    @SerialName("client_platform") val clientPlatform: String = "android",
)

@Serializable
data class RefreshRequest(
    @SerialName("refresh_token") val refreshToken: String,
)

@Serializable
data class LogoutRequest(
    @SerialName("refresh_token") val refreshToken: String,
)

@Serializable
data class AuthTokenResponse(
    val user: UserView,
    @SerialName("access_token") val accessToken: String,
    @SerialName("refresh_token") val refreshToken: String = "",
    @SerialName("expires_in") val expiresIn: Long = 900L,
    @SerialName("client_id") val clientId: String = "",
    @SerialName("access_level") val accessLevel: String = "full",
)

@Serializable
data class OAuthStartResponse(
    @SerialName("authorize_url") val authorizeUrl: String,
    val state: String,
)

@Serializable
data class OAuthCallbackRequest(
    val code: String,
    @SerialName("redirect_uri") val redirectUri: String,
    val state: String,
    @SerialName("client_id") val clientId: String? = null,
    @SerialName("client_platform") val clientPlatform: String = "android",
)

@Serializable
data class ClientRouterTokenRequest(
    @SerialName("client_id") val clientId: String,
    val platform: String = "android",
)

@Serializable
data class RouterTokenEntry(
    @SerialName("router_id") val routerId: String = "",
    @SerialName("router_url") val routerUrl: String,
    val token: String,
    @SerialName("token_id") val tokenId: String = "",
    @SerialName("expires_at") val expiresAt: String,
)

@Serializable
data class ClientRouterTokenResponse(
    val principal: String = "",
    val tokens: List<RouterTokenEntry> = emptyList(),
)

@Serializable
data class PushConfigResponse(
    @SerialName("ios_route") val iosRoute: String = "disabled",
    @SerialName("android_route") val androidRoute: String = "disabled",
    @SerialName("web_push_enabled") val webPushEnabled: Boolean = false,
    @SerialName("vapid_public_key") val vapidPublicKey: String? = null,
    @SerialName("apns_live_activity_enabled") val apnsLiveActivityEnabled: Boolean = false,
    @SerialName("apns_live_activity_push_to_start_enabled") val apnsLiveActivityPushToStartEnabled: Boolean = false,
)

@Serializable
data class PutMobilePushTokenRequest(
    @SerialName("client_id") val clientId: String,
    val platform: String = "android",
    @SerialName("push_token") val pushToken: String,
    val label: String? = null,
    @SerialName("notifications_enabled") val notificationsEnabled: Boolean? = null,
    @SerialName("notify_on_approval") val notifyOnApproval: Boolean? = null,
    @SerialName("notify_on_question") val notifyOnQuestion: Boolean? = null,
    @SerialName("notify_on_complete") val notifyOnComplete: Boolean? = null,
    @SerialName("notify_on_error") val notifyOnError: Boolean? = null,
    @SerialName("notify_sound") val notifySound: Boolean? = null,
    @SerialName("question_sound_enabled") val questionSoundEnabled: Boolean? = null,
    @SerialName("notify_shared_activity") val notifySharedActivity: Boolean? = null,
)

@Serializable
data class PutMobilePushTokenResponse(
    val ok: Boolean = true,
    @SerialName("client_id") val clientId: String,
    val platform: String,
)

@Serializable
data class DeleteMobilePushTokenResponse(
    val ok: Boolean = true,
    val removed: Boolean,
)

@Serializable
data class PushPreferencesResponse(
    @SerialName("notify_shared_activity") val notifySharedActivity: Boolean = false,
    @SerialName("notify_on_approval") val notifyOnApproval: Boolean = true,
    @SerialName("notify_on_question") val notifyOnQuestion: Boolean = true,
    @SerialName("notify_on_complete") val notifyOnComplete: Boolean = true,
    @SerialName("notify_on_error") val notifyOnError: Boolean = true,
    @SerialName("notify_sound") val notifySound: Boolean = true,
)

@Serializable
data class PutPushPreferencesRequest(
    @SerialName("notify_shared_activity") val notifySharedActivity: Boolean? = null,
    @SerialName("notify_on_approval") val notifyOnApproval: Boolean? = null,
    @SerialName("notify_on_question") val notifyOnQuestion: Boolean? = null,
    @SerialName("notify_on_complete") val notifyOnComplete: Boolean? = null,
    @SerialName("notify_on_error") val notifyOnError: Boolean? = null,
    @SerialName("notify_sound") val notifySound: Boolean? = null,
) {
    fun hasExtendedFields(): Boolean =
        notifyOnApproval != null ||
            notifyOnQuestion != null ||
            notifyOnComplete != null ||
            notifyOnError != null ||
            notifySound != null
}

// ── Mobile QR Code Login & RFC 8628 Device Flow ──

@Serializable
data class MobileLoginPayload(
    val type: String = "agents-anywhere.mobile-login",
    val version: Int = 3,
    @SerialName("serverUrl") val serverUrl: String = "",
    @SerialName("webUrl") val webUrl: String? = null,
    @SerialName("userId") val userId: String = "",
    @SerialName("userLabel") val userLabel: String = "",
    @SerialName("loginToken") val loginToken: String = "",
    @SerialName("expiresAt") val expiresAt: String? = null,
) {
    val resolvedServerUrl: String
        get() = serverUrl.trim().ifEmpty { webUrl?.trim().orEmpty() }

    val resolvedUserLabel: String
        get() = userLabel.trim().ifEmpty { userId }

    val isSupportedMobileLoginCode: Boolean
        get() = type == "agents-anywhere.mobile-login" &&
            (version == 3 || version == 1) &&
            resolvedServerUrl.isNotEmpty() &&
            userId.isNotEmpty() &&
            loginToken.isNotEmpty()
}

sealed interface MobileQrScanOutcome {
    data class MobileLogin(val payload: MobileLoginPayload) : MobileQrScanOutcome
    data class ClaimUrl(val url: String) : MobileQrScanOutcome
    data class ShareInvite(val token: String, val rawUrl: String, val serverOrigin: String? = null) : MobileQrScanOutcome
    data class Invalid(val message: String) : MobileQrScanOutcome
}

data class ParsedShareInviteLink(
    val token: String,
    val serverOrigin: String? = null,
)

/**
 * Parses Device Sharing invite links (`https://<host>/share/accept#token=...`,
 * `https://<host>/share/accept?token=...`, or `agents-anywhere://share/accept?token=...`).
 */
object ShareInviteLinkParser {
    fun parse(raw: String): ParsedShareInviteLink? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return null
        val uri = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase().orEmpty()
        val host = uri.host?.lowercase().orEmpty()
        val path = uri.path.orEmpty()
        val isHttpShare = (scheme == "https" || scheme == "http") && path.contains("/share/accept")
        val isAppShare = dev.agentsanywhere.v3.core.AppChannelConfig.current.acceptsUrlScheme(scheme) && (
            (host == "share" && path.startsWith("/accept")) || path.contains("/share/accept")
            )
        if (!isHttpShare && !isAppShare) return null

        val token = extractQueryParam(uri.rawFragment, "token")
            ?: extractQueryParam(uri.rawQuery, "token")
            ?: return null
        val origin = if (isHttpShare && host.isNotEmpty()) {
            val portPart = if (uri.port > 0) ":${uri.port}" else ""
            "$scheme://${uri.host}$portPart"
        } else {
            null
        }
        return ParsedShareInviteLink(token = token, serverOrigin = origin)
    }

    private fun extractQueryParam(raw: String?, key: String): String? {
        val source = raw?.trim()?.removePrefix("#")?.removePrefix("?")?.takeIf { it.isNotEmpty() } ?: return null
        for (part in source.split('&')) {
            val idx = part.indexOf('=')
            if (idx <= 0) continue
            val k = part.substring(0, idx)
            if (k == key) {
                val decoded = runCatching { java.net.URLDecoder.decode(part.substring(idx + 1), Charsets.UTF_8.name()) }
                    .getOrNull()?.trim()
                if (!decoded.isNullOrEmpty()) return decoded
            }
        }
        return null
    }
}

object MobileQrParser {
    fun parse(raw: String): MobileQrScanOutcome {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            return MobileQrScanOutcome.Invalid(l10n("剪贴板中没有可识别的登录二维码内容。"))
        }
        if (trimmed.startsWith("aa-pair://", ignoreCase = true)) {
            return MobileQrScanOutcome.Invalid(l10n("旧版设备配对码已停用，请先登录账号，再在对应设备里通过 8 位安全码完成配对。"))
        }
        ShareInviteLinkParser.parse(trimmed)?.let { share ->
            return MobileQrScanOutcome.ShareInvite(
                token = share.token,
                rawUrl = trimmed,
                serverOrigin = share.serverOrigin,
            )
        }
        val uri = runCatching { java.net.URI(trimmed) }.getOrNull()
        val scheme = uri?.scheme?.lowercase()
        if ((scheme == "https" || scheme == "http") && (uri.path?.contains("/claim") == true)) {
            return MobileQrScanOutcome.ClaimUrl(trimmed)
        }
        val decoded = runCatching {
            dev.agentsanywhere.v3.core.AAJson.decodeFromString(MobileLoginPayload.serializer(), trimmed)
        }.getOrNull()
            ?: return MobileQrScanOutcome.Invalid(l10n("无法识别该二维码，请扫描网页端显示的 Agents Anywhere 登录二维码。"))
        if (!decoded.isSupportedMobileLoginCode) {
            return MobileQrScanOutcome.Invalid(l10n("这不是有效的 Agents Anywhere 手机扫码登录二维码。"))
        }
        return MobileQrScanOutcome.MobileLogin(decoded)
    }
}

@Serializable
data class MobileLoginRequestBody(
    @SerialName("user_id") val userId: String,
    @SerialName("login_token") val loginToken: String,
    @SerialName("device_name") val deviceName: String,
    @SerialName("client_id") val clientId: String,
    @SerialName("client_platform") val clientPlatform: String = "android",
)

@Serializable
data class MobileLoginRequestResponse(
    val status: String,
    @SerialName("request_secret") val requestSecret: String,
    @SerialName("expires_at") val expiresAt: String = "",
    @SerialName("server_time") val serverTime: String = "",
)

@Serializable
data class MobileLoginStatusRequest(
    @SerialName("login_token") val loginToken: String,
    @SerialName("request_secret") val requestSecret: String,
)

@Serializable
data class MobileLoginStatusResponse(
    val status: String,
    @SerialName("user_id") val userId: String = "",
    @SerialName("device_name") val deviceName: String? = null,
    @SerialName("client_platform") val clientPlatform: String? = null,
    @SerialName("expires_at") val expiresAt: String = "",
    @SerialName("requested_at") val requestedAt: String? = null,
    @SerialName("approved_at") val approvedAt: String? = null,
    @SerialName("server_time") val serverTime: String = "",
)

@Serializable
data class MobileLoginExchangeRequest(
    @SerialName("user_id") val userId: String,
    @SerialName("login_token") val loginToken: String,
    @SerialName("request_secret") val requestSecret: String,
)

@Serializable
data class DeviceAuthStartRequest(
    @SerialName("access_level") val accessLevel: String = "full",
    @SerialName("client_name") val clientName: String,
    val platform: String = "android",
)

@Serializable
data class DeviceAuthStartResponse(
    @SerialName("device_code") val deviceCode: String,
    @SerialName("user_code") val userCode: String,
    @SerialName("verification_uri") val verificationUri: String,
    @SerialName("verification_uri_complete") val verificationUriComplete: String,
    @SerialName("access_level") val accessLevel: String = "full",
    @SerialName("expires_at") val expiresAt: String = "",
    @SerialName("expires_in") val expiresIn: Int = 600,
    val interval: Int = 2,
)

sealed interface DeviceFlowPollOutcome {
    data class Pending(val intervalSeconds: Int) : DeviceFlowPollOutcome
    data class Approved(val tokens: AuthTokenResponse) : DeviceFlowPollOutcome
    data object Denied : DeviceFlowPollOutcome
    data object Expired : DeviceFlowPollOutcome
}

// ── Cloud Drive Quota & MCP Authorized Apps ──

@Serializable
data class DriveQuotaResponse(
    val enabled: Boolean = false,
    @SerialName("used_bytes") val usedBytes: Long = 0L,
    @SerialName("quota_bytes") val quotaBytes: Long = 0L,
    @SerialName("max_file_bytes") val maxFileBytes: Long = 0L,
    @SerialName("default_ttl_seconds") val defaultTtlSeconds: Int = 0,
    @SerialName("file_count") val fileCount: Int? = null,
)

@Serializable
data class McpGrantItem(
    val id: String,
    @SerialName("client_id") val clientId: String,
    @SerialName("client_name") val clientName: String,
    val scopes: List<String> = emptyList(),
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("last_used_at") val lastUsedAt: String? = null,
)

@Serializable
data class McpGrantListResponse(
    val grants: List<McpGrantItem> = emptyList(),
)

// ── Device Sharing REST Models (`server-v3/aa_control/api/shares.py`, PR #1063) ──

@Serializable
data class DeviceShareMemberView(
    @SerialName("share_id") val shareId: String,
    @SerialName("device_id") val deviceId: String,
    @SerialName("guest_user_id") val guestUserId: String,
    @SerialName("guest_email") val guestEmail: String? = null,
    @SerialName("guest_display_name") val guestDisplayName: String = "",
    @SerialName("guest_avatar") val guestAvatar: String? = null,
    val role: String = "collaborator",
    val status: String = "active",
    @SerialName("created_at") val createdAt: String = "",
    val connected: Boolean? = null,
    @SerialName("active_connections") val activeConnections: Int? = null,
)

@Serializable
data class DeviceShareInviteView(
    @SerialName("invite_id") val inviteId: String,
    @SerialName("device_id") val deviceId: String,
    @SerialName("invitee_email") val inviteeEmail: String? = null,
    val role: String = "collaborator",
    @SerialName("max_uses") val maxUses: Int = 1,
    @SerialName("use_count") val useCount: Int = 0,
    @SerialName("expires_at") val expiresAt: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class DeviceSharesListResponse(
    @SerialName("device_id") val deviceId: String = "",
    val shares: List<DeviceShareMemberView> = emptyList(),
    val invites: List<DeviceShareInviteView> = emptyList(),
)

@Serializable
data class CreateShareInviteRequest(
    @SerialName("invitee_email") val inviteeEmail: String? = null,
    @SerialName("expires_in_hours") val expiresInHours: Int? = null,
    @SerialName("max_uses") val maxUses: Int? = null,
)

@Serializable
data class CreateShareInviteResponse(
    val invite: DeviceShareInviteView,
    val token: String,
    @SerialName("share_url") val shareUrl: String,
)

@Serializable
data class ShareInvitePreviewResponse(
    @SerialName("invite_id") val inviteId: String,
    @SerialName("device_id") val deviceId: String,
    @SerialName("device_name") val deviceName: String,
    @SerialName("device_platform") val devicePlatform: String = "macos",
    @SerialName("device_mode_hint") val deviceModeHint: String = "normal",
    @SerialName("device_presence") val devicePresence: String = "offline",
    @SerialName("owner_display_name") val ownerDisplayName: String = "",
    @SerialName("invitee_email") val inviteeEmail: String? = null,
    val role: String = "collaborator",
    @SerialName("expires_at") val expiresAt: String = "",
    @SerialName("requires_host_pairing") val requiresHostPairing: Boolean = false,
    @SerialName("already_accepted") val alreadyAccepted: Boolean = false,
)

@Serializable
data class AcceptShareInviteResponse(
    val share: DeviceShareMemberView,
    val device: dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord,
    @SerialName("requires_host_pairing") val requiresHostPairing: Boolean = false,
)

@Serializable
data class RevokeShareResponse(
    val ok: Boolean = true,
    @SerialName("revoked_tunnels") val revokedTunnels: Int = 0,
    @SerialName("device_notified") val deviceNotified: Boolean = false,
)

@Serializable
data class OkResponse(
    val ok: Boolean = true,
)

/** Raw HTTP response returned to the `aa.native/3` `http.request` proxy. */
data class ProxiedHttpResponse(
    val status: Int,
    val headers: Map<String, String>,
    val body: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is ProxiedHttpResponse) return false
        return status == other.status && headers == other.headers && body.contentEquals(other.body)
    }

    override fun hashCode(): Int {
        var result = status
        result = 31 * result + headers.hashCode()
        result = 31 * result + body.contentHashCode()
        return result
    }
}

class ControlHttpException(
    val statusCode: Int,
    val errorCode: String,
    override val message: String,
    val retryable: Boolean = statusCode == 429 || statusCode >= 500,
    cause: Throwable? = null,
) : Exception(message, cause) {
    val isUnauthorized: Boolean get() = statusCode == 401
    val isNotFound: Boolean get() = statusCode == 404
    val isMethodNotAllowed: Boolean get() = statusCode == 405
    val isUnprocessableEntity: Boolean get() = statusCode == 422
}
