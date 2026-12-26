package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.generated.PairingStartResponse
import dev.agentsanywhere.v3.core.generated.PairingStatusResponse
import dev.agentsanywhere.v3.core.security.Base64Url
import dev.agentsanywhere.v3.core.security.ClientIdentityStore
import dev.agentsanywhere.v3.core.security.DeviceTrustRecord
import dev.agentsanywhere.v3.core.security.InMemorySecureStore
import dev.agentsanywhere.v3.core.security.PairingErrorCode
import dev.agentsanywhere.v3.core.security.PairingException
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.security.SasCrypto
import dev.agentsanywhere.v3.core.security.SasPairingCoordinator
import dev.agentsanywhere.v3.core.security.SasPairingRelay
import dev.agentsanywhere.v3.core.security.TrustStore
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SasVectorsTest {

    @Serializable
    private data class SasVectorFile(
        @SerialName("schema_version") val schemaVersion: Int,
        val protocol: String,
        val vectors: List<SasVector>,
    )

    @Serializable
    private data class SasVector(
        val name: String,
        @SerialName("device_id") val deviceId: String,
        @SerialName("pairing_id") val pairingId: String,
        @SerialName("client_pub_hex") val clientPubHex: String,
        @SerialName("client_pub_base64url") val clientPubBase64Url: String,
        @SerialName("device_pub_hex") val devicePubHex: String,
        @SerialName("device_pub_base64url") val devicePubBase64Url: String,
        @SerialName("nonce_c_hex") val nonceCHex: String,
        @SerialName("nonce_c_base64url") val nonceCBase64Url: String,
        @SerialName("nonce_d_hex") val nonceDHex: String,
        @SerialName("nonce_d_base64url") val nonceDBase64Url: String,
        @SerialName("commit_hex") val commitHex: String,
        @SerialName("commit_base64url") val commitBase64Url: String,
        @SerialName("sas_code") val sasCode: String,
        @SerialName("sas_code_normalized") val sasCodeNormalized: String,
    )

    @Test
    fun crossLanguageSasVectorsMatchByteForByte() {
        val contractsDir = File(System.getProperty("aa.contracts"))
        val file = File(contractsDir, "sas-vectors.json")
        assertTrue(file.exists(), "Expected cross-language SAS vectors at ${file.absolutePath}")

        val parsed = AAJson.decodeFromString<SasVectorFile>(file.readText())
        assertEquals(1, parsed.schemaVersion)
        assertEquals("aa-v3/sas", parsed.protocol)
        assertTrue(parsed.vectors.size >= 4)

        val commits = mutableMapOf<String, String>()
        val codes = mutableMapOf<String, String>()

        for (v in parsed.vectors) {
            val clientPub = Base64Url.fromHex(v.clientPubHex)
            val devicePub = Base64Url.fromHex(v.devicePubHex)
            val nonceC = Base64Url.fromHex(v.nonceCHex)
            val nonceD = Base64Url.fromHex(v.nonceDHex)

            assertEquals(v.clientPubBase64Url, Base64Url.encode(clientPub), "${v.name}: client_pub b64url")
            assertEquals(v.devicePubBase64Url, Base64Url.encode(devicePub), "${v.name}: device_pub b64url")
            assertEquals(v.nonceCBase64Url, Base64Url.encode(nonceC), "${v.name}: nonce_c b64url")
            assertEquals(v.nonceDBase64Url, Base64Url.encode(nonceD), "${v.name}: nonce_d b64url")

            val commitBytes = SasCrypto.computeCommit(v.deviceId, v.pairingId, clientPub, nonceC)
            assertEquals(v.commitHex, Base64Url.toHexLower(commitBytes), "${v.name}: commit_hex")
            assertEquals(v.commitBase64Url, Base64Url.encode(commitBytes), "${v.name}: commit_base64url")
            assertEquals(
                v.commitBase64Url,
                SasCrypto.computeCommitBase64Url(v.deviceId, v.pairingId, v.clientPubBase64Url, nonceC),
                "${v.name}: computeCommitBase64Url",
            )

            val sas = SasCrypto.computeSasCode(v.deviceId, v.pairingId, clientPub, devicePub, nonceC, nonceD)
            assertEquals(v.sasCode, sas, "${v.name}: sas_code")
            assertEquals(v.sasCodeNormalized, SasCrypto.normalizeSasCode(sas), "${v.name}: sas_code_normalized")
            assertEquals(
                v.sasCode,
                SasCrypto.computeSasCodeFromBase64Url(
                    v.deviceId,
                    v.pairingId,
                    v.clientPubBase64Url,
                    v.devicePubBase64Url,
                    nonceC,
                    v.nonceDBase64Url,
                ),
                "${v.name}: computeSasCodeFromBase64Url",
            )

            commits[v.name] = v.commitHex
            codes[v.name] = sas
        }

        assertNotEquals(commits["boundary-collision-a"], commits["boundary-collision-b"])
        assertNotEquals(codes["boundary-collision-a"], codes["boundary-collision-b"])
    }

    @Test
    fun crockfordNormalizationHandlesAmbiguousCharacters() {
        assertEquals("01102345", SasCrypto.normalizeSasCode("o i-l O 2345"))
        assertEquals("0110-2345", SasCrypto.formatSasCode("oilO2345"))
        assertFailsWith<IllegalArgumentException> { SasCrypto.normalizeSasCode("SHORT") }
        assertFailsWith<IllegalArgumentException> { SasCrypto.normalizeSasCode("UUUUUUUU") }
    }

    @Test
    fun pairingCoordinatorRunsFullCommitRevealAndRollsBackOnVerificationFailure() = runTest {
        val store = InMemorySecureStore()
        val identity = ClientIdentityStore(store)
        val trust = TrustStore(store, "acct-1")
        val devicePubBytes = ByteArray(32) { (it + 10).toByte() }
        val devicePub = Base64Url.encode(devicePubBytes)
        val nonceDBytes = ByteArray(32) { (it + 50).toByte() }
        val nonceD = Base64Url.encode(nonceDBytes)

        var recordedCommit = ""
        var revealedNonceC = ""
        var phase = "awaiting_allow"

        val relay = object : SasPairingRelay {
            override suspend fun pairingStart(
                deviceId: String,
                pairingId: String,
                cPub: String,
                clientLabel: String,
                commit: String,
                platform: String,
            ): PairingStartResponse {
                assertEquals("android", platform)
                recordedCommit = commit
                return PairingStartResponse(deviceId = deviceId, status = "awaiting_allow", expiresAt = "2026-12-11T01:00:00Z")
            }

            override suspend fun pairingStatus(deviceId: String, pairingId: String): PairingStatusResponse =
                when (phase) {
                    "awaiting_allow" -> PairingStatusResponse(pairingId, deviceId, "awaiting_allow", "2026-12-11T01:00:00Z", null, null)
                    else -> PairingStatusResponse(pairingId, deviceId, "pending_reveal", "2026-12-11T01:00:00Z", devicePub, nonceD)
                }

            override suspend fun pairingReveal(deviceId: String, pairingId: String, nonceC: String): PairingStatusResponse {
                revealedNonceC = nonceC
                val recomputed = SasCrypto.computeCommitBase64Url(deviceId, pairingId, identity.publicKey(), Base64Url.decode32(nonceC))
                assertEquals(recordedCommit, recomputed, "Commit must verify against revealed nonce_c")
                return PairingStatusResponse(pairingId, deviceId, "awaiting_approval", "2026-12-11T01:02:00Z", devicePub, nonceD)
            }
        }

        val coordinator = SasPairingCoordinator(relay, identity, trust, FakeClockService())
        val started = coordinator.start("dev-1", "Pixel 9")
        assertEquals("awaiting_allow", started.status)

        // Before host allows, poll returns no challenge and never touches TrustStore.
        val beforeAllow = coordinator.poll("dev-1", started.pairingId)
        assertNull(beforeAllow.challenge)
        assertNull(trust.record("dev-1"))

        // Host clicks Allow -> pending_reveal -> coordinator auto-reveals and computes local SAS code.
        phase = "pending_reveal"
        val afterAllow = coordinator.poll("dev-1", started.pairingId)
        assertEquals("awaiting_approval", afterAllow.status)
        val challenge = assertNotNull(afterAllow.challenge)
        assertEquals(devicePub, challenge.devicePub)
        assertTrue(challenge.sasCode.matches(Regex("^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$")))
        assertTrue(revealedNonceC.length == 43)
        // Still NOT trusted until explicit user confirmation!
        assertNull(trust.record("dev-1"))

        // Failed Noise_IK verification must roll back TrustStore.
        val err = assertFailsWith<PairingException> {
            coordinator.confirmAndVerify("dev-1", devicePub, "Workstation") {
                assertNotNull(trust.record("dev-1"), "Trust should be pinned during handshake attempt")
                throw IllegalStateException("handshake refused")
            }
        }
        assertEquals(PairingErrorCode.E2E_HANDSHAKE_FAILED, err.code)
        assertNull(trust.record("dev-1"), "Trust must roll back when verification fails")

        // Successful confirmation pins trust permanently.
        val verified = coordinator.confirmAndVerify("dev-1", devicePub, "Workstation") { "verified-ok" }
        assertEquals("verified-ok", verified)
        val saved = assertNotNull(trust.record("dev-1"))
        assertEquals(devicePub, saved.devicePub)
        assertEquals("verified_app", saved.trustTier)
        assertTrue(saved.requireE2ee)

        // Key substitution attempt must fail with device_pub_mismatch.
        val otherPub = Base64Url.encode(ByteArray(32) { (it + 99).toByte() })
        val mismatch = assertFailsWith<PairingException> {
            coordinator.confirmAndVerify("dev-1", otherPub) { "should-not-run" }
        }
        assertEquals(PairingErrorCode.DEVICE_PUB_MISMATCH, mismatch.code)
        assertEquals(devicePub, trust.record("dev-1")?.devicePub)
    }

    @Test
    fun awaitHostApprovalWaitsWhenClientConfirmsBeforeHostAndAbortsOnRejection() = runTest {
        val store = InMemorySecureStore()
        val identity = ClientIdentityStore(store)
        val trust = TrustStore(store, "acct-2")
        val statuses = ArrayDeque(listOf("awaiting_approval", "awaiting_approval", "approved"))
        var pollCount = 0

        val relay = object : SasPairingRelay {
            override suspend fun pairingStart(
                deviceId: String,
                pairingId: String,
                cPub: String,
                clientLabel: String,
                commit: String,
                platform: String,
            ): PairingStartResponse = error("unused")

            override suspend fun pairingStatus(deviceId: String, pairingId: String): PairingStatusResponse {
                pollCount += 1
                val next = if (statuses.isNotEmpty()) statuses.removeFirst() else "approved"
                return PairingStatusResponse(pairingId, deviceId, next, "2026-12-13T12:00:00Z", null, null)
            }

            override suspend fun pairingReveal(deviceId: String, pairingId: String, nonceC: String): PairingStatusResponse =
                error("unused")
        }

        val coordinator = SasPairingCoordinator(relay, identity, trust, FakeClockService())
        val seen = mutableListOf<String>()
        coordinator.awaitHostApproval(
            deviceId = "dev-1",
            pairingId = "pair-1",
            initialStatus = "awaiting_approval",
            pollIntervalMs = 1L,
            maxAttempts = 10,
            onStatus = { seen += it },
        )
        assertEquals(3, pollCount)
        assertEquals(listOf("awaiting_approval", "awaiting_approval", "approved"), seen)

        // Already approved skips network poll immediately
        coordinator.awaitHostApproval(
            deviceId = "dev-1",
            pairingId = "pair-1",
            initialStatus = "approved",
            pollIntervalMs = 1L,
            maxAttempts = 1,
        )
        assertEquals(3, pollCount)

        // Host rejection aborts cleanly with PAIRING_REJECTED
        statuses.addLast("rejected")
        val rejected = assertFailsWith<PairingException> {
            coordinator.awaitHostApproval(
                deviceId = "dev-1",
                pairingId = "pair-2",
                initialStatus = "awaiting_approval",
                pollIntervalMs = 1L,
                maxAttempts = 5,
            )
        }
        assertEquals(PairingErrorCode.PAIRING_REJECTED, rejected.code)
    }
}
