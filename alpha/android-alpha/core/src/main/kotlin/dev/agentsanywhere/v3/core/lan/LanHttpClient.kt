package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.AAJson
import dev.agentsanywhere.v3.core.AAJsonWithDefaults
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.HttpRequest
import dev.agentsanywhere.v3.core.services.HttpResponseTooLargeException
import dev.agentsanywhere.v3.core.services.HttpService
import kotlinx.serialization.KSerializer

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
 * Direct LAN / VPN HTTP client backed by injected [HttpService] (configured with `Proxy.NO_PROXY`
 * at the platform composition root) and [ClockService], implementing Spec §5:
 * - `GET /lan/hello`
 * - `POST /lan/pair/start`, `/lan/pair/status`, `/lan/pair/reveal`
 * - `POST /lan/tunnel/open` with X25519 + HMAC-SHA256 proof and automatic `timestamp_skew` calibration retry.
 */
class LanHttpClient(
    private val httpService: HttpService,
    private val clock: ClockService,
    private val nonceGenerator: () -> String = LanCrypto::generateTunnelNonce,
) {
    suspend fun hello(
        endpoint: LanEndpoint,
        timeoutMs: Long = LanConstants.DEFAULT_PROBE_TIMEOUT_MS,
    ): LanHelloResult {
        val startedAt = clock.monotonicMs()
        val url = "${LanCrypto.formatHttpOrigin(endpoint.host, endpoint.port)}/lan/hello"
        val (status, bodyText) = executeRaw(
            HttpRequest(
                method = "GET",
                url = url,
                headers = mapOf("Accept" to "application/json"),
                timeoutMs = timeoutMs,
                maxResponseBytes = MAX_LAN_HTTP_BODY_BYTES,
            ),
        )
        if (status != 200) {
            throw LanHttpException(status, "http_$status", "LAN hello failed (HTTP $status)")
        }
        val payload = try {
            AAJson.decodeFromString(LanHelloPayload.serializer(), bodyText)
        } catch (err: Throwable) {
            throw LanHttpException(status, "invalid_hello_payload", "Invalid /lan/hello JSON payload", cause = err)
        }
        val latency = (clock.monotonicMs() - startedAt).coerceAtLeast(0L)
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
                body.message?.takeIf { it.isNotBlank() } ?: l10n("配对二维码已过期或已使用，请在电脑上重新生成。"),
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
            val timestampMs = clock.nowMs() + offsetMs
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
            effectiveOffset = resp.serverTimeMs - clock.nowMs()
            val retry = attempt(effectiveOffset)
            status = retry.first
            resp = retry.second
        }

        if (status == 403 && resp.error == "client_not_paired") {
            throw PairingException(
                PairingErrorCode.TUNNEL_REVOKED,
                resp.message?.takeIf { it.isNotBlank() } ?: l10n("这台电脑已取消本机内网配对，请重新配对。"),
            )
        }
        if (status == 401 && resp.error == "invalid_proof") {
            throw PairingException(
                PairingErrorCode.E2E_HANDSHAKE_FAILED,
                resp.message?.takeIf { it.isNotBlank() } ?: l10n("内网连接身份校验失败，请重新配对。"),
            )
        }
        if (status != 200 || resp.credential.isBlank()) {
            throw LanHttpException(
                statusCode = status,
                errorCode = resp.error ?: "lan_tunnel_open_failed",
                message = resp.message?.takeIf { it.isNotBlank() } ?: l10n("无法建立内网安全通道（HTTP {0}）", status),
                serverTimeMs = resp.serverTimeMs,
            )
        }
        if (resp.deviceId.isNotBlank() && resp.deviceId != deviceId) {
            throw PairingException(
                PairingErrorCode.DEVICE_PUB_MISMATCH,
                l10n("目标设备标识与已配对记录不符。"),
            )
        }
        if (resp.e2ePublicKey.isNotBlank() && resp.e2ePublicKey != peerPublicKey) {
            throw PairingException(
                PairingErrorCode.DEVICE_PUB_MISMATCH,
                l10n("目标设备加密密钥与已配对记录不符。"),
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
        val (status, bodyText) = executeRaw(
            HttpRequest(
                method = "POST",
                url = url,
                headers = mapOf(
                    "Accept" to "application/json",
                    "Content-Type" to JSON_MEDIA_TYPE,
                ),
                body = jsonBody.toByteArray(Charsets.UTF_8),
                timeoutMs = timeoutMs,
                maxResponseBytes = MAX_LAN_HTTP_BODY_BYTES,
            ),
        )
        val parsed = try {
            AAJson.decodeFromString(respSerializer, bodyText.ifBlank { "{}" })
        } catch (err: Throwable) {
            throw LanHttpException(status, "invalid_json", "Invalid JSON from LAN host (HTTP $status)", cause = err)
        }
        return status to parsed
    }

    private suspend fun executeRaw(request: HttpRequest): Pair<Int, String> {
        val response = try {
            httpService.request(request)
        } catch (err: HttpResponseTooLargeException) {
            throw LanHttpException(
                statusCode = err.statusCode,
                errorCode = "response_too_large",
                message = "LAN HTTP response exceeded ${err.maxBytes} bytes",
                cause = err,
            )
        }
        if (response.body.size > MAX_LAN_HTTP_BODY_BYTES) {
            throw LanHttpException(
                statusCode = response.status,
                errorCode = "response_too_large",
                message = "LAN HTTP response exceeded $MAX_LAN_HTTP_BODY_BYTES bytes",
            )
        }
        return response.status to response.bodyString()
    }

    private fun classifyPairHttpError(status: Int, error: String?, message: String?): PairingException {
        val msg = message?.takeIf { it.isNotBlank() } ?: l10n("配对请求失败（HTTP {0}）", status)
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

    companion object {
        private const val JSON_MEDIA_TYPE = "application/json; charset=utf-8"
        private const val MAX_LAN_HTTP_BODY_BYTES = 256 * 1024
        private const val DEFAULT_PAIR_TIMEOUT_MS = 6_000L
    }
}
