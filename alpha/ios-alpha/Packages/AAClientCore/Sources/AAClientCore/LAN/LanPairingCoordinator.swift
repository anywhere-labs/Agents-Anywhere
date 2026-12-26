// Client-side LAN pairing coordinator supporting BOTH:
//   1. Fast one-time `pair_token` QR / URI pairing (`aa-lan://v1?...&t=...`)
//   2. Full Commit-Reveal 8-character Crockford Base32 SAS manual approval (`IP:port` / Bonjour / token-less URI)
// Enforces Anti-Detour (`device_id` + `cloud_device_id`) before writing any local trust or LAN record.

import Foundation

public struct LanSASChallenge: Sendable, Hashable {
    public let pairingID: String
    public let endpoint: LanEndpointSpec
    public let hello: LanHelloPayload
    public let clientPub: String
    public let sasCode: String
    public let deviceKeyFingerprint: String
    public let expiresAt: String
    public let initialEndpoints: [LanEndpointSpec]
}

public enum LanPairingStartOutcome: Sendable, Hashable {
    /// Paired immediately via one-time QR `pair_token` and persisted to `TrustStore` + `LanDeviceStore`.
    case pairedImmediately(LanDirectDeviceRecord, winningEndpoint: LanEndpointSpec)
    /// Waiting for human SAS code confirmation on both devices.
    case awaitingSASConfirmation(LanSASChallenge)
}

public actor LanPairingCoordinator {
    private let http: LanHTTPClient
    private let prober: LanEndpointProber
    private let identity: ClientIdentityStore
    private let trust: TrustStore
    private let lanStore: LanDeviceStore
    private let clock: any ClockService

    public init(
        transport: any LanHTTPTransport,
        clock: any ClockService,
        identity: ClientIdentityStore,
        trust: TrustStore,
        lanStore: LanDeviceStore
    ) {
        let http = LanHTTPClient(transport: transport, clock: clock)
        self.http = http
        self.prober = LanEndpointProber(client: http)
        self.identity = identity
        self.trust = trust
        self.lanStore = lanStore
        self.clock = clock
    }

    public init(
        httpService: any HttpService,
        clock: any ClockService,
        identity: ClientIdentityStore,
        trust: TrustStore,
        lanStore: LanDeviceStore
    ) {
        self.init(
            transport: HttpServiceLanHTTPTransport(httpService: httpService, clock: clock),
            clock: clock,
            identity: identity,
            trust: trust,
            lanStore: lanStore
        )
    }

    private static func durationMs(_ duration: Duration) -> Int64 {
        let comps = duration.components
        return max(0, comps.seconds * 1_000 + comps.attoseconds / 1_000_000_000_000_000)
    }

    /// Starts pairing from either an `aa-lan://v1?...` URI or one or more manual/Bonjour endpoints.
    public func startPairing(
        uri: String? = nil,
        manualEndpoints: [LanEndpointSpec] = [],
        clientLabel: String,
        existingFirstLevelDeviceIDs: Set<String>,
        pollInterval: Duration = .milliseconds(800),
        timeout: Duration = .seconds(120)
    ) async throws -> LanPairingStartOutcome {
        var candidates: [LanEndpointSpec] = []
        var expectedDeviceID: String?
        var expectedE2EPub: String?
        var pairToken: String?

        if let rawURI = uri?.trimmingCharacters(in: .whitespacesAndNewlines), !rawURI.isEmpty {
            guard let parsed = LanCrypto.parsePairingURI(rawURI) else {
                throw LanError(.invalidPairingURI, "无法识别该配对链接，请确认是完整的 aa-lan://v1 链接。")
            }
            candidates.append(contentsOf: parsed.endpoints)
            expectedDeviceID = parsed.deviceID
            expectedE2EPub = parsed.e2ePublicKey
            pairToken = parsed.pairToken
        }
        candidates.append(contentsOf: manualEndpoints)
        candidates = LanCrypto.dedupeEndpoints(candidates)
        guard !candidates.isEmpty else {
            throw LanError(.invalidEndpoints, "请输入有效的网络地址（例如 192.168.1.42:17420 或 100.64.0.8:17420）。")
        }

        // Step 1: Happy Eyeballs probe with strict fingerprint verification.
        let probeResult = await prober.probe(
            endpoints: candidates,
            options: LanProbeOptions(
                expectedDeviceID: expectedDeviceID,
                expectedE2EPublicKey: expectedE2EPub
            )
        )
        let match: LanProbeMatch
        switch probeResult {
        case .matched(let found):
            match = found
        case .failed(let code, let message, _):
            throw LanError(code, message)
        }

        // Step 2: Strict Anti-Detour check (`device_id` & opaque `cloud_device_id`).
        if case .blockedAlreadyInList = LanAntiDetour.checkCanAdd(
            deviceID: match.hello.deviceID,
            cloudDeviceID: match.hello.cloudDeviceID,
            existingKnownIDs: existingFirstLevelDeviceIDs
        ) {
            throw LanError(
                .deviceAlreadyInList,
                "「\(match.hello.deviceName)」已在当前设备列表中，无需重复添加。"
            )
        }

        let clientPub = try identity.publicKey()
        let pairingID = SASProtocol.generatePairingID()
        let label = String(clientLabel.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))
        let safeLabel = label.isEmpty ? "iOS" : label

        // Step 3A: Fast one-time QR pair_token path.
        if let pairToken, !pairToken.isEmpty {
            let resp = try await http.pairStart(
                endpoint: match.endpoint,
                pairingID: pairingID,
                clientPub: clientPub,
                clientLabel: safeLabel,
                platform: "ios",
                commit: nil,
                pairToken: pairToken
            )
            guard resp.status == "approved" else {
                throw LanError(.invalidPairToken, "本地配对未获批准（状态：\(resp.status)）。")
            }
            let record = try persistPairedHost(
                hello: match.hello,
                winningEndpoint: match.endpoint,
                initialCandidates: candidates
            )
            return .pairedImmediately(record, winningEndpoint: match.endpoint)
        }

        // Step 3B: Full Commit-Reveal 8-char SAS pairing ceremony.
        let nonceC = SASProtocol.generateNonce()
        let nonceCB64 = Base64URL.encode(nonceC)
        let commit = try SASProtocol.computeCommit(
            deviceID: match.hello.deviceID,
            pairingID: pairingID,
            clientPub: try LanCrypto.decodeBase64URL32Strict(clientPub, field: "client_pub"),
            nonceC: nonceC
        )

        let started = try await http.pairStart(
            endpoint: match.endpoint,
            pairingID: pairingID,
            clientPub: clientPub,
            clientLabel: safeLabel,
            platform: "ios",
            commit: commit,
            pairToken: nil
        )
        guard started.deviceID == match.hello.deviceID else {
            throw LanError(.deviceIDMismatch, "目标设备身份发生变化，已取消配对。")
        }

        let timeoutMs = Self.durationMs(timeout)
        let pollIntervalMs = Self.durationMs(pollInterval)
        let deadlineMs = clock.monotonicMs() + timeoutMs
        var status = started.status
        var dPub: String?
        var nonceD: String?
        var expiresAt = started.expiresAt

        while status == "awaiting_allow" {
            if clock.monotonicMs() >= deadlineMs {
                throw PairingError(.pairingExpired, "等待电脑端允许配对超时，请在电脑上确认后重试。")
            }
            try await clock.sleep(ms: pollIntervalMs)
            let polled = try await http.pairStatus(endpoint: match.endpoint, pairingID: pairingID)
            status = polled.status
            dPub = polled.dPub
            nonceD = polled.nonceD
            expiresAt = polled.expiresAt
        }

        switch status {
        case "pending_reveal":
            break
        case "rejected":
            throw PairingError(.pairingRejected, "电脑端已拒绝此次配对请求。")
        case "expired":
            throw PairingError(.pairingExpired, "配对请求已过期，请重新发起。")
        case "invalidated":
            throw PairingError(.pairingInvalidated, "配对会话已失效，请重新发起。")
        default:
            throw PairingError(.invalidPairingCode, "配对状态异常：\(status)")
        }

        guard let devicePub = dPub, !devicePub.isEmpty,
              let deviceNonce = nonceD, !deviceNonce.isEmpty
        else {
            throw PairingError(.invalidPairingCode, "目标设备未返回有效的加密核对信息。")
        }
        guard devicePub == match.hello.e2ePublicKey else {
            throw LanError(.e2ePublicKeyMismatch, "目标设备身份校验不一致，已中止配对。")
        }

        let revealed = try await http.pairReveal(
            endpoint: match.endpoint,
            pairingID: pairingID,
            nonceC: nonceCB64
        )
        guard revealed.status == "awaiting_approval" || revealed.status == "approved" else {
            throw PairingError(.pairingInvalidated, "配对确认阶段状态异常：\(revealed.status)")
        }

        let sasCode = try SASProtocol.computeCode(
            deviceID: match.hello.deviceID,
            pairingID: pairingID,
            clientPubBase64URL: clientPub,
            devicePubBase64URL: devicePub,
            nonceCBase64URL: nonceCB64,
            nonceDBase64URL: deviceNonce
        )
        let fingerprint = try SASProtocol.formatKeyFingerprint(devicePub)

        return .awaitingSASConfirmation(LanSASChallenge(
            pairingID: pairingID,
            endpoint: match.endpoint,
            hello: match.hello,
            clientPub: clientPub,
            sasCode: sasCode,
            deviceKeyFingerprint: fingerprint,
            expiresAt: revealed.expiresAt.isEmpty ? expiresAt : revealed.expiresAt,
            initialEndpoints: candidates
        ))
    }

    /// Waits for host-side approval after the human visually verifies `challenge.sasCode`,
    /// then pins `DeviceTrustRecord` and persists `LanDirectDeviceRecord`.
    public func confirmSASAndPersist(
        _ challenge: LanSASChallenge,
        pollInterval: Duration = .milliseconds(800),
        timeout: Duration = .seconds(120)
    ) async throws -> LanDirectDeviceRecord {
        let timeoutMs = Self.durationMs(timeout)
        let pollIntervalMs = Self.durationMs(pollInterval)
        let deadlineMs = clock.monotonicMs() + timeoutMs
        while true {
            let polled = try await http.pairStatus(
                endpoint: challenge.endpoint,
                pairingID: challenge.pairingID
            )
            switch polled.status {
            case "approved":
                return try persistPairedHost(
                    hello: challenge.hello,
                    winningEndpoint: challenge.endpoint,
                    initialCandidates: challenge.initialEndpoints
                )
            case "awaiting_approval", "pending_reveal", "awaiting_allow":
                if clock.monotonicMs() >= deadlineMs {
                    throw PairingError(.pairingExpired, "等待电脑端最终确认超时，请重试。")
                }
                try await clock.sleep(ms: pollIntervalMs)
            case "rejected":
                throw PairingError(.pairingRejected, "电脑端已拒绝此次配对请求。")
            case "expired":
                throw PairingError(.pairingExpired, "配对请求已过期，请重新发起。")
            case "invalidated":
                throw PairingError(.pairingInvalidated, "配对会话已失效，请重新发起。")
            default:
                throw PairingError(.invalidPairingCode, "配对状态异常：\(polled.status)")
            }
        }
    }

    private func persistPairedHost(
        hello: LanHelloPayload,
        winningEndpoint: LanEndpointSpec,
        initialCandidates: [LanEndpointSpec]
    ) throws -> LanDirectDeviceRecord {
        let nowISO = clock.nowISO8601()
        let mergedEndpoints = LanCrypto.mergeEndpoints(
            existing: initialCandidates,
            discovered: hello.endpoints,
            winning: winningEndpoint
        )
        let trustRecord = DeviceTrustRecord(
            deviceID: hello.deviceID,
            devicePub: hello.e2ePublicKey,
            requireE2EE: true,
            trustTier: .verifiedApp,
            pairedAt: nowISO,
            deviceNameHint: hello.deviceName
        )
        // If re-pairing a LAN device that previously had an older key after reset, remove stale pin first
        // only if user explicitly initiated a fresh pairing ceremony.
        if let existing = trust.record(for: hello.deviceID), existing.devicePub != hello.e2ePublicKey {
            try trust.remove(deviceID: hello.deviceID)
        }
        try trust.pin(trustRecord)

        let record = LanDirectDeviceRecord(
            deviceID: hello.deviceID,
            cloudDeviceID: hello.cloudDeviceID,
            name: hello.deviceName,
            color: hello.deviceColor,
            platform: hello.platform,
            e2ePublicKey: hello.e2ePublicKey,
            endpoints: mergedEndpoints,
            lastGoodEndpoint: LanCrypto.formatEndpointHostPort(host: winningEndpoint.host, port: winningEndpoint.port),
            pinnedEndpoint: nil,
            addedAt: nowISO,
            lastConnectedAt: nowISO
        )
        try lanStore.upsert(record)
        return record
    }
}
