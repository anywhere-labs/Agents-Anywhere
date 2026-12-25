// Cryptographic proof, endpoint parsing, and `aa-lan://v1` URI encoding/decoding.
// Strictly aligned with `docs/v3/lan-mode-spec.md` §3 & §5.3 and
// `contracts/aa-v3/lan-tunnel-proof-vectors.json`.

import CryptoKit
import Foundation

public enum LanCrypto {
    /// Strictly decodes an unpadded base64url string into exactly 32 bytes.
    public static func decodeBase64URL32Strict(_ value: String, field: String = "key") throws -> Data {
        let trimmed = value
        guard !trimmed.isEmpty,
              trimmed.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }),
              let raw = Base64URL.decode(trimmed),
              raw.count == 32,
              Base64URL.encode(raw) == trimmed
        else {
            throw LanError(.invalidProof, "\(field) 必须是合法的 32 字节密钥")
        }
        return raw
    }

    /// Computes raw 32-byte X25519 ECDH shared secret from base64url private and peer public keys.
    public static func deriveTunnelSharedSecret(
        privateKeyBase64URL: String,
        peerPublicKeyBase64URL: String
    ) throws -> Data {
        let privBytes = try decodeBase64URL32Strict(privateKeyBase64URL, field: "private_key")
        let pubBytes = try decodeBase64URL32Strict(peerPublicKeyBase64URL, field: "peer_public_key")
        do {
            let privKey = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privBytes)
            let pubKey = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: pubBytes)
            let shared = try privKey.sharedSecretFromKeyAgreement(with: pubKey)
            return shared.withUnsafeBytes { Data($0) }
        } catch {
            throw LanError(.invalidProof, "密钥协商失败：\(error.localizedDescription)")
        }
    }

    /// Computes deterministic `POST /lan/tunnel/open` proof (Spec §5.3):
    /// 1. `shared = X25519(client_priv, host_e2e_pub)`
    /// 2. `key = SHA-256(UTF8("aa-lan-tunnel-v1\0") || shared)`
    /// 3. `msg = UTF8(device_id + "\n" + client_pub + "\n" + String(timestamp_ms) + "\n" + nonce)`
    /// 4. `proof = base64url_no_pad(HMAC-SHA256(key, msg))`
    public static func computeTunnelProof(
        privateKeyBase64URL: String,
        peerPublicKeyBase64URL: String,
        deviceID: String,
        clientPubKeyBase64URL: String,
        timestampMs: Int64,
        nonce: String
    ) throws -> String {
        let shared = try deriveTunnelSharedSecret(
            privateKeyBase64URL: privateKeyBase64URL,
            peerPublicKeyBase64URL: peerPublicKeyBase64URL
        )
        var domainInput = Data(LanConstants.tunnelProofDomain.utf8)
        domainInput.append(shared)
        let domainKey = Data(SHA256.hash(data: domainInput))

        let message = Data("\(deviceID)\n\(clientPubKeyBase64URL)\n\(timestampMs)\n\(nonce)".utf8)
        let mac = HMAC<SHA256>.authenticationCode(for: message, using: SymmetricKey(data: domainKey))
        return Base64URL.encode(Data(mac))
    }

    public static func verifyTunnelProof(
        privateKeyBase64URL: String,
        peerPublicKeyBase64URL: String,
        deviceID: String,
        clientPubKeyBase64URL: String,
        timestampMs: Int64,
        nonce: String,
        proof: String
    ) -> Bool {
        guard let expected = try? computeTunnelProof(
            privateKeyBase64URL: privateKeyBase64URL,
            peerPublicKeyBase64URL: peerPublicKeyBase64URL,
            deviceID: deviceID,
            clientPubKeyBase64URL: clientPubKeyBase64URL,
            timestampMs: timestampMs,
            nonce: nonce
        ),
              let expectedBytes = Base64URL.decode(expected),
              let actualBytes = Base64URL.decode(proof),
              expectedBytes.count == 32,
              actualBytes.count == 32
        else {
            return false
        }
        var diff: UInt8 = 0
        for (a, b) in zip(expectedBytes, actualBytes) {
            diff |= a ^ b
        }
        return diff == 0
    }

    /// Generates a cryptographically random 24-character base64url nonce (18 random bytes, >=16 chars).
    public static func generateTunnelNonce() -> String {
        var bytes = Data(count: 18)
        let status = bytes.withUnsafeMutableBytes { ptr in
            SecRandomCopyBytes(kSecRandomDefault, 18, ptr.baseAddress!)
        }
        if status != errSecSuccess {
            var rng = SystemRandomNumberGenerator()
            bytes = Data((0..<18).map { _ in UInt8.random(in: 0...255, using: &rng) })
        }
        return Base64URL.encode(bytes)
    }

    // MARK: - Endpoint Formatting & Parsing

    public static func cleanHost(_ host: String) -> String {
        var trimmed = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("[") && trimmed.hasSuffix("]") {
            trimmed = String(trimmed.dropFirst().dropLast())
        }
        return trimmed
    }

    public static func formatEndpointHostPort(host: String, port: Int) -> String {
        let cleaned = cleanHost(host)
        return cleaned.contains(":") ? "[\(cleaned)]:\(port)" : "\(cleaned):\(port)"
    }

    public static func formatHTTPOrigin(host: String, port: Int) -> String {
        "http://\(formatEndpointHostPort(host: host, port: port))"
    }

    public static func formatWSMeshURL(host: String, port: Int, wsPath: String = "/mesh") -> String {
        let normalizedPath = wsPath.hasPrefix("/") ? wsPath : "/\(wsPath)"
        return "ws://\(formatEndpointHostPort(host: host, port: port))\(normalizedPath)"
    }

    /// Parses user-entered or URI endpoint strings (`192.168.1.42:17420`, `100.88.1.9`, `[fd7a::1]:17420`,
    /// `http://mac.local:17420`, `gpu.tailnet.ts.net:17420`) into a `LanEndpointSpec`.
    public static func parseEndpointString(
        _ raw: String,
        defaultPort: Int = LanConstants.defaultPort,
        kind: LanEndpointKind = .custom
    ) -> LanEndpointSpec? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://")
            || lower.hasPrefix("ws://") || lower.hasPrefix("wss://")
        {
            guard let components = URLComponents(string: trimmed),
                  let rawHost = components.host, !rawHost.isEmpty
            else { return nil }
            let host = cleanHost(rawHost)
            guard !host.isEmpty else { return nil }
            let port = components.port ?? defaultPort
            guard (1...65535).contains(port) else { return nil }
            return LanEndpointSpec(host: host, port: port, kind: inferKind(forHost: host, fallback: kind).rawValue)
        }

        // Strip trailing path if pasted without scheme
        if let slashIdx = trimmed.firstIndex(of: "/") {
            trimmed = String(trimmed[..<slashIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard !trimmed.isEmpty else { return nil }

        // Bracketed IPv6: [fd7a::1]:17420 or [fd7a::1]
        if trimmed.hasPrefix("[") {
            guard let closeIdx = trimmed.firstIndex(of: "]"),
                  closeIdx > trimmed.index(after: trimmed.startIndex)
            else { return nil }
            let host = String(trimmed[trimmed.index(after: trimmed.startIndex)..<closeIdx])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !host.isEmpty else { return nil }
            let rest = String(trimmed[trimmed.index(after: closeIdx)...])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if rest.isEmpty {
                return LanEndpointSpec(host: host, port: defaultPort, kind: inferKind(forHost: host, fallback: kind).rawValue)
            }
            guard rest.hasPrefix(":"),
                  let port = Int(rest.dropFirst()),
                  (1...65535).contains(port)
            else { return nil }
            return LanEndpointSpec(host: host, port: port, kind: inferKind(forHost: host, fallback: kind).rawValue)
        }

        // Bare IPv6 (more than one colon)
        if let firstColon = trimmed.firstIndex(of: ":"),
           let lastColon = trimmed.lastIndex(of: ":"),
           firstColon != lastColon
        {
            return LanEndpointSpec(host: trimmed, port: defaultPort, kind: inferKind(forHost: trimmed, fallback: kind).rawValue)
        }

        // IPv4 or hostname with optional :port
        if let colonIdx = trimmed.firstIndex(of: ":") {
            let host = String(trimmed[..<colonIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
            let portText = String(trimmed[trimmed.index(after: colonIdx)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !host.isEmpty, let port = Int(portText), (1...65535).contains(port) else {
                return nil
            }
            return LanEndpointSpec(host: host, port: port, kind: inferKind(forHost: host, fallback: kind).rawValue)
        }

        return LanEndpointSpec(host: trimmed, port: defaultPort, kind: inferKind(forHost: trimmed, fallback: kind).rawValue)
    }

    /// Lightweight IP/host classification so CGNAT `100.64.0.0/10` (Tailscale/EasyTier) or `.local`
    /// gets the right kind when parsed from an `aa-lan://v1` URI where `h=` doesn't carry per-entry kind.
    public static func inferKind(forHost host: String, fallback: LanEndpointKind) -> LanEndpointKind {
        if fallback == .custom { return .custom }
        let lower = cleanHost(host).lowercased()
        if lower.hasSuffix(".local") { return .mdns }
        if lower.hasSuffix(".ts.net") || isCGNATIPv4(lower) { return .vpn }
        return fallback
    }

    public static func isCGNATIPv4(_ host: String) -> Bool {
        let parts = host.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4, parts.allSatisfy({ (0...255).contains($0) }) else { return false }
        return parts[0] == 100 && (64...127).contains(parts[1])
    }

    // MARK: - `aa-lan://v1` Pairing URI

    public static func encodePairingURI(_ payload: LanPairingURIPayload) -> String {
        var components = URLComponents()
        components.scheme = "aa-lan"
        components.host = "v1"
        let encodedHosts = payload.endpoints.map { ep -> String in
            let cleaned = cleanHost(ep.host)
            let hostPart = cleaned.contains(":") ? "[\(cleaned)]" : cleaned
            return ep.port == payload.port ? hostPart : "\(hostPart):\(ep.port)"
        }.joined(separator: ",")

        var items: [URLQueryItem] = [
            URLQueryItem(name: "id", value: payload.deviceID),
            URLQueryItem(name: "pk", value: payload.e2ePublicKey),
            URLQueryItem(name: "p", value: String(payload.port)),
            URLQueryItem(name: "h", value: encodedHosts),
        ]
        if let name = payload.deviceName, !name.isEmpty {
            items.append(URLQueryItem(name: "n", value: name))
        }
        if let color = payload.deviceColor, !color.isEmpty {
            items.append(URLQueryItem(name: "c", value: color))
        }
        if let token = payload.pairToken, !token.isEmpty {
            items.append(URLQueryItem(name: "t", value: token))
        }
        components.queryItems = items
        return components.url?.absoluteString ?? ""
    }

    public static func parsePairingURI(_ raw: String) -> LanPairingURIPayload? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.lowercased().hasPrefix("aa-lan://"),
              let components = URLComponents(string: trimmed),
              components.host?.lowercased() == "v1"
        else { return nil }

        let query = Dictionary(
            (components.queryItems ?? []).compactMap { item -> (String, String)? in
                guard let value = item.value else { return nil }
                return (item.name, value)
            },
            uniquingKeysWith: { _, latest in latest }
        )

        let deviceID = query["id"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let e2ePublicKey = query["pk"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let portRaw = query["p"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hostsRaw = query["h"]?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let port = Int(portRaw.isEmpty ? String(LanConstants.defaultPort) : portRaw) ?? -1

        guard !deviceID.isEmpty,
              !e2ePublicKey.isEmpty,
              (1...65535).contains(port),
              (try? decodeBase64URL32Strict(e2ePublicKey, field: "pk")) != nil
        else { return nil }

        var endpoints: [LanEndpointSpec] = []
        var seen = Set<String>()
        for rawPart in hostsRaw.split(separator: ",") {
            let part = String(rawPart).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !part.isEmpty else { continue }
            let defaultKind: LanEndpointKind = part.lowercased().hasSuffix(".local") ? .mdns : .lan
            guard let parsed = parseEndpointString(part, defaultPort: port, kind: defaultKind) else {
                continue
            }
            let key = formatEndpointHostPort(host: parsed.host, port: parsed.port).lowercased()
            if seen.insert(key).inserted {
                endpoints.append(parsed)
            }
        }
        guard !endpoints.isEmpty else { return nil }

        let deviceName = query["n"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let deviceColor = query["c"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let pairToken = query["t"]?.trimmingCharacters(in: .whitespacesAndNewlines)

        return LanPairingURIPayload(
            version: 1,
            deviceID: deviceID,
            e2ePublicKey: e2ePublicKey,
            port: port,
            endpoints: endpoints,
            deviceName: deviceName?.isEmpty == false ? deviceName : nil,
            deviceColor: deviceColor?.isEmpty == false ? deviceColor : nil,
            pairToken: pairToken?.isEmpty == false ? pairToken : nil
        )
    }

    // MARK: - Endpoint Deduplication & Merging

    public static func dedupeEndpoints(_ endpoints: [LanEndpointSpec]) -> [LanEndpointSpec] {
        var result: [LanEndpointSpec] = []
        var seen = Set<String>()
        for ep in endpoints {
            let host = cleanHost(ep.host)
            guard !host.isEmpty, (1...65535).contains(ep.port) else { continue }
            let key = formatEndpointHostPort(host: host, port: ep.port).lowercased()
            guard seen.insert(key).inserted else { continue }
            result.append(LanEndpointSpec(
                host: host,
                port: ep.port,
                kind: ep.kind,
                label: ep.label,
                interfaceName: ep.interfaceName
            ))
        }
        return result
    }

    /// Merges freshly discovered endpoints from `/lan/hello` or `/lan/tunnel/open` with existing ones,
    /// always preserving user-entered `custom` endpoints and keeping the winning endpoint near the front.
    public static func mergeEndpoints(
        existing: [LanEndpointSpec],
        discovered: [LanEndpointSpec],
        winning: LanEndpointSpec?
    ) -> [LanEndpointSpec] {
        let custom = existing.filter { $0.kind == LanEndpointKind.custom.rawValue }
        var combined: [LanEndpointSpec] = []
        combined.append(contentsOf: custom)
        if let winning {
            combined.append(winning)
        }
        combined.append(contentsOf: discovered)
        combined.append(contentsOf: existing)
        return dedupeEndpoints(combined)
    }
}
