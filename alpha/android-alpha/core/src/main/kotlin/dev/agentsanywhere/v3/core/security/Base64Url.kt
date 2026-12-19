package dev.agentsanywhere.v3.core.security

import java.security.MessageDigest
import java.util.Base64

/** RFC 4648 base64url (no padding) and SHA-256 utilities shared by SAS pairing, TrustStore, and cache keys. */
object Base64Url {
    private val encoder = Base64.getUrlEncoder().withoutPadding()
    private val decoder = Base64.getUrlDecoder()
    private val validCharsRegex = Regex("^[A-Za-z0-9_-]+=?$")
    private val key32Regex = Regex("^[A-Za-z0-9_-]{43}$")

    fun encode(bytes: ByteArray): String = encoder.encodeToString(bytes)

    fun decode(value: String): ByteArray {
        val stripped = value.trimEnd('=')
        require(stripped.isNotEmpty() && validCharsRegex.matches(value)) {
            "Invalid base64url encoding"
        }
        return decoder.decode(stripped)
    }

    /** Validates and decodes an unpadded 32-byte base64url value (43 chars, e.g. X25519 key / SHA-256 / nonce). */
    fun decode32(value: String, field: String = "value"): ByteArray {
        val stripped = value.trimEnd('=')
        require(key32Regex.matches(stripped)) {
            "$field must be 43-character unpadded base64url encoding 32 bytes"
        }
        val decoded = decoder.decode(stripped)
        require(decoded.size == 32 && encode(decoded) == stripped) {
            "$field must decode canonically to 32 bytes"
        }
        return decoded
    }

    fun isValidKey32(value: String): Boolean = runCatching { decode32(value) }.isSuccess

    fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

    fun toHexLower(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }

    fun fromHex(hex: String): ByteArray {
        val clean = hex.trim()
        require(clean.length % 2 == 0) { "Hex string must have even length" }
        return ByteArray(clean.length / 2) { i ->
            clean.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }
}
