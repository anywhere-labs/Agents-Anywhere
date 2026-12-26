// Single-device multi-endpoint Happy Eyeballs prober (`docs/v3/lan-mode-spec.md` §4).
//
// Algorithm:
//   1. If `pinnedEndpoint` is set, probes ONLY that endpoint.
//   2. Otherwise orders `[lastGoodEndpoint?, ...endpoints]` (deduped, capped at 8).
//   3. Probes candidate[0] immediately (`GET /lan/hello`, timeout 2500ms).
//   4. If candidate[0] fails early OR does not succeed within `staggerMs` (250ms), launches all
//      remaining candidates concurrently and picks the FIRST verified match, cancelling the rest.
//   5. Every HTTP 200 MUST pass strict `protocol_version == 1`, `expectedDeviceID`, and
//      `expectedE2EPublicKey` checks to prevent connecting to a wrong host after IP reassignment.

import Foundation

public struct LanProbeOptions: Sendable {
    public var lastGoodEndpoint: String?
    public var pinnedEndpoint: String?
    public var expectedDeviceID: String?
    public var expectedE2EPublicKey: String?
    public var timeoutMs: Int
    public var staggerMs: Int

    public init(
        lastGoodEndpoint: String? = nil,
        pinnedEndpoint: String? = nil,
        expectedDeviceID: String? = nil,
        expectedE2EPublicKey: String? = nil,
        timeoutMs: Int = LanConstants.defaultProbeTimeoutMs,
        staggerMs: Int = LanConstants.happyEyeballsStaggerMs
    ) {
        self.lastGoodEndpoint = lastGoodEndpoint
        self.pinnedEndpoint = pinnedEndpoint
        self.expectedDeviceID = expectedDeviceID
        self.expectedE2EPublicKey = expectedE2EPublicKey
        self.timeoutMs = timeoutMs
        self.staggerMs = staggerMs
    }
}

public struct LanProbeMatch: Sendable, Hashable {
    public let endpoint: LanEndpointSpec
    public let endpointKey: String
    public let hello: LanHelloPayload
    public let latencyMs: Int

    public init(endpoint: LanEndpointSpec, endpointKey: String, hello: LanHelloPayload, latencyMs: Int) {
        self.endpoint = endpoint
        self.endpointKey = endpointKey
        self.hello = hello
        self.latencyMs = latencyMs
    }
}

public enum LanProbeResult: Sendable, Hashable {
    case matched(LanProbeMatch)
    case failed(code: LanErrorCode, message: String, mismatchDetected: Bool)
}

public struct LanEndpointProber: Sendable {
    public let client: LanHTTPClient

    public init(client: LanHTTPClient) {
        self.client = client
    }

    public init(transport: any LanHTTPTransport, clock: any ClockService) {
        self.client = LanHTTPClient(transport: transport, clock: clock)
    }

    /// Builds the ordered, deduped candidate list for probing (exposed for direct unit testing).
    public static func orderedCandidates(
        endpoints: [LanEndpointSpec],
        lastGoodEndpoint: String?,
        pinnedEndpoint: String?
    ) -> [LanEndpointSpec] {
        if let pinned = pinnedEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines), !pinned.isEmpty {
            let lower = pinned.lowercased()
            if let found = endpoints.first(where: {
                LanCrypto.formatEndpointHostPort(host: $0.host, port: $0.port).lowercased() == lower
            }) {
                return [found]
            }
            if let parsed = LanCrypto.parseEndpointString(pinned, defaultPort: LanConstants.defaultPort, kind: .custom) {
                return [parsed]
            }
            return []
        }

        var ordered: [LanEndpointSpec] = []
        if let lastGood = lastGoodEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines), !lastGood.isEmpty {
            let lower = lastGood.lowercased()
            if let hit = endpoints.first(where: {
                LanCrypto.formatEndpointHostPort(host: $0.host, port: $0.port).lowercased() == lower
            }) {
                ordered.append(hit)
            } else if let parsed = LanCrypto.parseEndpointString(lastGood, defaultPort: LanConstants.defaultPort, kind: .lan) {
                ordered.append(parsed)
            }
        }
        ordered.append(contentsOf: endpoints)
        return Array(LanCrypto.dedupeEndpoints(ordered).prefix(LanConstants.maxParallelProbes))
    }

    public func probe(
        endpoints: [LanEndpointSpec],
        options: LanProbeOptions = LanProbeOptions()
    ) async -> LanProbeResult {
        let candidates = Self.orderedCandidates(
            endpoints: endpoints,
            lastGoodEndpoint: options.lastGoodEndpoint,
            pinnedEndpoint: options.pinnedEndpoint
        )
        guard !candidates.isEmpty else {
            return .failed(code: .invalidEndpoints, message: "没有可用的内网候选地址", mismatchDetected: false)
        }

        enum ProbeEvent: Sendable {
            case endpointResult(index: Int, outcome: SingleOutcome)
            case staggerExpired
        }

        enum SingleOutcome: Sendable {
            case success(LanProbeMatch)
            case failure(code: LanErrorCode, message: String, mismatch: Bool)
        }

        let probeClient = self.client

        @Sendable func probeSingle(_ ep: LanEndpointSpec) async -> SingleOutcome {
            do {
                let (hello, latencyMs) = try await probeClient.fetchHello(endpoint: ep, timeoutMs: options.timeoutMs)
                if let expectedID = options.expectedDeviceID, !expectedID.isEmpty, hello.deviceID != expectedID {
                    return .failure(code: .deviceIDMismatch, message: "目标地址对应另一台设备，已跳过。", mismatch: true)
                }
                if let expectedPub = options.expectedE2EPublicKey, !expectedPub.isEmpty, hello.e2ePublicKey != expectedPub {
                    return .failure(code: .e2ePublicKeyMismatch, message: "目标设备的加密身份与记录不一致，已跳过。", mismatch: true)
                }
                return .success(LanProbeMatch(
                    endpoint: ep,
                    endpointKey: LanCrypto.formatEndpointHostPort(host: ep.host, port: ep.port),
                    hello: hello,
                    latencyMs: latencyMs
                ))
            } catch let lanErr as LanError {
                let mismatch = (lanErr.code == .deviceIDMismatch || lanErr.code == .e2ePublicKeyMismatch)
                return .failure(code: lanErr.code, message: lanErr.message, mismatch: mismatch)
            } catch {
                return .failure(code: .unreachable, message: error.localizedDescription, mismatch: false)
            }
        }

        return await withTaskGroup(of: ProbeEvent.self) { group in
            var remainingProbes = candidates.count
            var launchedRest = (candidates.count <= 1)
            var lastCode: LanErrorCode = .unreachable
            var lastMessage = "无法连接到这台电脑，请确认两台设备在同一网络下（如同一 Wi-Fi 或 Tailscale 内网）。"
            var mismatchDetected = false

            // Launch primary candidate immediately.
            let primary = candidates[0]
            group.addTask {
                .endpointResult(index: 0, outcome: await probeSingle(primary))
            }

            if candidates.count > 1 {
                let stagger = max(0, options.staggerMs)
                group.addTask {
                    try? await Task.sleep(for: .milliseconds(stagger))
                    return .staggerExpired
                }
            }

            func launchRemainingCandidates() {
                guard !launchedRest else { return }
                launchedRest = true
                for idx in 1..<candidates.count {
                    let ep = candidates[idx]
                    group.addTask {
                        .endpointResult(index: idx, outcome: await probeSingle(ep))
                    }
                }
            }

            while let event = await group.next() {
                switch event {
                case .staggerExpired:
                    launchRemainingCandidates()

                case .endpointResult(_, let outcome):
                    switch outcome {
                    case .success(let match):
                        group.cancelAll()
                        return .matched(match)

                    case .failure(let code, let message, let mismatch):
                        remainingProbes -= 1
                        if mismatch {
                            mismatchDetected = true
                            lastCode = code
                            lastMessage = message
                        } else if !mismatchDetected {
                            lastCode = code
                            lastMessage = message
                        }
                        if !launchedRest {
                            launchRemainingCandidates()
                        }
                        if remainingProbes <= 0 {
                            group.cancelAll()
                            return .failed(code: lastCode, message: lastMessage, mismatchDetected: mismatchDetected)
                        }
                    }
                }
            }

            return .failed(code: lastCode, message: lastMessage, mismatchDetected: mismatchDetected)
        }
    }
}
