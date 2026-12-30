package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.generated.ListDevicesResponseDeviceRecord
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.core.security.SasPairingChallenge
import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.nowIso
import java.util.concurrent.ConcurrentHashMap

class LanPairingBlockedException(
    val decision: LanAntiDetourDecision.BlockedAlreadyInList,
) : Exception(decision.userMessage())

sealed interface LanPairingStartOutcome {
    /** Fast path when a valid single-use `pair_token` from `aa-lan://v1?...` was accepted immediately. */
    data class ApprovedImmediately(
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
        val record: LanPeerRecord,
    ) : LanPairingStartOutcome

    /** Standard 4-stage Commit-Reveal 8-char SAS pairing (manual IP, NSD, or tokenless URI). */
    data class AwaitingAllow(
        val pairingId: String,
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
        val expiresAt: String,
    ) : LanPairingStartOutcome
}

sealed interface LanPairingPollOutcome {
    data class StillWaiting(val status: String, val expiresAt: String) : LanPairingPollOutcome
    data class ChallengeReady(
        val challenge: SasPairingChallenge,
        val status: String,
    ) : LanPairingPollOutcome
    data class Approved(
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
        val record: LanPeerRecord,
    ) : LanPairingPollOutcome
    data class TerminalError(
        val code: PairingErrorCode,
        val message: String,
    ) : LanPairingPollOutcome
}

/**
 * Orchestrates LAN / VPN device pairing (Spec §3, §5.2):
 * - Enforces Happy Eyeballs probing + strict `device_id`/`e2e_public_key` matching.
 * - Enforces Anti-Detour check against existing cloud and direct LAN devices.
 * - Supports BOTH instant one-time `pair_token` (QR / `aa-lan://v1?...`) AND full 4-stage
 *   Commit-Reveal 8-character SAS verification when pairing by IP/hostname or mDNS discovery.
 */
class LanPairingCoordinator(
    private val httpClient: LanHttpClient,
    private val prober: LanEndpointProber,
    private val identity: ClientIdentityStore,
    private val clock: ClockService,
    private val platform: String = "android",
) {
    private data class PendingLanPairing(
        val pairingId: String,
        val endpoint: LanEndpoint,
        val hello: LanHelloPayload,
        val extraEndpoints: List<LanEndpoint>,
        val clientPub: String,
        val nonceC: ByteArray,
        var revealed: Boolean = false,
        var challenge: SasPairingChallenge? = null,
    )

    private val pending = ConcurrentHashMap<String, PendingLanPairing>()

    suspend fun startPairing(
        uri: String? = null,
        endpoints: List<LanEndpoint> = emptyList(),
        clientLabel: String,
        cloudDevices: List<ListDevicesResponseDeviceRecord> = emptyList(),
        directLanPeers: List<LanPeerRecord> = emptyList(),
        expectedDeviceIdOverride: String? = null,
    ): LanPairingStartOutcome {
        val candidateEndpoints = ArrayList<LanEndpoint>()
        var expectedDeviceId: String? = expectedDeviceIdOverride?.trim()?.takeIf { it.isNotEmpty() }
        var expectedE2ePub: String? = null
        var pairToken: String? = null

        val trimmedUri = uri?.trim().orEmpty()
        if (trimmedUri.isNotEmpty()) {
            val parsed = LanCrypto.parseLanPairingUri(trimmedUri)
                ?: throw PairingException(
                    PairingErrorCode.INVALID_PAIRING_CODE,
                    l10n("配对链接格式不正确，请确认以 aa-lan://v1? 开头。"),
                )
            candidateEndpoints.addAll(parsed.endpoints)
            expectedDeviceId = parsed.deviceId
            expectedE2ePub = parsed.e2ePublicKey
            pairToken = parsed.pairToken
        }
        candidateEndpoints.addAll(endpoints)
        val deduped = LanCrypto.dedupeEndpoints(candidateEndpoints)
        if (deduped.isEmpty()) {
            throw PairingException(
                PairingErrorCode.INVALID_PAIRING_CODE,
                l10n("请输入有效的内网 IP 或域名（例如 192.168.1.42:17420）。"),
            )
        }

        val probe = prober.probe(
            endpoints = deduped,
            options = LanProbeOptions(
                expectedDeviceId = expectedDeviceId,
                expectedE2ePublicKey = expectedE2ePub,
            ),
        )
        val success = when (probe) {
            is LanProbeResult.Success -> probe
            is LanProbeResult.Failure -> {
                val msg = if (probe.mismatchDetected) {
                    l10n("目标地址返回的设备身份与二维码不符，请确认两台设备在同一网络并重新扫描。")
                } else {
                    l10n("无法连接到目标地址，请确认电脑已开启「允许局域网连接」，且与手机保持在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。")
                }
                throw PairingException(
                    if (probe.mismatchDetected) PairingErrorCode.DEVICE_PUB_MISMATCH else PairingErrorCode.DEVICE_OFFLINE,
                    msg,
                )
            }
        }

        val hello = success.hello
        when (val detour = LanAntiDetour.checkHelloForDirectAdd(hello, cloudDevices, directLanPeers)) {
            is LanAntiDetourDecision.BlockedAlreadyInList -> throw LanPairingBlockedException(detour)
            LanAntiDetourDecision.Allowed -> Unit
        }

        val clientPub = identity.publicKey()
        val pairingId = SasCrypto.generatePairingId()
        val nonceC = SasCrypto.generateRandomNonce()
        val commit = SasCrypto.computeCommitBase64Url(hello.deviceId, pairingId, clientPub, nonceC)

        val startResp = httpClient.pairStart(
            endpoint = success.endpoint,
            request = LanPairStartRequest(
                pairingId = pairingId,
                clientPub = clientPub,
                clientLabel = clientLabel.trim().ifEmpty { "Android" }.take(80),
                platform = platform,
                commit = commit,
                pairToken = pairToken,
            ),
        )

        if (startResp.deviceId.isNotBlank() && startResp.deviceId != hello.deviceId) {
            throw PairingException(
                PairingErrorCode.DEVICE_PUB_MISMATCH,
                l10n("配对响应中的设备标识与探测结果不一致。"),
            )
        }

        val customSubmitted = deduped.filter { it.endpointKind == LanEndpointKind.CUSTOM }
        if (pairToken != null && startResp.status == "approved") {
            val record = buildPeerRecord(hello, success.endpoint, customSubmitted)
            return LanPairingStartOutcome.ApprovedImmediately(
                endpoint = success.endpoint,
                hello = hello,
                record = record,
            )
        }

        pending[pairingId] = PendingLanPairing(
            pairingId = pairingId,
            endpoint = success.endpoint,
            hello = hello,
            extraEndpoints = customSubmitted,
            clientPub = clientPub,
            nonceC = nonceC,
        )
        return LanPairingStartOutcome.AwaitingAllow(
            pairingId = pairingId,
            endpoint = success.endpoint,
            hello = hello,
            expiresAt = startResp.expiresAt,
        )
    }

    suspend fun poll(pairingId: String): LanPairingPollOutcome {
        val state = pending[pairingId]
            ?: return LanPairingPollOutcome.TerminalError(PairingErrorCode.PAIRING_EXPIRED, l10n("配对会话已失效，请重新发起。"))

        val statusResp = httpClient.pairStatus(state.endpoint, pairingId)
        val status = statusResp.status

        if (!state.revealed && status == "pending_reveal" && statusResp.dPub != null && statusResp.nonceD != null) {
            val dPub = statusResp.dPub
            val nonceD = statusResp.nonceD
            if (statusResp.deviceId != state.hello.deviceId ||
                dPub != state.hello.e2ePublicKey ||
                !Base64Url.isValidKey32(dPub) ||
                !Base64Url.isValidKey32(nonceD)
            ) {
                pending.remove(pairingId)
                return LanPairingPollOutcome.TerminalError(
                    PairingErrorCode.DEVICE_PUB_MISMATCH,
                    l10n("配对过程中检测到目标设备公钥异常，已终止。"),
                )
            }

            val revealResp = httpClient.pairReveal(
                endpoint = state.endpoint,
                pairingId = pairingId,
                nonceC = Base64Url.encode(state.nonceC),
            )
            val sasCode = SasCrypto.computeSasCodeFromBase64Url(
                deviceId = state.hello.deviceId,
                pairingId = pairingId,
                clientPubBase64Url = state.clientPub,
                devicePubBase64Url = dPub,
                nonceC = state.nonceC,
                nonceDBase64Url = nonceD,
            )
            val challenge = SasPairingChallenge(
                pairingId = pairingId,
                deviceId = state.hello.deviceId,
                devicePub = dPub,
                sasCode = sasCode,
                fingerprint = SasCrypto.formatKeyFingerprint(dPub),
                expiresAt = revealResp.expiresAt.ifEmpty { statusResp.expiresAt },
            )
            state.revealed = true
            state.challenge = challenge
            if (revealResp.status == "approved") {
                pending.remove(pairingId)
                return LanPairingPollOutcome.Approved(
                    endpoint = state.endpoint,
                    hello = state.hello,
                    record = buildPeerRecord(state.hello, state.endpoint, state.extraEndpoints),
                )
            }
            return LanPairingPollOutcome.ChallengeReady(
                challenge = challenge,
                status = revealResp.status,
            )
        }

        return when (status) {
            "approved" -> {
                pending.remove(pairingId)
                LanPairingPollOutcome.Approved(
                    endpoint = state.endpoint,
                    hello = state.hello,
                    record = buildPeerRecord(state.hello, state.endpoint, state.extraEndpoints),
                )
            }
            "rejected" -> {
                pending.remove(pairingId)
                LanPairingPollOutcome.TerminalError(PairingErrorCode.PAIRING_REJECTED, l10n("对方拒绝了本次配对请求。"))
            }
            "expired" -> {
                pending.remove(pairingId)
                LanPairingPollOutcome.TerminalError(PairingErrorCode.PAIRING_EXPIRED, l10n("配对已超时，请重新发起。"))
            }
            "invalidated" -> {
                pending.remove(pairingId)
                LanPairingPollOutcome.TerminalError(PairingErrorCode.PAIRING_INVALIDATED, l10n("安全校验失败，请重新发起配对。"))
            }
            else -> {
                val existingChallenge = state.challenge
                if (existingChallenge != null) {
                    LanPairingPollOutcome.ChallengeReady(challenge = existingChallenge, status = status)
                } else {
                    LanPairingPollOutcome.StillWaiting(status = status, expiresAt = statusResp.expiresAt)
                }
            }
        }
    }

    fun buildRecordForPending(pairingId: String): Pair<LanEndpoint, LanPeerRecord>? {
        val state = pending[pairingId] ?: return null
        return state.endpoint to buildPeerRecord(state.hello, state.endpoint, state.extraEndpoints)
    }

    fun cancel(pairingId: String) {
        pending.remove(pairingId)
    }

    private fun buildPeerRecord(
        hello: LanHelloPayload,
        winningEndpoint: LanEndpoint,
        customEndpoints: List<LanEndpoint>,
    ): LanPeerRecord {
        val mergedEndpoints = LanCrypto.mergeEndpoints(
            existingEndpoints = customEndpoints,
            remoteEndpoints = hello.endpoints,
            winningEndpoint = winningEndpoint,
        )
        return LanPeerRecord(
            peerDeviceId = hello.deviceId,
            cloudDeviceId = hello.cloudDeviceId?.trim()?.takeIf { it.isNotEmpty() },
            name = hello.deviceName.trim().ifEmpty { hello.deviceId },
            deviceColor = hello.deviceColor?.trim()?.lowercase()?.takeIf { it.isNotEmpty() },
            platform = hello.platform.trim().takeIf { it.isNotEmpty() },
            e2ePublicKey = hello.e2ePublicKey,
            endpoints = mergedEndpoints,
            lastGoodEndpoint = winningEndpoint.key,
            pinnedEndpoint = null,
            addedAt = clock.nowIso(),
            lastConnectedAt = clock.nowIso(),
        )
    }
}
