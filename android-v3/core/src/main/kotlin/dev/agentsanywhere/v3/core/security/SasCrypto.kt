package dev.agentsanywhere.v3.core.security

import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.security.SecureRandom

/**
 * Commit-Reveal + 8-character Crockford Base32 SAS (`XXXX-XXXX`) cryptographic primitives.
 * Strictly implements `docs/v3/next-architecture-proposal.md` §1.9 and verified byte-for-byte
 * against `contracts/aa-v3/sas-vectors.json`.
 */
object SasCrypto {
    const val COMMIT_DOMAIN_TAG = "aa-v3/sas/commit"
    const val CODE_DOMAIN_TAG = "aa-v3/sas/code"
    const val CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

    private val random = SecureRandom()

    private val decodeMap: Map<Char, Int> = buildMap {
        CROCKFORD_ALPHABET.forEachIndexed { idx, ch -> put(ch, idx) }
        put('O', 0)
        put('I', 1)
        put('L', 1)
    }

    /** Generates a 128-bit random pairing ID (`pair_<base64url>`). */
    fun generatePairingId(): String {
        val bytes = ByteArray(16).also(random::nextBytes)
        return "pair_${Base64Url.encode(bytes)}"
    }

    /** Generates a 32-byte cryptographically random nonce. */
    fun generateRandomNonce(): ByteArray = ByteArray(32).also(random::nextBytes)

    /**
     * Step 1 commitment:
     * `SHA-256(u32be("aa-v3/sas/commit") || u32be(device_id) || u32be(pairing_id) || client_pub || nonce_c)`.
     */
    fun computeCommit(
        deviceId: String,
        pairingId: String,
        clientPub: ByteArray,
        nonceC: ByteArray,
    ): ByteArray {
        require(clientPub.size == 32) { "clientPub must be 32 bytes, got ${clientPub.size}" }
        require(nonceC.size == 32) { "nonceC must be 32 bytes, got ${nonceC.size}" }
        val payload = frameFields(
            COMMIT_DOMAIN_TAG,
            listOf(Field.Utf8(deviceId), Field.Utf8(pairingId), Field.Raw32(clientPub), Field.Raw32(nonceC)),
        )
        return Base64Url.sha256(payload)
    }

    fun computeCommitBase64Url(
        deviceId: String,
        pairingId: String,
        clientPubBase64Url: String,
        nonceC: ByteArray,
    ): String {
        val clientPub = Base64Url.decode32(clientPubBase64Url, "client_pub")
        return Base64Url.encode(computeCommit(deviceId, pairingId, clientPub, nonceC))
    }

    /**
     * Step 4 verification code:
     * `SHA-256(u32be("aa-v3/sas/code") || u32be(device_id) || u32be(pairing_id) || client_pub || device_pub || nonce_c || nonce_d)`
     * First 40 bits (bytes 0..4, big-endian) encoded as 8 Crockford Base32 chars formatted `XXXX-XXXX`.
     */
    fun computeSasCode(
        deviceId: String,
        pairingId: String,
        clientPub: ByteArray,
        devicePub: ByteArray,
        nonceC: ByteArray,
        nonceD: ByteArray,
    ): String {
        require(clientPub.size == 32) { "clientPub must be 32 bytes, got ${clientPub.size}" }
        require(devicePub.size == 32) { "devicePub must be 32 bytes, got ${devicePub.size}" }
        require(nonceC.size == 32) { "nonceC must be 32 bytes, got ${nonceC.size}" }
        require(nonceD.size == 32) { "nonceD must be 32 bytes, got ${nonceD.size}" }
        val payload = frameFields(
            CODE_DOMAIN_TAG,
            listOf(
                Field.Utf8(deviceId),
                Field.Utf8(pairingId),
                Field.Raw32(clientPub),
                Field.Raw32(devicePub),
                Field.Raw32(nonceC),
                Field.Raw32(nonceD),
            ),
        )
        val digest = Base64Url.sha256(payload)
        return formatSasCode(encodeCrockfordBase32(digest, charCount = 8))
    }

    fun computeSasCodeFromBase64Url(
        deviceId: String,
        pairingId: String,
        clientPubBase64Url: String,
        devicePubBase64Url: String,
        nonceC: ByteArray,
        nonceDBase64Url: String,
    ): String = computeSasCode(
        deviceId = deviceId,
        pairingId = pairingId,
        clientPub = Base64Url.decode32(clientPubBase64Url, "client_pub"),
        devicePub = Base64Url.decode32(devicePubBase64Url, "device_pub"),
        nonceC = nonceC,
        nonceD = Base64Url.decode32(nonceDBase64Url, "nonce_d"),
    )

    /** Encodes big-endian bits of [bytes] into [charCount] Crockford Base32 symbols. */
    fun encodeCrockfordBase32(bytes: ByteArray, charCount: Int = (bytes.size * 8 + 4) / 5): String {
        require(charCount >= 0) { "charCount must be non-negative" }
        require(charCount * 5 <= bytes.size * 8) {
            "Not enough bytes (${bytes.size}) for $charCount Crockford Base32 chars"
        }
        val sb = StringBuilder(charCount)
        var buffer = 0
        var bitsInBuffer = 0
        var byteIndex = 0
        while (sb.length < charCount) {
            while (bitsInBuffer < 5) {
                val next = if (byteIndex < bytes.size) bytes[byteIndex].toInt() and 0xff else 0
                buffer = (buffer shl 8) or next
                byteIndex += 1
                bitsInBuffer += 8
            }
            bitsInBuffer -= 5
            val value = (buffer ushr bitsInBuffer) and 0x1f
            sb.append(CROCKFORD_ALPHABET[value])
        }
        return sb.toString()
    }

    /** Normalizes an 8-char Crockford Base32 code: strips spaces/dashes, upper-cases, maps O→0 and I/L→1. */
    fun normalizeSasCode(input: String): String {
        val cleaned = input.replace(Regex("[\\s-]+"), "").uppercase()
        require(cleaned.length == 8) { "Expected 8-character SAS code, got length ${cleaned.length}" }
        val sb = StringBuilder(8)
        for (ch in cleaned) {
            val value = decodeMap[ch]
                ?: throw IllegalArgumentException("Invalid Crockford Base32 character: $ch")
            sb.append(CROCKFORD_ALPHABET[value])
        }
        return sb.toString()
    }

    fun formatSasCode(code: String): String {
        val normalized = normalizeSasCode(code)
        return "${normalized.substring(0, 4)}-${normalized.substring(4, 8)}"
    }

    /** Human-verifiable SHA-256 fingerprint (first 16 bytes -> uppercase hex in 4-char groups). */
    fun formatKeyFingerprint(publicKeyBase64Url: String): String {
        val raw = Base64Url.decode32(publicKeyBase64Url, "public_key")
        val digest = Base64Url.sha256(raw)
        val hex = digest.take(16).joinToString("") { "%02X".format(it.toInt() and 0xff) }
        return hex.chunked(4).joinToString(" ")
    }

    private sealed interface Field {
        data class Utf8(val value: String) : Field
        data class Raw32(val bytes: ByteArray) : Field
    }

    private fun writeLengthPrefixedUtf8(out: ByteArrayOutputStream, value: String) {
        val utf8 = value.toByteArray(Charsets.UTF_8)
        val len = ByteBuffer.allocate(4).putInt(utf8.size).array()
        out.write(len)
        out.write(utf8)
    }

    private fun frameFields(tag: String, fields: List<Field>): ByteArray {
        val out = ByteArrayOutputStream()
        writeLengthPrefixedUtf8(out, tag)
        for (field in fields) {
            when (field) {
                is Field.Utf8 -> writeLengthPrefixedUtf8(out, field.value)
                is Field.Raw32 -> out.write(field.bytes)
            }
        }
        return out.toByteArray()
    }
}
