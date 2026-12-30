package dev.agentsanywhere.v3.core.security

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.services.ClockService
import dev.agentsanywhere.v3.core.services.nowIso
import dev.agentsanywhere.v3.core.generated.PairingStartResponse
import dev.agentsanywhere.v3.core.generated.PairingStatusResponse
import io.github.t4wefan.meshcall.MeshCallException
import kotlinx.coroutines.delay
import java.time.Instant
import java.util.concurrent.ConcurrentHashMap

enum class PairingErrorCode(val wire: String) {
    E2E_NOT_PAIRED("e2e_not_paired"),
    E2E_REQUIRED_LOCALLY("e2e_required_locally"),
    DEVICE_PUB_MISMATCH("device_pub_mismatch"),
    E2E_HANDSHAKE_FAILED("e2e_handshake_failed"),
    TUNNEL_REVOKED("tunnel_revoked"),
    PAIRING_RATE_LIMITED("pairing_rate_limited"),
    PAIRING_IN_PROGRESS("pairing_in_progress"),
    PAIRING_EXPIRED("pairing_expired"),
    PAIRING_REJECTED("pairing_rejected"),
    PAIRING_INVALIDATED("pairing_invalidated"),
    DEVICE_OFFLINE("device_offline"),
    INVALID_PAIRING_CODE("invalid_pairing_code");

    /** True when background reconnect/watch loops MUST stop immediately instead of retrying with backoff. */
    val stopsReconnectLoop: Boolean
        get() = this == TUNNEL_REVOKED || this == E2E_NOT_PAIRED || this == E2E_REQUIRED_LOCALLY
}

class PairingException(
    val code: PairingErrorCode,
    override val message: String,
    cause: Throwable? = null,
) : Exception(message, cause)

data class SasPairingSession(
    val pairingId: String,
    val deviceId: String,
    val status: String,
    val expiresAt: String,
)

data class SasPairingChallenge(
    val pairingId: String,
    val deviceId: String,
    val devicePub: String,
    val sasCode: String,
    val fingerprint: String,
    val expiresAt: String,
)

data class SasPairingPollResult(
    val pairingId: String,
    val status: String,
    val expiresAt: String,
    val challenge: SasPairingChallenge? = null,
)

/** Untrusted relay subset of `aa.v3.Control` used during Commit-Reveal SAS pairing. */
interface SasPairingRelay {
    suspend fun pairingStart(
        deviceId: String,
        pairingId: String,
        cPub: String,
        clientLabel: String,
        commit: String,
        platform: String,
    ): PairingStartResponse

    suspend fun pairingStatus(deviceId: String, pairingId: String): PairingStatusResponse

    suspend fun pairingReveal(deviceId: String, pairingId: String, nonceC: String): PairingStatusResponse
}

/**
 * Client-side 4-stage Commit-Reveal + 8-char Crockford Base32 SAS pairing orchestrator.
 *
 * Security invariants (`docs/v3/next-architecture-proposal.md` §1.9):
 * 1. `nonce_c` is held locally until the host user explicitly allows pairing (`pending_reveal`).
 * 2. Server-reported status NEVER modifies [TrustStore]; only explicit local confirmation via
 *    [confirmAndVerify] writes the pinned key, and rolls back automatically if the `Noise_IK`
 *    handshake verification fails.
 */
class SasPairingCoordinator(
    private val relay: SasPairingRelay,
    private val identity: ClientIdentityStore,
    private val trustStore: TrustStore,
    private val clock: ClockService,
    private val platform: String = "android",
) {
    private data class PendingNonce(
        val deviceId: String,
        val clientPub: String,
        val nonceC: ByteArray,
    )

    private val pending = ConcurrentHashMap<String, PendingNonce>()

    /** Stage 1: generate `pairing_id` + `nonce_c`, submit commitment, hold `nonce_c` locally. */
    suspend fun start(deviceId: String, clientLabel: String): SasPairingSession {
        val clientPub = identity.publicKey()
        val pairingId = SasCrypto.generatePairingId()
        val nonceC = SasCrypto.generateRandomNonce()
        val commit = SasCrypto.computeCommitBase64Url(deviceId, pairingId, clientPub, nonceC)

        val response = try {
            relay.pairingStart(
                deviceId = deviceId,
                pairingId = pairingId,
                cPub = clientPub,
                clientLabel = clientLabel.trim().ifEmpty { "Android" },
                commit = commit,
                platform = platform,
            )
        } catch (err: Throwable) {
            throw classifyStartError(err)
        }

        if (response.deviceId != deviceId) {
            throw PairingException(
                PairingErrorCode.E2E_HANDSHAKE_FAILED,
                "Device returned mismatched device_id during SAS pairing",
            )
        }

        pending[pairingId] = PendingNonce(deviceId = deviceId, clientPub = clientPub, nonceC = nonceC)
        return SasPairingSession(
            pairingId = pairingId,
            deviceId = deviceId,
            status = response.status,
            expiresAt = response.expiresAt,
        )
    }

    /**
     * Stages 2–4: poll status; once `pending_reveal` arrives with `(d_pub, nonce_d)`, validate
     * `d_pub`, perform single-use `pairing_reveal(nonce_c)`, and compute the local `XXXX-XXXX` SAS code.
     */
    suspend fun poll(deviceId: String, pairingId: String): SasPairingPollResult {
        val statusResp = relay.pairingStatus(deviceId = deviceId, pairingId = pairingId)

        if (statusResp.status == "pending_reveal" && statusResp.dPub != null && statusResp.nonceD != null) {
            val saved = pending.remove(pairingId)
            if (saved != null && saved.deviceId == deviceId) {
                val dPub = statusResp.dPub
                val nonceD = statusResp.nonceD
                if (statusResp.deviceId != deviceId || !Base64Url.isValidKey32(dPub) || !Base64Url.isValidKey32(nonceD)) {
                    throw PairingException(
                        PairingErrorCode.E2E_HANDSHAKE_FAILED,
                        "Invalid public key, nonce, or mismatched device_id during SAS pairing",
                    )
                }
                val previous = trustStore.record(deviceId)
                if (previous != null && previous.devicePub != dPub) {
                    throw PairingException(
                        PairingErrorCode.DEVICE_PUB_MISMATCH,
                        "Device advertised a different encryption key than the one pinned locally. " +
                            "Remove the old trust record in Settings first if the device was reset.",
                    )
                }

                val revealed = try {
                    relay.pairingReveal(
                        deviceId = deviceId,
                        pairingId = pairingId,
                        nonceC = Base64Url.encode(saved.nonceC),
                    )
                } catch (err: Throwable) {
                    val msg = err.message ?: err.javaClass.simpleName
                    when {
                        msg.contains("expired", ignoreCase = true) ->
                            throw PairingException(PairingErrorCode.PAIRING_EXPIRED, msg, err)
                        msg.contains("invalidat", ignoreCase = true) || msg.contains("commit", ignoreCase = true) ->
                            throw PairingException(PairingErrorCode.PAIRING_INVALIDATED, msg, err)
                        else ->
                            throw PairingException(PairingErrorCode.E2E_HANDSHAKE_FAILED, msg, err)
                    }
                }

                val sasCode = SasCrypto.computeSasCodeFromBase64Url(
                    deviceId = deviceId,
                    pairingId = pairingId,
                    clientPubBase64Url = saved.clientPub,
                    devicePubBase64Url = dPub,
                    nonceC = saved.nonceC,
                    nonceDBase64Url = nonceD,
                )
                val fingerprint = SasCrypto.formatKeyFingerprint(dPub)
                val expiresAt = revealed.expiresAt.ifEmpty { statusResp.expiresAt }
                return SasPairingPollResult(
                    pairingId = pairingId,
                    status = revealed.status,
                    expiresAt = expiresAt,
                    challenge = SasPairingChallenge(
                        pairingId = pairingId,
                        deviceId = deviceId,
                        devicePub = dPub,
                        sasCode = sasCode,
                        fingerprint = fingerprint,
                        expiresAt = expiresAt,
                    ),
                )
            }
        }

        if (statusResp.status in TERMINAL_STATUSES) {
            pending.remove(pairingId)
        }
        return SasPairingPollResult(
            pairingId = statusResp.pairingId,
            status = statusResp.status,
            expiresAt = statusResp.expiresAt,
        )
    }

    /**
     * Waits for the host device to mark [pairingId] as `"approved"` after the user confirms the SAS
     * code on this client first (aligning with Web `pair-device-dialog.tsx` & iOS `SASPairingView.swift`).
     * Prevents premature `Noise_IK` handshakes while the host user hasn't clicked Confirm yet.
     */
    suspend fun awaitHostApproval(
        deviceId: String,
        pairingId: String,
        initialStatus: String = "pending_confirm",
        pollIntervalMs: Long = 1_000L,
        maxAttempts: Int = 120,
        onStatus: (String) -> Unit = {},
    ) {
        when (initialStatus) {
            "approved" -> return
            "rejected" -> throw PairingException(PairingErrorCode.PAIRING_REJECTED, l10n("对方拒绝了本次配对请求"))
            "expired" -> throw PairingException(PairingErrorCode.PAIRING_EXPIRED, l10n("配对已超时，请重新发起"))
            "invalidated" -> throw PairingException(PairingErrorCode.PAIRING_INVALIDATED, l10n("配对校验失败，请重新发起"))
        }
        var consecutiveTransientErrors = 0
        for (attempt in 0 until maxAttempts) {
            val statusResp = try {
                relay.pairingStatus(deviceId = deviceId, pairingId = pairingId).also {
                    consecutiveTransientErrors = 0
                }
            } catch (err: kotlinx.coroutines.CancellationException) {
                throw err
            } catch (err: Throwable) {
                consecutiveTransientErrors += 1
                val code = (err as? MeshCallException)?.code
                if (code == "not_found" || code == "unauthenticated" || code == "permission_denied" || consecutiveTransientErrors >= 5) {
                    throw PairingException(
                        PairingErrorCode.E2E_HANDSHAKE_FAILED,
                        err.message ?: l10n("查询目标设备配对状态失败"),
                        err,
                    )
                }
                delay(pollIntervalMs)
                continue
            }

            onStatus(statusResp.status)
            when (statusResp.status) {
                "approved" -> return
                "rejected" -> throw PairingException(PairingErrorCode.PAIRING_REJECTED, l10n("对方拒绝了本次配对请求"))
                "expired" -> throw PairingException(PairingErrorCode.PAIRING_EXPIRED, l10n("配对已超时，请重新发起"))
                "invalidated" -> throw PairingException(PairingErrorCode.PAIRING_INVALIDATED, l10n("配对校验失败，请重新发起"))
            }
            if (attempt + 1 < maxAttempts) {
                delay(pollIntervalMs)
            }
        }
        throw PairingException(PairingErrorCode.PAIRING_EXPIRED, l10n("等待目标设备确认超时，请重新发起配对"))
    }

    /**
     * Stages 5–6: ONLY called after the user visually confirms the 8-char SAS code matches.
     * Pins `d_pub` locally and runs [verifyConnection] (which opens a `Noise_IK` tunnel and verifies
     * `aa.v3.Device/info`); rolls back the trust record if verification fails.
     */
    suspend fun <T> confirmAndVerify(
        deviceId: String,
        devicePub: String,
        deviceNameHint: String? = null,
        verifyConnection: suspend () -> T,
    ): T {
        val previous = trustStore.record(deviceId)
        if (previous != null && previous.devicePub != devicePub) {
            throw PairingException(
                PairingErrorCode.DEVICE_PUB_MISMATCH,
                "Device carries a different key than the one pinned locally. Remove the old trust record first.",
            )
        }
        val record = DeviceTrustRecord(
            deviceId = deviceId,
            devicePub = devicePub,
            requireE2ee = true,
            trustTier = "verified_app",
            pairedAt = clock.nowIso(),
            deviceNameHint = deviceNameHint,
        )
        trustStore.save(record)
        return try {
            verifyConnection()
        } catch (err: Throwable) {
            // Rollback trust store on failed Noise_IK verification.
            if (previous != null) trustStore.save(previous) else trustStore.remove(deviceId)
            if (err is PairingException) throw err
            val msg = err.message ?: err.javaClass.simpleName
            when {
                msg.contains("rejected", ignoreCase = true) ||
                    msg.contains("denied", ignoreCase = true) ||
                    msg.contains("not_paired", ignoreCase = true) ->
                    throw PairingException(PairingErrorCode.PAIRING_REJECTED, msg, err)
                msg.contains("expired", ignoreCase = true) ->
                    throw PairingException(PairingErrorCode.PAIRING_EXPIRED, msg, err)
                else ->
                    throw PairingException(PairingErrorCode.E2E_HANDSHAKE_FAILED, msg, err)
            }
        }
    }

    fun cancel(pairingId: String) {
        pending.remove(pairingId)
    }

    fun clearPending() {
        pending.clear()
    }

    private fun classifyStartError(err: Throwable): PairingException {
        if (err is PairingException) return err
        val reason = (err as? MeshCallException)?.reason
        val code = (err as? MeshCallException)?.code
        val msg = err.message ?: err.javaClass.simpleName
        return when {
            reason == "pairing_rate_limited" || msg.contains("rate", ignoreCase = true) || msg.contains("cooldown", ignoreCase = true) ->
                PairingException(PairingErrorCode.PAIRING_RATE_LIMITED, msg, err)
            reason == "pairing_in_progress" || reason == "too_many_pending_pairings" || msg.contains("in progress", ignoreCase = true) ->
                PairingException(PairingErrorCode.PAIRING_IN_PROGRESS, msg, err)
            reason == "device_offline" || code == "unavailable" || code == "not_found" || msg.contains("offline", ignoreCase = true) ->
                PairingException(PairingErrorCode.DEVICE_OFFLINE, msg, err)
            else ->
                PairingException(PairingErrorCode.E2E_HANDSHAKE_FAILED, msg, err)
        }
    }

    private companion object {
        val TERMINAL_STATUSES = setOf("approved", "rejected", "expired", "invalidated")
    }
}
