package dev.agentsanywhere.v3.core.auth

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.asObj
import dev.agentsanywhere.v3.core.str
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.serializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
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
 * HTTP client for `server-v3` authentication, router token issuance, push config/token APIs,
 * and authenticated relative-path proxying for the embedded WebView (`aa.native/3` `http.request`).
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

    suspend fun pushConfig(): PushConfigResponse =
        requestJson("GET", "/push/config", null, null, serializer())

    suspend fun putMobilePushToken(
        accessToken: String,
        clientId: String,
        pushToken: String,
        platform: String = "android",
        label: String? = null,
    ): PutMobilePushTokenResponse = requestJson(
        method = "PUT",
        path = "/push/token",
        bodyJson = AAJsonWithDefaults.encodeToString(
            PutMobilePushTokenRequest.serializer(),
            PutMobilePushTokenRequest(clientId = clientId, platform = platform, pushToken = pushToken, label = label),
        ),
        accessToken = accessToken,
        responseSerializer = serializer(),
    )

    suspend fun deleteMobilePushToken(
        accessToken: String,
        clientId: String,
    ): DeleteMobilePushTokenResponse {
        val encoded = URLEncoder.encode(clientId, Charsets.UTF_8.name())
        return requestJson("DELETE", "/push/token?client_id=$encoded", null, accessToken, serializer())
    }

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

        fun defaultOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .build()
    }
}
