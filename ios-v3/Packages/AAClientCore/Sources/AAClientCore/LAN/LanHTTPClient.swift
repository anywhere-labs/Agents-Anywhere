// Direct LAN/VPN HTTP JSON client (`/lan/hello`, `/lan/pair/*`, `/lan/tunnel/open`)
// with proxy-bypassing `URLSession` transport and automatic `timestamp_skew` clock calibration.

import Foundation

public struct LanHTTPResponse: Sendable {
    public let statusCode: Int
    public let data: Data
    public let latencyMs: Int

    public init(statusCode: Int, data: Data, latencyMs: Int) {
        self.statusCode = statusCode
        self.data = data
        self.latencyMs = latencyMs
    }
}

public protocol LanHTTPTransport: Sendable {
    func send(
        host: String,
        port: Int,
        method: String,
        path: String,
        body: Data?,
        timeoutMs: Int
    ) async throws -> LanHTTPResponse
}

/// Direct-dial `URLSession` transport for LAN/VPN HTTP calls.
/// Sets `connectionProxyDictionary = [:]` so system HTTP/SOCKS proxies configured for internet traffic
/// never hijack local LAN or Tailscale/WireGuard VPN endpoints.
public final class URLSessionLanHTTPTransport: LanHTTPTransport, @unchecked Sendable {
    private let session: URLSession

    public init() {
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        #if os(iOS) || os(macOS) || os(tvOS) || os(visionOS)
        config.connectionProxyDictionary = [:]
        #endif
        self.session = URLSession(configuration: config)
    }

    public func send(
        host: String,
        port: Int,
        method: String,
        path: String,
        body: Data?,
        timeoutMs: Int
    ) async throws -> LanHTTPResponse {
        let normalizedPath = path.hasPrefix("/") ? path : "/\(path)"
        let urlString = "\(LanCrypto.formatHTTPOrigin(host: host, port: port))\(normalizedPath)"
        guard let url = URL(string: urlString) else {
            throw LanError(.invalidEndpoints, "无效的内网地址：\(urlString)")
        }

        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = max(0.3, Double(timeoutMs) / 1000.0)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        }

        let started = ContinuousClock.now
        let (data, response) = try await session.data(for: request)
        let elapsed = started.duration(to: .now)
        let latencyMs = max(0, Int(elapsed.components.seconds * 1000 + elapsed.components.attoseconds / 1_000_000_000_000_000))
        guard let http = response as? HTTPURLResponse else {
            throw LanError(.httpError, "收到无效的 HTTP 响应")
        }
        return LanHTTPResponse(statusCode: http.statusCode, data: data, latencyMs: latencyMs)
    }
}

// MARK: - Wire Payloads

public struct LanPairStartResponse: Codable, Sendable, Hashable {
    public let pairingID: String
    public let deviceID: String
    public let e2ePublicKey: String?
    public let status: String
    public let expiresAt: String

    enum CodingKeys: String, CodingKey {
        case pairingID = "pairing_id"
        case deviceID = "device_id"
        case e2ePublicKey = "e2e_public_key"
        case status
        case expiresAt = "expires_at"
    }
}

public struct LanPairStatusResponse: Codable, Sendable, Hashable {
    public let pairingID: String
    public let deviceID: String
    public let status: String
    public let expiresAt: String
    public let dPub: String?
    public let nonceD: String?

    enum CodingKeys: String, CodingKey {
        case pairingID = "pairing_id"
        case deviceID = "device_id"
        case status
        case expiresAt = "expires_at"
        case dPub = "d_pub"
        case nonceD = "nonce_d"
    }
}

public struct LanTunnelOpenResponse: Codable, Sendable, Hashable {
    public let tunnelID: String
    public let credential: String
    public let deviceID: String
    public let e2ePublicKey: String
    public let wsPath: String?
    public let expiresAt: String
    public let endpoints: [LanEndpointSpec]?

    enum CodingKeys: String, CodingKey {
        case tunnelID = "tunnel_id"
        case credential
        case deviceID = "device_id"
        case e2ePublicKey = "e2e_public_key"
        case wsPath = "ws_path"
        case expiresAt = "expires_at"
        case endpoints
    }
}

private struct LanHTTPErrorEnvelope: Decodable {
    let error: String?
    let message: String?
    let serverTimeMs: Int64?

    enum CodingKeys: String, CodingKey {
        case error
        case message
        case serverTimeMs = "server_time_ms"
    }
}

/// Typed client for all `LanGateway` HTTP endpoints (Spec §5).
public struct LanHTTPClient: Sendable {
    public let transport: any LanHTTPTransport

    public init(transport: any LanHTTPTransport = URLSessionLanHTTPTransport()) {
        self.transport = transport
    }

    public func fetchHello(
        endpoint: LanEndpointSpec,
        timeoutMs: Int = LanConstants.defaultProbeTimeoutMs
    ) async throws -> (hello: LanHelloPayload, latencyMs: Int) {
        let res = try await transport.send(
            host: endpoint.host,
            port: endpoint.port,
            method: "GET",
            path: "/lan/hello",
            body: nil,
            timeoutMs: timeoutMs
        )
        guard res.statusCode == 200 else {
            throw decodeError(status: res.statusCode, data: res.data)
        }
        guard let hello = try? JSONDecoder().decode(LanHelloPayload.self, from: res.data),
              hello.protocolVersion == LanConstants.protocolVersion,
              !hello.deviceID.isEmpty,
              !hello.e2ePublicKey.isEmpty
        else {
            throw LanError(.invalidHello, "内网设备返回的握手信息格式无效")
        }
        return (hello, res.latencyMs)
    }

    public func pairStart(
        endpoint: LanEndpointSpec,
        pairingID: String,
        clientPub: String,
        clientLabel: String,
        platform: String = "ios",
        commit: String?,
        pairToken: String?,
        timeoutMs: Int = 8_000
    ) async throws -> LanPairStartResponse {
        struct Body: Encodable {
            let pairing_id: String
            let client_pub: String
            let client_label: String
            let platform: String
            let commit: String?
            let pair_token: String?
        }
        let body = try JSONEncoder().encode(Body(
            pairing_id: pairingID,
            client_pub: clientPub,
            client_label: clientLabel,
            platform: platform,
            commit: commit,
            pair_token: pairToken
        ))
        let res = try await transport.send(
            host: endpoint.host,
            port: endpoint.port,
            method: "POST",
            path: "/lan/pair/start",
            body: body,
            timeoutMs: timeoutMs
        )
        guard res.statusCode == 200 else {
            throw decodeError(status: res.statusCode, data: res.data)
        }
        return try JSONDecoder().decode(LanPairStartResponse.self, from: res.data)
    }

    public func pairStatus(
        endpoint: LanEndpointSpec,
        pairingID: String,
        timeoutMs: Int = 6_000
    ) async throws -> LanPairStatusResponse {
        struct Body: Encodable { let pairing_id: String }
        let body = try JSONEncoder().encode(Body(pairing_id: pairingID))
        let res = try await transport.send(
            host: endpoint.host,
            port: endpoint.port,
            method: "POST",
            path: "/lan/pair/status",
            body: body,
            timeoutMs: timeoutMs
        )
        guard res.statusCode == 200 else {
            throw decodeError(status: res.statusCode, data: res.data)
        }
        return try JSONDecoder().decode(LanPairStatusResponse.self, from: res.data)
    }

    public func pairReveal(
        endpoint: LanEndpointSpec,
        pairingID: String,
        nonceC: String,
        timeoutMs: Int = 6_000
    ) async throws -> LanPairStatusResponse {
        struct Body: Encodable {
            let pairing_id: String
            let nonce_c: String
        }
        let body = try JSONEncoder().encode(Body(pairing_id: pairingID, nonce_c: nonceC))
        let res = try await transport.send(
            host: endpoint.host,
            port: endpoint.port,
            method: "POST",
            path: "/lan/pair/reveal",
            body: body,
            timeoutMs: timeoutMs
        )
        guard res.statusCode == 200 else {
            throw decodeError(status: res.statusCode, data: res.data)
        }
        return try JSONDecoder().decode(LanPairStatusResponse.self, from: res.data)
    }

    /// Calls `POST /lan/tunnel/open` with X25519 + HMAC-SHA256 proof.
    /// If the host responds with HTTP 401 `timestamp_skew` + `server_time_ms`, automatically
    /// calibrates `clockOffsetMs` and retries once with a fresh nonce (Spec §5.3).
    public func openTunnel(
        endpoint: LanEndpointSpec,
        deviceID: String,
        hostE2EPublicKey: String,
        clientPrivateKey: String,
        clientPublicKey: String,
        initialClockOffsetMs: Int64 = 0,
        nowMsProvider: @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000.0) },
        timeoutMs: Int = 8_000
    ) async throws -> (response: LanTunnelOpenResponse, updatedClockOffsetMs: Int64) {
        var clockOffsetMs = initialClockOffsetMs

        for attempt in 0..<2 {
            let nowMs = nowMsProvider()
            let timestampMs = nowMs + clockOffsetMs
            let nonce = LanCrypto.generateTunnelNonce()
            let proof = try LanCrypto.computeTunnelProof(
                privateKeyBase64URL: clientPrivateKey,
                peerPublicKeyBase64URL: hostE2EPublicKey,
                deviceID: deviceID,
                clientPubKeyBase64URL: clientPublicKey,
                timestampMs: timestampMs,
                nonce: nonce
            )
            struct Body: Encodable {
                let client_pub: String
                let timestamp_ms: Int64
                let nonce: String
                let proof: String
            }
            let body = try JSONEncoder().encode(Body(
                client_pub: clientPublicKey,
                timestamp_ms: timestampMs,
                nonce: nonce,
                proof: proof
            ))
            let res = try await transport.send(
                host: endpoint.host,
                port: endpoint.port,
                method: "POST",
                path: "/lan/tunnel/open",
                body: body,
                timeoutMs: timeoutMs
            )
            if res.statusCode == 200 {
                let decoded = try JSONDecoder().decode(LanTunnelOpenResponse.self, from: res.data)
                guard decoded.credential.hasPrefix("mtun_e2e.") else {
                    throw PairingError(.e2eRequiredLocally, "内网主机未返回端到端加密隧道凭证，已拒绝连接。")
                }
                guard decoded.deviceID == deviceID, decoded.e2ePublicKey == hostE2EPublicKey else {
                    throw LanError(.e2ePublicKeyMismatch, "内网主机的身份密钥与已配对记录不一致，已拒绝连接。")
                }
                return (decoded, clockOffsetMs)
            }

            let err = decodeError(status: res.statusCode, data: res.data)
            if attempt == 0,
               let lanErr = err as? LanError,
               lanErr.code == .timestampSkew,
               let serverTimeMs = lanErr.serverTimeMs
            {
                clockOffsetMs = serverTimeMs - nowMsProvider()
                continue
            }
            throw err
        }

        throw LanError(.httpError, "无法建立内网加密隧道")
    }

    private func decodeError(status: Int, data: Data) -> Error {
        let envelope = try? JSONDecoder().decode(LanHTTPErrorEnvelope.self, from: data)
        let codeStr = envelope?.error ?? ""
        let rawMessage = envelope?.message?.trimmingCharacters(in: .whitespacesAndNewlines)

        switch codeStr {
        case "invalid_pair_token":
            return LanError(.invalidPairToken, "配对二维码已过期或已被使用，请在电脑上刷新后重新扫描。", httpStatus: status)
        case "client_not_paired":
            return LanError(.clientNotPaired, "此设备尚未配对或访问权限已被移除，请重新配对。", httpStatus: status)
        case "timestamp_skew":
            return LanError(
                .timestampSkew,
                "设备时间偏差超过 5 分钟",
                serverTimeMs: envelope?.serverTimeMs,
                httpStatus: status
            )
        case "nonce_replayed":
            return LanError(.nonceReplayed, "认证请求已过期，请重试。", httpStatus: status)
        case "invalid_proof":
            return LanError(.invalidProof, "加密身份验证未通过，请确认目标设备是否正确。", httpStatus: status)
        case "pairing_rejected":
            return PairingError(.pairingRejected, "电脑端已拒绝此次配对请求。")
        case "pairing_expired":
            return PairingError(.pairingExpired, "配对请求已过期，请重新发起。")
        case "pairing_invalidated":
            return PairingError(.pairingInvalidated, "配对会话已失效，请重新发起。")
        case "pairing_rate_limited":
            return PairingError(.pairingRateLimited, "配对请求过于频繁，请稍后再试。")
        default:
            let fallback = (rawMessage?.isEmpty == false ? rawMessage! : "内网设备请求失败（HTTP \(status)）")
            return LanError(.httpError, fallback, serverTimeMs: envelope?.serverTimeMs, httpStatus: status)
        }
    }
}
