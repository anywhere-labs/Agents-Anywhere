/*
 * Typed HTTP client for `server-v3` REST endpoints (local/OIDC/QR auth, Drive quota, MCP grants,
 * push & LiveUpdate registration, device sharing) plus the authenticated `aa.native/3` WebView
 * relative-path proxy.
 *
 * Invariants:
 * - Origin isolation: WebView proxy requests strictly validate relative paths (rejecting absolute
 *   URLs, protocol-relative `//`, and `..` traversal) and strip caller-supplied auth/cookie headers
 *   before injecting the native Bearer token.
 * - Uses `AAJson` (`ignoreUnknownKeys = true`) so newer server fields never break older clients.
 *
 * Gotchas:
 * - Keep new response properties nullable with default `null` to preserve rolling-upgrade safety
 *   against older `server-v3` instances.
 */
package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.int
import dev.agentsanywhere.v3.core.str
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * Validates relative paths supplied by WebView `http.request` so Access Tokens can NEVER be
 * steered toward an arbitrary host or path-traversed outside the active Control Server.
 */
object RelativePathValidator {
    private val ALLOWED_METHODS = setOf("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD")

    fun validateMethod(method: String): String {
        val upper = method.trim().uppercase()
        require(upper in ALLOWED_METHODS) { "HTTP method not allowed over mobile bridge: $method" }
        return upper
    }

    fun validateRelativePath(path: String): String {
        require(path.startsWith("/")) { "http.request path must be a relative path starting with '/'" }
        require(!path.startsWith("//")) { "Protocol-relative URLs are forbidden in http.request" }
        require(!path.contains("://")) { "Absolute URLs are forbidden in http.request" }
        require(!path.contains('\\')) { "Backslashes are forbidden in http.request path" }
        require(path.none { it == '\r' || it == '\n' || it.code < 0x20 || it.code == 0x7f }) {
            "Control characters are forbidden in http.request path"
        }
        val pathOnly = path.substringBefore('?').substringBefore('#')
        val segments = pathOnly.split('/')
        require(segments.none { it == ".." || it.equals("%2e%2e", ignoreCase = true) }) {
            "Parent-directory traversal is forbidden in http.request path"
        }
        return path
    }
}

/**
 * HTTP client for `server-v3` authentication (local, OIDC, QR mobile login, RFC 8628 device flow),
 * router token issuance, push config/token APIs, Cloud Drive quota, MCP grants, and authenticated
 * relative-path proxying for the embedded WebView (`aa.native/3` `http.request`).
 */
class ControlHttpClient(
    rawServerUrl: String,
    private val httpClient: OkHttpClient = defaultOkHttpClient(),
    private val json: Json = AAJson,
) {
    val baseUrl: String = normalizeServerUrl(rawServerUrl)

    suspend fun authConfig(): AuthConfigResponse =
        requestJson("GET", "/auth/config", null, null, serializer())

    suspend fun login(
        email: String,
        password: String,
        clientId: String? = null,
        clientPlatform: String = "android",
    ): AuthTokenResponse = requestJson(
        method = "POST",
        path = "/auth/login",
        bodyJson = AAJsonWithDefaults.encodeToString(
            LoginRequest.serializer(),
            LoginRequest(email = email, password = password, clientId = clientId, clientPlatform = clientPlatform),
        ),
        accessToken = null,
        responseSerializer = serializer(),
    )

    suspend fun register(
        email: String,
        password: String,
        displayName: String = "",
        setupToken: String? = null,
        clientId: String? = null,
        clientPlatform: String = "android",
    ): AuthTokenResponse = requestJson(
        method = "POST",
        path = "/auth/register",
        bodyJson = AAJsonWithDefaults.encodeToString(
            RegisterRequest.serializer(),
            RegisterRequest(
                email = email,
                password = password,
                displayName = displayName,
                setupToken = setupToken,
                clientId = clientId,
                clientPlatform = clientPlatform,
            ),
        ),
        accessToken = null,
        responseSerializer = serializer(),
    )

    // ── Mobile QR Code Login & RFC 8628 Device Flow ──

    suspend fun requestMobileLogin(
        userId: String,
        loginToken: String,
        deviceName: String,
        clientId: String,
        clientPlatform: String = "android",
    ): MobileLoginRequestResponse = requestJson(
        method = "POST",
        path = "/auth/mobile-login/request",
        bodyJson = AAJsonWithDefaults.encodeToString(
            MobileLoginRequestBody.serializer(),
            MobileLoginRequestBody(
                userId = userId,
                loginToken = loginToken,
                deviceName = deviceName,
                clientId = clientId,
                clientPlatform = clientPlatform,
            ),
        ),
        accessToken = null,
        responseSerializer = serializer(),
    )

    suspend fun mobileLoginStatus(
        loginToken: String,
        requestSecret: String,
    ): MobileLoginStatusResponse = requestJson(
        method = "POST",
        path = "/auth/mobile-login/status",
        bodyJson = AAJsonWithDefaults.encodeToString(
            MobileLoginStatusRequest.serializer(),
            MobileLoginStatusRequest(loginToken = loginToken, requestSecret = requestSecret),
        ),
        accessToken = null,
        responseSerializer = serializer(),
    )

    suspend fun exchangeMobileLogin(
        userId: String,
        loginToken: String,
        requestSecret: String,
    ): AuthTokenResponse = requestJson(
        method = "POST",
        path = "/auth/mobile-login/exchange",
        bodyJson = AAJsonWithDefaults.encodeToString(
            MobileLoginExchangeRequest.serializer(),
            MobileLoginExchangeRequest(userId = userId, loginToken = loginToken, requestSecret = requestSecret),
        ),
        accessToken = null,
        responseSerializer = serializer(),
    )

    suspend fun startDeviceFlow(
        clientName: String,
        accessLevel: String = "full",
        platform: String = "android",
    ): DeviceAuthStartResponse = requestJson(
        method = "POST",
        path = "/auth/device/start",
        bodyJson = AAJsonWithDefaults.encodeToString(
            DeviceAuthStartRequest.serializer(),
            DeviceAuthStartRequest(accessLevel = accessLevel, clientName = clientName, platform = platform),
        ),
        accessToken = null,
        responseSerializer = serializer(),
    )

    suspend fun pollDeviceFlow(deviceCode: String): DeviceFlowPollOutcome {
        val body = buildJsonObject { put("device_code", deviceCode) }.toString().toByteArray(Charsets.UTF_8)
        val raw = executeRaw(
            method = "POST",
            path = "/auth/device/poll",
            headers = mapOf("Content-Type" to JSON_MEDIA_TYPE_STR),
            body = body,
            accessToken = null,
            throwOnHttpError = false,
        )
        return when (raw.status) {
            200 -> DeviceFlowPollOutcome.Approved(
                json.decodeFromString(AuthTokenResponse.serializer(), raw.body.toString(Charsets.UTF_8)),
            )
            202, 400 -> {
                val interval = runCatching {
                    json.parseToJsonElement(raw.body.toString(Charsets.UTF_8)).asObj?.get("interval").int
                }.getOrNull() ?: 2
                DeviceFlowPollOutcome.Pending(intervalSeconds = interval.coerceAtLeast(1))
            }
            403 -> DeviceFlowPollOutcome.Denied
            410 -> DeviceFlowPollOutcome.Expired
            else -> throw parseError(raw.status, raw.body)
        }
    }

    suspend fun refresh(refreshToken: String): AuthTokenResponse = requestJson(
        method = "POST",
        path = "/auth/refresh",
        bodyJson = AAJsonWithDefaults.encodeToString(RefreshRequest.serializer(), RefreshRequest(refreshToken)),
        accessToken = null,
        responseSerializer = serializer(),
    )

    suspend fun logout(refreshToken: String) {
        executeRaw(
            method = "POST",
            path = "/auth/logout",
            headers = mapOf("Content-Type" to JSON_MEDIA_TYPE_STR),
            body = AAJsonWithDefaults.encodeToString(LogoutRequest.serializer(), LogoutRequest(refreshToken))
                .toByteArray(Charsets.UTF_8),
            accessToken = null,
        )
    }

    suspend fun me(accessToken: String, force: Boolean = false): UserView = requestJson(
        method = "GET",
        path = if (force) "/auth/me?force=true" else "/auth/me",
        bodyJson = null,
        accessToken = accessToken,
        responseSerializer = serializer(),
    )

    suspend fun oauthStart(redirectUri: String): OAuthStartResponse {
        val encoded = URLEncoder.encode(redirectUri, Charsets.UTF_8.name())
        return requestJson("GET", "/auth/oauth/start?redirect_uri=$encoded", null, null, serializer())
    }

    suspend fun oauthCallback(
        code: String,
        redirectUri: String,
        state: String,
        clientId: String? = null,
        clientPlatform: String = "android",
    ): AuthTokenResponse = requestJson(
        method = "POST",
        path = "/auth/oauth/callback",
        bodyJson = AAJsonWithDefaults.encodeToString(
            OAuthCallbackRequest.serializer(),
            OAuthCallbackRequest(
                code = code,
                redirectUri = redirectUri,
                state = state,
                clientId = clientId,
                clientPlatform = clientPlatform,
            ),
        ),
        accessToken = null,
        responseSerializer = serializer(),
    )

    suspend fun issueRouterTokens(
        accessToken: String,
        clientId: String,
        platform: String = "android",
    ): ClientRouterTokenResponse = requestJson(
        method = "POST",
        path = "/auth/router-token",
        bodyJson = AAJsonWithDefaults.encodeToString(
            ClientRouterTokenRequest.serializer(),
            ClientRouterTokenRequest(clientId = clientId, platform = platform),
        ),
        accessToken = accessToken,
        responseSerializer = serializer(),
    )

    // ── Cloud Drive Quota & MCP Grants ──

    suspend fun driveQuota(accessToken: String): DriveQuotaResponse =
        requestJson("GET", "/drive/quota", null, accessToken, serializer())

    suspend fun listMcpGrants(accessToken: String): List<McpGrantItem> =
        requestJson<McpGrantListResponse>("GET", "/mcp/grants", null, accessToken, serializer()).grants

    suspend fun revokeMcpGrant(accessToken: String, grantId: String) {
        val encoded = URLEncoder.encode(grantId, Charsets.UTF_8.name())
        executeRaw("DELETE", "/mcp/grants/$encoded", emptyMap(), null, accessToken, throwOnHttpError = true)
    }

    // ── Device Sharing (`/devices/{id}/shares*`, `/shares/invites/*`) ──

    suspend fun listDeviceShares(accessToken: String, deviceId: String): DeviceSharesListResponse {
        val id = URLEncoder.encode(deviceId, Charsets.UTF_8.name())
        return requestJson("GET", "/devices/$id/shares", null, accessToken, serializer())
    }

    suspend fun createDeviceShareInvite(
        accessToken: String,
        deviceId: String,
        req: CreateShareInviteRequest,
    ): CreateShareInviteResponse {
        val id = URLEncoder.encode(deviceId, Charsets.UTF_8.name())
        return requestJson(
            method = "POST",
            path = "/devices/$id/shares/invites",
            bodyJson = AAJson.encodeToString(CreateShareInviteRequest.serializer(), req),
            accessToken = accessToken,
            responseSerializer = serializer(),
        )
    }

    suspend fun revokeDeviceShareInvite(
        accessToken: String,
        deviceId: String,
        inviteId: String,
    ): OkResponse {
        val did = URLEncoder.encode(deviceId, Charsets.UTF_8.name())
        val iid = URLEncoder.encode(inviteId, Charsets.UTF_8.name())
        return requestJson("DELETE", "/devices/$did/shares/invites/$iid", null, accessToken, serializer())
    }

    suspend fun revokeDeviceShare(
        accessToken: String,
        deviceId: String,
        shareId: String,
    ): RevokeShareResponse {
        val did = URLEncoder.encode(deviceId, Charsets.UTF_8.name())
        val sid = URLEncoder.encode(shareId, Charsets.UTF_8.name())
        return requestJson("DELETE", "/devices/$did/shares/$sid", null, accessToken, serializer())
    }

    suspend fun leaveSharedDevice(
        accessToken: String,
        deviceId: String,
    ): RevokeShareResponse {
        val did = URLEncoder.encode(deviceId, Charsets.UTF_8.name())
        return requestJson("DELETE", "/devices/$did/shares/me", null, accessToken, serializer())
    }

    suspend fun previewShareInvite(
        accessToken: String,
        inviteToken: String,
    ): ShareInvitePreviewResponse {
        val tok = URLEncoder.encode(inviteToken, Charsets.UTF_8.name())
        return requestJson("GET", "/shares/invites/$tok", null, accessToken, serializer())
    }

    suspend fun acceptShareInvite(
        accessToken: String,
        inviteToken: String,
    ): AcceptShareInviteResponse {
        val tok = URLEncoder.encode(inviteToken, Charsets.UTF_8.name())
        return requestJson("POST", "/shares/invites/$tok/accept", null, accessToken, serializer())
    }

    // ── Push ──

    suspend fun pushConfig(): PushConfigResponse =
        requestJson("GET", "/push/config", null, null, serializer())

    /**
     * Fallback for servers that have not deployed `GET /push/config` yet: inspects public
     * `push` capability summary from `GET /readyz` so Android accurately shows disabled JPush.
     */
    suspend fun readyzPushConfig(): PushConfigResponse {
        @Serializable
        data class ReadyzPush(
            val ios_route: String? = null,
            val apns: String? = null,
            val jpush: String? = null,
            val web_push: String? = null,
        )
        @Serializable
        data class ReadyzResponse(val push: ReadyzPush? = null)

        val resp = requestJson<ReadyzResponse>("GET", "/readyz", null, null, serializer())
        val androidRoute = if (resp.push?.jpush == "configured") "jpush" else "disabled"
        return PushConfigResponse(
            iosRoute = resp.push?.ios_route ?: "disabled",
            androidRoute = androidRoute,
            webPushEnabled = resp.push?.web_push == "configured",
            vapidPublicKey = null,
            apnsLiveActivityEnabled = resp.push?.apns == "configured",
        )
    }

    suspend fun putMobilePushToken(
        accessToken: String,
        clientId: String,
        pushToken: String,
        platform: String = "android",
        label: String? = null,
        notificationsEnabled: Boolean? = null,
        notifyOnApproval: Boolean? = null,
        notifyOnQuestion: Boolean? = null,
        notifyOnComplete: Boolean? = null,
        notifyOnError: Boolean? = null,
        notifySound: Boolean? = null,
        questionSoundEnabled: Boolean? = null,
        notifySharedActivity: Boolean? = null,
    ): PutMobilePushTokenResponse {
        val fullReq = PutMobilePushTokenRequest(
            clientId = clientId,
            platform = platform,
            pushToken = pushToken,
            label = label,
            notificationsEnabled = notificationsEnabled,
            notifyOnApproval = notifyOnApproval,
            notifyOnQuestion = notifyOnQuestion,
            notifyOnComplete = notifyOnComplete,
            notifyOnError = notifyOnError,
            notifySound = notifySound,
            questionSoundEnabled = questionSoundEnabled,
            notifySharedActivity = notifySharedActivity,
        )
        val hasExtended = notificationsEnabled != null ||
            notifyOnApproval != null ||
            notifyOnQuestion != null ||
            notifyOnComplete != null ||
            notifyOnError != null ||
            notifySound != null ||
            questionSoundEnabled != null ||
            notifySharedActivity != null
        return try {
            requestJson(
                method = "PUT",
                path = "/push/token",
                bodyJson = AAJsonWithDefaults.encodeToString(PutMobilePushTokenRequest.serializer(), fullReq),
                accessToken = accessToken,
                responseSerializer = serializer(),
            )
        } catch (err: ControlHttpException) {
            if (!err.isUnprocessableEntity || !hasExtended) throw err
            // Backward compatibility: older control servers with `extra="forbid"` reject new optional fields with 422.
            val legacyReq = PutMobilePushTokenRequest(
                clientId = clientId,
                platform = platform,
                pushToken = pushToken,
                label = label,
            )
            requestJson(
                method = "PUT",
                path = "/push/token",
                bodyJson = AAJsonWithDefaults.encodeToString(PutMobilePushTokenRequest.serializer(), legacyReq),
                accessToken = accessToken,
                responseSerializer = serializer(),
            )
        }
    }

    suspend fun deleteMobilePushToken(
        accessToken: String,
        clientId: String,
    ): DeleteMobilePushTokenResponse {
        val encoded = URLEncoder.encode(clientId, Charsets.UTF_8.name())
        return requestJson("DELETE", "/push/token?client_id=$encoded", null, accessToken, serializer())
    }

    /**
     * Fetches account-wide notification preferences (`GET /push/preferences`).
     * Returns `null` silently on 404/405 when connected to an older control plane.
     */
    suspend fun getPushPreferences(accessToken: String): PushPreferencesResponse? = try {
        requestJson("GET", "/push/preferences", null, accessToken, serializer())
    } catch (err: ControlHttpException) {
        if (err.isNotFound || err.isMethodNotAllowed) null else throw err
    }

    /**
     * Updates account-wide notification preferences (`PUT /push/preferences`).
     * Degrades cleanly on legacy servers:
     * - 404/405 -> returns `null` silently.
     * - 422 when extended category fields are rejected -> retries once with legacy `notify_shared_activity` only
     *   (or returns `null` if only extended fields were being updated).
     */
    suspend fun putPushPreferences(
        accessToken: String,
        request: PutPushPreferencesRequest,
    ): PushPreferencesResponse? = try {
        requestJson(
            method = "PUT",
            path = "/push/preferences",
            bodyJson = AAJsonWithDefaults.encodeToString(PutPushPreferencesRequest.serializer(), request),
            accessToken = accessToken,
            responseSerializer = serializer(),
        )
    } catch (err: ControlHttpException) {
        when {
            err.isNotFound || err.isMethodNotAllowed -> null
            err.isUnprocessableEntity && request.hasExtendedFields() -> {
                val legacyShared = request.notifySharedActivity ?: return null
                try {
                    requestJson(
                        method = "PUT",
                        path = "/push/preferences",
                        bodyJson = AAJsonWithDefaults.encodeToString(
                            PutPushPreferencesRequest.serializer(),
                            PutPushPreferencesRequest(notifySharedActivity = legacyShared),
                        ),
                        accessToken = accessToken,
                        responseSerializer = serializer(),
                    )
                } catch (retryErr: ControlHttpException) {
                    if (retryErr.isNotFound || retryErr.isMethodNotAllowed || retryErr.isUnprocessableEntity) null else throw retryErr
                }
            }
            else -> throw err
        }
    }

    /** Convenience overload updating only `notify_shared_activity`. */
    suspend fun putPushPreferences(
        accessToken: String,
        notifySharedActivity: Boolean,
    ): PushPreferencesResponse? =
        putPushPreferences(accessToken, PutPushPreferencesRequest(notifySharedActivity = notifySharedActivity))

    /**
     * Executes a relative-path HTTP request on behalf of the embedded WebView (`aa.native/3` `http.request`).
     * Enforces [RelativePathValidator], strips sensitive/hop-by-hop caller headers, and injects [accessToken].
     */
    suspend fun proxyRelativeRequest(
        method: String,
        relativePath: String,
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        accessToken: String?,
    ): ProxiedHttpResponse {
        val safeMethod = RelativePathValidator.validateMethod(method)
        val safePath = RelativePathValidator.validateRelativePath(relativePath)
        val sanitizedHeaders = headers.filterKeys { key ->
            val lower = key.lowercase()
            lower !in STRIPPED_CALLER_HEADERS
        }
        return executeRaw(
            method = safeMethod,
            path = safePath,
            headers = sanitizedHeaders,
            body = body,
            accessToken = accessToken,
            throwOnHttpError = false,
        )
    }

    private suspend fun <T> requestJson(
        method: String,
        path: String,
        bodyJson: String?,
        accessToken: String?,
        responseSerializer: KSerializer<T>,
    ): T {
        val raw = executeRaw(
            method = method,
            path = path,
            headers = if (bodyJson != null) mapOf("Content-Type" to JSON_MEDIA_TYPE_STR) else emptyMap(),
            body = bodyJson?.toByteArray(Charsets.UTF_8),
            accessToken = accessToken,
            throwOnHttpError = true,
        )
        val text = raw.body.toString(Charsets.UTF_8)
        return try {
            json.decodeFromString(responseSerializer, text)
        } catch (err: Exception) {
            throw ControlHttpException(
                statusCode = raw.status,
                errorCode = "invalid_json",
                message = "Failed to decode response for $method $path: ${err.message}",
                retryable = false,
                cause = err,
            )
        }
    }

    private suspend fun executeRaw(
        method: String,
        path: String,
        headers: Map<String, String>,
        body: ByteArray?,
        accessToken: String?,
        throwOnHttpError: Boolean = true,
    ): ProxiedHttpResponse = withContext(Dispatchers.IO) {
        val url = "$baseUrl$path"
        val parsed = url.toHttpUrlOrNull()
            ?: throw ControlHttpException(0, "invalid_url", "Invalid control server URL: $url", retryable = false)

        val requestBuilder = Request.Builder().url(parsed).header("Accept", "application/json")
        headers.forEach { (k, v) -> requestBuilder.header(k, v) }
        if (!accessToken.isNullOrBlank()) {
            requestBuilder.header("Authorization", "Bearer $accessToken")
        }

        val mediaType = headers.entries.firstOrNull { it.key.equals("Content-Type", ignoreCase = true) }
            ?.value?.toMediaType() ?: JSON_MEDIA_TYPE
        val requestBody: RequestBody? = when (method) {
            "GET", "HEAD" -> null
            "DELETE" -> body?.toRequestBody(mediaType)
            else -> (body ?: ByteArray(0)).toRequestBody(mediaType)
        }
        requestBuilder.method(method, requestBody)

        val response = try {
            httpClient.newCall(requestBuilder.build()).awaitResponse()
        } catch (err: IOException) {
            throw ControlHttpException(
                statusCode = 0,
                errorCode = "network_error",
                message = err.message ?: "Network error contacting control server",
                retryable = true,
                cause = err,
            )
        }

        response.use { resp ->
            val respBytes = resp.body.bytes()
            val respHeaders = buildMap {
                for (i in 0 until resp.headers.size) {
                    put(resp.headers.name(i).lowercase(), resp.headers.value(i))
                }
            }
            if (throwOnHttpError && !resp.isSuccessful) {
                throw parseError(resp.code, respBytes)
            }
            ProxiedHttpResponse(status = resp.code, headers = respHeaders, body = respBytes)
        }
    }

    private fun parseError(status: Int, body: ByteArray): ControlHttpException {
        val text = body.toString(Charsets.UTF_8)
        var code = "http_$status"
        var detail = "HTTP $status"
        runCatching {
            val obj = json.parseToJsonElement(text).asObj
            if (obj != null) {
                code = obj["code"].str ?: obj["error"].str ?: code
                detail = obj["detail"].str ?: obj["message"].str ?: detail
            }
        }
        return ControlHttpException(statusCode = status, errorCode = code, message = detail)
    }

    private suspend fun Call.awaitResponse(): Response = suspendCancellableCoroutine { cont ->
        cont.invokeOnCancellation { cancel() }
        enqueue(
            object : Callback {
                override fun onFailure(call: Call, e: IOException) {
                    if (cont.isActive) cont.resumeWithException(e)
                }

                override fun onResponse(call: Call, response: Response) {
                    if (cont.isActive) {
                        cont.resume(response)
                    } else {
                        response.close()
                    }
                }
            },
        )
    }

    companion object {
        private const val JSON_MEDIA_TYPE_STR = "application/json; charset=utf-8"
        private val JSON_MEDIA_TYPE = JSON_MEDIA_TYPE_STR.toMediaType()
        private val STRIPPED_CALLER_HEADERS = setOf(
            "authorization",
            "host",
            "cookie",
            "connection",
            "content-length",
            "transfer-encoding",
        )

        fun normalizeServerUrl(raw: String): String {
            val trimmed = raw.trim().trimEnd('/')
            require(trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
                "Server URL must start with https:// or http:// (got '$raw')"
            }
            return trimmed
        }

        /**
         * Enforces TLS-only for all non-loopback control-plane / cloud HTTP traffic, compensating for
         * Android `network_security_config.xml` permitting cleartext LAN/VPN private CIDR traffic.
         */
        fun isCleartextControlHostAllowed(host: String): Boolean {
            val clean = host.trim().lowercase().removePrefix("[").removeSuffix("]")
            return clean == "127.0.0.1" || clean == "localhost" || clean == "::1" || clean == "10.0.2.2"
        }

        val cleartextControlGuardInterceptor = Interceptor { chain ->
            val req = chain.request()
            if (!req.url.isHttps && !isCleartextControlHostAllowed(req.url.host)) {
                throw IOException("Cleartext HTTP is not permitted for non-loopback control server '${req.url.host}'")
            }
            chain.proceed(req)
        }

        fun defaultOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .addInterceptor(cleartextControlGuardInterceptor)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()
    }
}
