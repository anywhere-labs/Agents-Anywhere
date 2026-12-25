package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.KSerializer
import okhttp3.Call
import okhttp3.Callback
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.Proxy
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class LanHttpException(
    val statusCode: Int,
    val errorCode: String,
    override val message: String,
    val serverTimeMs: Long? = null,
    cause: Throwable? = null,
) : Exception(message, cause)

data class LanHelloResult(
    val endpoint: LanEndpoint,
    val hello: LanHelloPayload,
    val latencyMs: Long,
)

data class LanOpenedTunnel(
    val response: LanTunnelOpenResponse,
    val endpoint: LanEndpoint,
    val wsUrl: String,
    val clockOffsetMs: Long,
)

/**
 * Direct LAN / VPN HTTP client (`Proxy.NO_PROXY` by default) implementing Spec §5:
 * - `GET /lan/hello`
 * - `POST /lan/pair/start`, `/lan/pair/status`, `/lan/pair/reveal`
 * - `POST /lan/tunnel/open` with X25519 + HMAC-SHA256 proof and automatic `timestamp_skew` calibration retry.
 */
class LanHttpClient(
    private val httpClient: OkHttpClient = defaultDirectOkHttpClient(),
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val nonceGenerator: () -> String = LanCrypto::generateTunnelNonce,
) {
    suspend fun hello(
        endpoint: LanEndpoint,
        timeoutMs: Long = LanConstants.DEFAULT_PROBE_TIMEOUT_MS,
    ): LanHelloResult {
        val startedAt = nowMs()
        val url = "${LanCrypto.formatHttpOrigin(endpoint.host, endpoint.port)}/lan/hello"
        val req = Request.Builder()
            .url(url)
            .get()
            .header("Accept", "application/json")
            .build()
        val (status, bodyText) = executeRaw(req, timeoutMs)
        if (status != 200) {
            throw LanHttpException(status, "http_$status", "LAN hello failed (HTTP $status)")
        }
        val payload = try {
            AAJson.decodeFromString(LanHelloPayload.serializer(), bodyText)
        } catch (err: Throwable) {
            throw LanHttpException(status, "invalid_hello_payload", "Invalid /lan/hello JSON payload", cause = err)
        }
        val latency = (nowMs() - startedAt).coerceAtLeast(0L)
        return LanHelloResult(endpoint = endpoint, hello = payload, latencyMs = latency)
    }

    suspend fun pairStart(
        endpoint: LanEndpoint,
        request: LanPairStartRequest,
        timeoutMs: Long = DEFAULT_PAIR_TIMEOUT_MS,
    ): LanPairStartResponse {
        val (status, body) = postJson(
            endpoint = endpoint,
            path = "/lan/pair/start",
            request = request,
            reqSerializer = LanPairStartRequest.serializer(),
            respSerializer = LanPairStartResponse.serializer(),
            timeoutMs = timeoutMs,
        )
        if (status == 403 && body.error == "invalid_pair_token") {
            throw PairingException(
                PairingErrorCode.INVALID_PAIRING_CODE,
                body.message?.takeIf { it.isNotBlank() } ?: "配对二维码已过期或已使用，请在电脑上重新生成。",
            )
        }
        if (status != 200) {
            throw classifyPairHttpError(status, body.error, body.message)
        }
        return body
    }

    suspend fun pairStatus(
        endpoint: LanEndpoint,
        pairingId: String,
        timeoutMs: Long = DEFAULT_PAIR_TIMEOUT_MS,
    ): LanPairStatusResponse {
        val (status, body) = postJson(
            endpoint = endpoint,
            path = "/lan/pair/status",
            request = LanPairStatusRequest(pairingId = pairingId),
            reqSerializer = LanPairStatusRequest.serializer(),
            respSerializer = LanPairStatusResponse.serializer(),
            timeoutMs = timeoutMs,
        )
        if (status != 200) {
            throw classifyPairHttpError(status, body.error, body.message)
        }
        return body
    }

    suspend fun pairReveal(
        endpoint: LanEndpoint,
        pairingId: String,
        nonceC: String,
        timeoutMs: Long = DEFAULT_PAIR_TIMEOUT_MS,
    ): LanPairStatusResponse {
        val (status, body) = postJson(
            endpoint = endpoint,
            path = "/lan/pair/reveal",
            request = LanPairRevealRequest(pairingId = pairingId, nonceC = nonceC),
            reqSerializer = LanPairRevealRequest.serializer(),
            respSerializer = LanPairStatusResponse.serializer(),
            timeoutMs = timeoutMs,
        )
        if (status != 200) {
            throw classifyPairHttpError(status, body.error, body.message)
        }
        return body
    }

    /**
     * Opens a sealed `Noise_IK` LAN tunnel via `POST /lan/tunnel/open` (Spec §5.3).
     * Automatically calibrates `clockOffsetMs` and retries once with a fresh nonce if the host
     * responds `401 { error: "timestamp_skew", server_time_ms }`.
     */
    suspend fun openTunnel(
        endpoint: LanEndpoint,
        deviceId: String,
        peerPublicKey: String,
        clientPrivateKey: String,
        clientPublicKey: String,
        initialClockOffsetMs: Long = 0L,
        timeoutMs: Long = DEFAULT_PAIR_TIMEOUT_MS,
    ): LanOpenedTunnel {
        suspend fun attempt(offsetMs: Long): Pair<Int, LanTunnelOpenResponse> {
            val timestampMs = nowMs() + offsetMs
            val nonce = nonceGenerator()
            val proof = LanCrypto.computeLanTunnelProof(
                privateKeyBase64Url = clientPrivateKey,
                peerPublicKeyBase64Url = peerPublicKey,
                deviceId = deviceId,
                clientPubKeyBase64Url = clientPublicKey,
                timestampMs = timestampMs,
                nonce = nonce,
            )
            return postJson(
                endpoint = endpoint,
                path = "/lan/tunnel/open",
                request = LanTunnelOpenRequest(
                    clientPub = clientPublicKey,
                    timestampMs = timestampMs,
                    nonce = nonce,
                    proof = proof,
                ),
                reqSerializer = LanTunnelOpenRequest.serializer(),
                respSerializer = LanTunnelOpenResponse.serializer(),
                timeoutMs = timeoutMs,
            )
        }

        var effectiveOffset = initialClockOffsetMs
        var (status, resp) = attempt(effectiveOffset)
        if (status == 401 && resp.error == "timestamp_skew" && resp.serverTimeMs != null) {
            effectiveOffset = resp.serverTimeMs - nowMs()
            val retry = attempt(effectiveOffset)
            status = retry.first
            resp = retry.second
        }

        if (status == 403 && resp.error == "client_not_paired") {
            throw PairingException(
                PairingErrorCode.TUNNEL_REVOKED,
                resp.message?.takeIf { it.isNotBlank() } ?: "这台电脑已取消本机内网配对，请重新配对。",
            )
        }
        if (status == 401 && resp.error == "invalid_proof") {
            throw PairingException(
                PairingErrorCode.E2E_HANDSHAKE_FAILED,
                resp.message?.takeIf { it.isNotBlank() } ?: "内网连接身份校验失败，请重新配对。",
            )
        }
        if (status != 200 || resp.credential.isBlank()) {
            throw LanHttpException(
                statusCode = status,
                errorCode = resp.error ?: "lan_tunnel_open_failed",
                message = resp.message?.takeIf { it.isNotBlank() } ?: "无法建立内网安全通道（HTTP $status）",
                serverTimeMs = resp.serverTimeMs,
            )
        }
        if (resp.deviceId.isNotBlank() && resp.deviceId != deviceId) {
            throw PairingException(
                PairingErrorCode.DEVICE_PUB_MISMATCH,
                "目标设备标识与已配对记录不符。",
            )
        }
        if (resp.e2ePublicKey.isNotBlank() && resp.e2ePublicKey != peerPublicKey) {
            throw PairingException(
                PairingErrorCode.DEVICE_PUB_MISMATCH,
                "目标设备加密密钥与已配对记录不符。",
            )
        }
        val wsPath = resp.wsPath.ifBlank { "/mesh" }
        val wsUrl = LanCrypto.formatWsMeshUrl(endpoint.host, endpoint.port, wsPath)
        return LanOpenedTunnel(
            response = resp,
            endpoint = endpoint,
            wsUrl = wsUrl,
            clockOffsetMs = effectiveOffset,
        )
    }

    private suspend fun <Req, Resp> postJson(
        endpoint: LanEndpoint,
        path: String,
        request: Req,
        reqSerializer: KSerializer<Req>,
        respSerializer: KSerializer<Resp>,
        timeoutMs: Long,
    ): Pair<Int, Resp> {
        val url = "${LanCrypto.formatHttpOrigin(endpoint.host, endpoint.port)}$path"
        val jsonBody = AAJsonWithDefaults.encodeToString(reqSerializer, request)
        val req = Request.Builder()
            .url(url)
            .post(jsonBody.toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "application/json")
            .build()
        val (status, bodyText) = executeRaw(req, timeoutMs)
        val parsed = try {
            AAJson.decodeFromString(respSerializer, bodyText.ifBlank { "{}" })
        } catch (err: Throwable) {
            throw LanHttpException(status, "invalid_json", "Invalid JSON from LAN host (HTTP $status)", cause = err)
        }
        return status to parsed
    }

    private suspend fun executeRaw(request: Request, timeoutMs: Long): Pair<Int, String> {
        val callClient = httpClient.newBuilder()
            .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .callTimeout(timeoutMs + 500L, TimeUnit.MILLISECONDS)
            .build()
        val call = callClient.newCall(request)
        val response = call.awaitResponse()
        return response.use { res ->
            val bodyBytes = readBounded(res, MAX_LAN_HTTP_BODY_BYTES)
            res.code to bodyBytes.toString(Charsets.UTF_8)
        }
    }

    private fun readBounded(response: Response, maxBytes: Int): ByteArray {
        val stream = response.body.byteStream()
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(4096)
        var total = 0
        while (true) {
            val read = stream.read(buf)
            if (read <= 0) break
            total += read
            if (total > maxBytes) {
                throw LanHttpException(response.code, "response_too_large", "LAN HTTP response exceeded $maxBytes bytes")
            }
            out.write(buf, 0, read)
        }
        return out.toByteArray()
    }

    private fun classifyPairHttpError(status: Int, error: String?, message: String?): PairingException {
        val msg = message?.takeIf { it.isNotBlank() } ?: "配对请求失败（HTTP $status）"
        val code = when (error) {
            "pairing_rate_limited" -> PairingErrorCode.PAIRING_RATE_LIMITED
            "pairing_in_progress", "too_many_pending_pairings" -> PairingErrorCode.PAIRING_IN_PROGRESS
            "pairing_expired", "expired" -> PairingErrorCode.PAIRING_EXPIRED
            "pairing_rejected", "rejected" -> PairingErrorCode.PAIRING_REJECTED
            "pairing_invalidated", "invalidated" -> PairingErrorCode.PAIRING_INVALIDATED
            "invalid_pair_token" -> PairingErrorCode.INVALID_PAIRING_CODE
            else -> PairingErrorCode.E2E_HANDSHAKE_FAILED
        }
        return PairingException(code, msg)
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
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private const val MAX_LAN_HTTP_BODY_BYTES = 256 * 1024
        private const val DEFAULT_PAIR_TIMEOUT_MS = 6_000L

        /**
         * Direct OkHttpClient with `Proxy.NO_PROXY` so global/system HTTP proxies never intercept
         * LAN/VPN probes, pairing, or tunnel opens.
         */
        fun defaultDirectOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .connectTimeout(LanConstants.DEFAULT_PROBE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            .readTimeout(6_000L, TimeUnit.MILLISECONDS)
            .writeTimeout(6_000L, TimeUnit.MILLISECONDS)
            .retryOnConnectionFailure(false)
            .build()

        /** Direct OkHttpClient for LAN WebSocket `/mesh` tunnels (`readTimeout = 0` for long-lived WS). */
        fun defaultDirectMeshOkHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .proxy(Proxy.NO_PROXY)
            .connectTimeout(8_000L, TimeUnit.MILLISECONDS)
            .readTimeout(0L, TimeUnit.MILLISECONDS)
            .writeTimeout(15_000L, TimeUnit.MILLISECONDS)
            .pingInterval(25L, TimeUnit.SECONDS)
            .build()
    }
}
