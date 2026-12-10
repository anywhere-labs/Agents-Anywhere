package dev.agentsanywhere.v3.core.auth

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

@Serializable
data class OidcPublicConfig(
    val issuer: String,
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
    @SerialName("terms_url") val termsUrl: String? = null,
    @SerialName("privacy_url") val privacyUrl: String? = null,
    @SerialName("server_time") val serverTime: String = "",
)

@Serializable
data class UserView(
    val id: String,
    val email: String? = null,
    @SerialName("display_name") val displayName: String,
    val avatar: String? = null,
    val role: String = "user",
    @SerialName("created_at") val createdAt: String = "",
    val plan: String? = null,
    val entitlements: Map<String, JsonElement> = emptyMap(),
    @SerialName("active_context") val activeContext: Map<String, JsonElement>? = null,
)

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
    @SerialName("refresh_token") val refreshToken: String,
    @SerialName("expires_in") val expiresIn: Long,
    @SerialName("client_id") val clientId: String,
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
    @SerialName("router_id") val routerId: String,
    @SerialName("router_url") val routerUrl: String,
    val token: String,
    @SerialName("token_id") val tokenId: String,
    @SerialName("expires_at") val expiresAt: String,
)

@Serializable
data class ClientRouterTokenResponse(
    val principal: String,
    val tokens: List<RouterTokenEntry>,
)

@Serializable
data class PushConfigResponse(
    @SerialName("ios_route") val iosRoute: String = "disabled",
    @SerialName("android_route") val androidRoute: String = "disabled",
    @SerialName("web_push_enabled") val webPushEnabled: Boolean = false,
    @SerialName("vapid_public_key") val vapidPublicKey: String? = null,
)

@Serializable
data class PutMobilePushTokenRequest(
    @SerialName("client_id") val clientId: String,
    val platform: String = "android",
    @SerialName("push_token") val pushToken: String,
    val label: String? = null,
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
}
