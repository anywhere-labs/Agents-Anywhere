package dev.agentsanywhere.v3.core.lan

import dev.agentsanywhere.v3.core.i18n.l10n

import dev.agentsanywhere.v3.core.security.Base64Url
import org.bouncycastle.math.ec.rfc7748.X25519
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Cryptographic, endpoint parsing, and `aa-lan://v1` URI primitives matching
 * `connector-v3/src/runtime/lan/crypto.ts` and `contracts/aa-v3/lan-tunnel-proof-vectors.json`.
 */
object LanCrypto {
    private val random = SecureRandom()
    private val schemePrefixRegex = Regex("^(?:https?|wss?)://", RegexOption.IGNORE_CASE)

    /** Generates a 16-byte random base64url nonce (>= 22 chars) for `/lan/tunnel/open`. */
    fun generateTunnelNonce(): String {
        val bytes = ByteArray(16).also(random::nextBytes)
        return Base64Url.encode(bytes)
    }

    /** Computes raw 32-byte RFC 7748 X25519 shared secret (constant-time via BouncyCastle; API 29+ safe). */
    fun deriveLanTunnelSharedSecret(
        privateKeyBase64Url: String,
        peerPublicKeyBase64Url: String,
    ): ByteArray {
        val priv = Base64Url.decode32(privateKeyBase64Url, "private_key")
        val pub = Base64Url.decode32(peerPublicKeyBase64Url, "peer_public_key")
        val shared = ByteArray(32)
        val ok = X25519.calculateAgreement(priv, 0, pub, 0, shared, 0)
        require(ok) { "X25519 key agreement produced an invalid/all-zero shared secret" }
        return shared
    }

    /**
     * Deterministic X25519-ECDH + SHA-256 domain key + HMAC-SHA256 proof for `POST /lan/tunnel/open` (Spec §5.3):
     * 1. `shared = X25519(client_priv, host_e2e_pub)`
     * 2. `key = SHA-256(UTF8("aa-lan-tunnel-v1\0") || shared)`
     * 3. `msg = UTF8(device_id + "\n" + client_pub + "\n" + timestamp_ms + "\n" + nonce)`
     * 4. `proof = base64url_no_pad(HMAC-SHA256(key, msg))`
     */
    fun computeLanTunnelProof(
        privateKeyBase64Url: String,
        peerPublicKeyBase64Url: String,
        deviceId: String,
        clientPubKeyBase64Url: String,
        timestampMs: Long,
        nonce: String,
    ): String {
        val shared = deriveLanTunnelSharedSecret(privateKeyBase64Url, peerPublicKeyBase64Url)
        val domainBytes = LanConstants.TUNNEL_PROOF_DOMAIN.toByteArray(Charsets.UTF_8)
        val key = MessageDigest.getInstance("SHA-256").run {
            update(domainBytes)
            update(shared)
            digest()
        }
        val msg = "$deviceId\n$clientPubKeyBase64Url\n$timestampMs\n$nonce".toByteArray(Charsets.UTF_8)
        val mac = Mac.getInstance("HmacSHA256").apply {
            init(SecretKeySpec(key, "HmacSHA256"))
        }
        return Base64Url.encode(mac.doFinal(msg))
    }

    fun verifyLanTunnelProof(
        privateKeyBase64Url: String,
        peerPublicKeyBase64Url: String,
        deviceId: String,
        clientPubKeyBase64Url: String,
        timestampMs: Long,
        nonce: String,
        proof: String,
    ): Boolean {
        val actual = runCatching { Base64Url.decode32(proof, "proof") }.getOrNull() ?: return false
        val expected = runCatching {
            Base64Url.decode32(
                computeLanTunnelProof(
                    privateKeyBase64Url = privateKeyBase64Url,
                    peerPublicKeyBase64Url = peerPublicKeyBase64Url,
                    deviceId = deviceId,
                    clientPubKeyBase64Url = clientPubKeyBase64Url,
                    timestampMs = timestampMs,
                    nonce = nonce,
                ),
                "expected_proof",
            )
        }.getOrNull() ?: return false
        return MessageDigest.isEqual(actual, expected)
    }

    fun formatEndpointHostPort(host: String, port: Int): String {
        val cleanHost = host.trim().removePrefix("[").removeSuffix("]")
        return if (cleanHost.contains(':')) "[$cleanHost]:$port" else "$cleanHost:$port"
    }

    fun formatHttpOrigin(host: String, port: Int): String =
        "http://${formatEndpointHostPort(host, port)}"

    fun formatWsMeshUrl(host: String, port: Int, wsPath: String = "/mesh"): String {
        val normalizedPath = if (wsPath.startsWith('/')) wsPath else "/$wsPath"
        return "ws://${formatEndpointHostPort(host, port)}$normalizedPath"
    }

    /** Classifies an endpoint host into `vpn`, `mdns`, or `lan` (recognizing 100.64.0.0/10 Tailscale/EasyTier CGNAT). */
    fun classifyHostKind(host: String, defaultKind: LanEndpointKind = LanEndpointKind.LAN): LanEndpointKind {
        val lower = host.trim().removePrefix("[").removeSuffix("]").lowercase()
        if (lower.endsWith(".local")) return LanEndpointKind.MDNS
        if (lower.endsWith(".ts.net") || lower.endsWith(".tailscale.net")) return LanEndpointKind.VPN
        val octets = lower.split('.')
        if (octets.size == 4) {
            val a = octets[0].toIntOrNull()
            val b = octets[1].toIntOrNull()
            val c = octets[2].toIntOrNull()
            val d = octets[3].toIntOrNull()
            if (a != null && b != null && c != null && d != null &&
                a in 0..255 && b in 0..255 && c in 0..255 && d in 0..255
            ) {
                if (a == 100 && b in 64..127) return LanEndpointKind.VPN
            }
        }
        return defaultKind
    }

    /**
     * Parses a user-entered endpoint string (`192.168.1.42:17420`, `100.88.1.9`, `[fd7a::1]:17420`,
     * `http://mac.local:17420`, `gpu.tailnet.ts.net:17420`) into a [LanEndpoint].
     */
    fun parseEndpointString(
        raw: String,
        defaultPort: Int = LanConstants.DEFAULT_PORT,
        kind: LanEndpointKind = LanEndpointKind.CUSTOM,
    ): LanEndpoint? {
        var trimmed = raw.trim()
        if (trimmed.isEmpty()) return null

        if (schemePrefixRegex.containsMatchIn(trimmed)) {
            val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
            val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]")?.takeIf { it.isNotEmpty() }
                ?: return null
            val port = if (uri.port > 0) uri.port else defaultPort
            if (port !in 1..65535) return null
            return LanEndpoint(host = host, port = port, kind = kind.wire)
        }

        val slashIdx = trimmed.indexOf('/')
        if (slashIdx >= 0) {
            trimmed = trimmed.substring(0, slashIdx).trim()
        }
        if (trimmed.isEmpty()) return null

        // Bracketed IPv6: [fd7a::1]:17420 or [fd7a::1]
        if (trimmed.startsWith('[')) {
            val closeIdx = trimmed.indexOf(']')
            if (closeIdx <= 1) return null
            val host = trimmed.substring(1, closeIdx).trim()
            if (host.isEmpty()) return null
            val rest = trimmed.substring(closeIdx + 1).trim()
            if (rest.isEmpty()) return LanEndpoint(host = host, port = defaultPort, kind = kind.wire)
            if (!rest.startsWith(':')) return null
            val port = rest.substring(1).toIntOrNull() ?: return null
            if (port !in 1..65535) return null
            return LanEndpoint(host = host, port = port, kind = kind.wire)
        }

        // Bare IPv6 (multiple colons)
        val firstColon = trimmed.indexOf(':')
        val lastColon = trimmed.lastIndexOf(':')
        if (firstColon != -1 && firstColon != lastColon) {
            return LanEndpoint(host = trimmed, port = defaultPort, kind = kind.wire)
        }

        // IPv4 or hostname with optional :port
        if (firstColon > 0) {
            val host = trimmed.substring(0, firstColon).trim()
            val port = trimmed.substring(firstColon + 1).trim().toIntOrNull() ?: return null
            if (host.isEmpty() || port !in 1..65535) return null
            return LanEndpoint(host = host, port = port, kind = kind.wire)
        }

        if (firstColon == 0) return null
        return LanEndpoint(host = trimmed, port = defaultPort, kind = kind.wire)
    }

    sealed interface ManualAddressParseResult {
        data class PairingUri(val uri: String, val payload: LanPairingUriPayload) : ManualAddressParseResult
        data class Endpoint(val endpoint: LanEndpoint) : ManualAddressParseResult
        data class Invalid(val message: String) : ManualAddressParseResult
    }

    /**
     * Parses the split "Address" + "Port" inputs from the Manual Add screen:
     * - Full `aa-lan://v1?...` pairing link pasted directly into Address -> [ManualAddressParseResult.PairingUri]
     * - Explicit `host:port`, `[ipv6]:port`, or `http://host:port` -> uses the inline port directly
     * - Bare `host` / IP -> combines with validated [portText] (defaults to `17420` when blank).
     */
    fun parseManualAddressAndPort(
        address: String,
        portText: String,
    ): ManualAddressParseResult {
        val cleanAddress = address.trim()
        if (cleanAddress.isEmpty()) {
            return ManualAddressParseResult.Invalid(l10n("请输入电脑的内网 IP、域名或配对链接。"))
        }
        if (cleanAddress.startsWith("aa-lan://", ignoreCase = true)) {
            val parsed = parseLanPairingUri(cleanAddress)
                ?: return ManualAddressParseResult.Invalid(l10n("配对链接格式无法识别，请确认是完整的 aa-lan://v1 链接。"))
            return ManualAddressParseResult.PairingUri(cleanAddress, parsed)
        }
        val cleanPort = portText.trim()
        val fallbackPort = if (cleanPort.isEmpty()) {
            LanConstants.DEFAULT_PORT
        } else {
            val parsedPort = cleanPort.toIntOrNull()
            if (parsedPort == null || parsedPort !in 1..65535) {
                return ManualAddressParseResult.Invalid(l10n("端口号需为 1 到 65535 之间的整数。"))
            }
            parsedPort
        }
        val endpoint = parseEndpointString(cleanAddress, defaultPort = fallbackPort, kind = LanEndpointKind.CUSTOM)
            ?: return ManualAddressParseResult.Invalid(l10n("地址格式无法识别，请输入类似 192.168.1.42 或 100.88.1.9 的地址。"))
        return ManualAddressParseResult.Endpoint(endpoint)
    }

    fun encodeLanPairingUri(payload: LanPairingUriPayload): String {
        fun enc(v: String): String = URLEncoder.encode(v, Charsets.UTF_8.name()).replace("+", "%20")
        val encodedHosts = payload.endpoints.joinToString(",") { ep ->
            val cleanHost = ep.host.trim().removePrefix("[").removeSuffix("]")
            val hostPart = if (cleanHost.contains(':')) "[$cleanHost]" else cleanHost
            if (ep.port == payload.port) hostPart else "$hostPart:${ep.port}"
        }
        val params = buildList {
            add("id=${enc(payload.deviceId)}")
            add("pk=${enc(payload.e2ePublicKey)}")
            add("p=${payload.port}")
            add("h=${enc(encodedHosts)}")
            payload.deviceName?.takeIf { it.isNotBlank() }?.let { add("n=${enc(it)}") }
            payload.deviceColor?.takeIf { it.isNotBlank() }?.let { add("c=${enc(it)}") }
            payload.pairToken?.takeIf { it.isNotBlank() }?.let { add("t=${enc(it)}") }
        }
        return "aa-lan://v1?${params.joinToString("&")}"
    }

    /** Parses `aa-lan://v1?id=...&pk=...&p=...&h=...&n=...&c=...&t=...` (Spec §3). */
    fun parseLanPairingUri(raw: String): LanPairingUriPayload? {
        val trimmed = raw.trim()
        if (!trimmed.startsWith("aa-lan://", ignoreCase = true)) return null
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val versionHost = uri.host?.lowercase() ?: return null
        if (versionHost != "v1") return null

        val params = parseQueryParams(uri.rawQuery)
        val deviceId = params["id"]?.trim().orEmpty()
        val e2ePublicKey = params["pk"]?.trim().orEmpty()
        val portRaw = params["p"]?.trim().orEmpty()
        val hostsRaw = params["h"]?.trim().orEmpty()
        val port = if (portRaw.isEmpty()) LanConstants.DEFAULT_PORT else (portRaw.toIntOrNull() ?: return null)
        if (deviceId.isEmpty() || e2ePublicKey.isEmpty() || port !in 1..65535) return null
        if (!Base64Url.isValidKey32(e2ePublicKey)) return null

        val endpoints = mutableListOf<LanEndpoint>()
        val seen = HashSet<String>()
        for (part in hostsRaw.split(',')) {
            val clean = part.trim()
            if (clean.isEmpty()) continue
            val inferredKind = classifyHostKind(clean, LanEndpointKind.LAN)
            val parsed = parseEndpointString(clean, port, inferredKind) ?: continue
            val k = parsed.key.lowercase()
            if (seen.add(k)) {
                endpoints.add(parsed)
            }
        }
        if (endpoints.isEmpty()) return null

        val deviceName = params["n"]?.trim()?.takeIf { it.isNotEmpty() }
        val deviceColor = params["c"]?.trim()?.takeIf { it.isNotEmpty() }
        val pairToken = params["t"]?.trim()?.takeIf { it.isNotEmpty() }
        return LanPairingUriPayload(
            version = 1,
            deviceId = deviceId,
            e2ePublicKey = e2ePublicKey,
            port = port,
            endpoints = endpoints,
            deviceName = deviceName,
            deviceColor = deviceColor,
            pairToken = pairToken,
        )
    }

    fun dedupeEndpoints(endpoints: List<LanEndpoint>): List<LanEndpoint> {
        val result = ArrayList<LanEndpoint>(endpoints.size)
        val seen = HashSet<String>()
        for (ep in endpoints) {
            val cleanHost = ep.host.trim().removePrefix("[").removeSuffix("]")
            if (cleanHost.isEmpty() || ep.port !in 1..65535) continue
            val key = formatEndpointHostPort(cleanHost, ep.port).lowercase()
            if (!seen.add(key)) continue
            result.add(
                ep.copy(
                    host = cleanHost,
                    kind = LanEndpointKind.fromWire(ep.kind).wire,
                ),
            )
        }
        return result
    }

    /**
     * Merges freshly discovered remote [remoteEndpoints] into [existingEndpoints] while preserving
     * user-entered `custom` endpoints and ensuring [winningEndpoint] is kept (Spec §4.6).
     * Ordered by priority (`custom` > `lan` > `vpn` > `mdns`).
     */
    fun mergeEndpoints(
        existingEndpoints: List<LanEndpoint>,
        remoteEndpoints: List<LanEndpoint>,
        winningEndpoint: LanEndpoint? = null,
    ): List<LanEndpoint> {
        val customPreserved = existingEndpoints.filter { it.endpointKind == LanEndpointKind.CUSTOM }
        val combined = buildList {
            addAll(customPreserved)
            addAll(remoteEndpoints)
            if (winningEndpoint != null) add(winningEndpoint)
            if (remoteEndpoints.isEmpty()) addAll(existingEndpoints)
        }
        return dedupeEndpoints(combined).sortedBy { it.endpointKind.priority }
    }

    private fun parseQueryParams(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrEmpty()) return emptyMap()
        val out = LinkedHashMap<String, String>()
        for (segment in rawQuery.split('&')) {
            if (segment.isEmpty()) continue
            val eq = segment.indexOf('=')
            val key = if (eq >= 0) segment.substring(0, eq) else segment
            val rawVal = if (eq >= 0) segment.substring(eq + 1) else ""
            val decodedKey = runCatching { URLDecoder.decode(key, Charsets.UTF_8.name()) }.getOrDefault(key)
            val decodedVal = runCatching { URLDecoder.decode(rawVal, Charsets.UTF_8.name()) }.getOrDefault(rawVal)
            if (decodedKey.isNotEmpty() && !out.containsKey(decodedKey)) {
                out[decodedKey] = decodedVal
            }
        }
        return out
    }
}
