import Foundation
import MeshCall
import Testing
@testable import AAClientCore

private struct TelemetrySSOTContractFile: Decodable {
    struct AgentVector: Decodable {
        let input: String
        let expected: String
    }

    struct ErrorVector: Decodable {
        let input: String
        let expected: String
    }

    struct LatencyVector: Decodable {
        let ms: Int
        let expected: String
    }

    struct TurnVector: Decodable {
        let turns: Int
        let expected: String
    }

    struct EnvVector: Decodable {
        let env: [String: String]
        let expected_disabled: Bool
    }

    struct Vectors: Decodable {
        let agent_id_normalization: [AgentVector]
        let error_code_normalization: [ErrorVector]
        let latency_buckets: [LatencyVector]
        let turn_buckets: [TurnVector]
        let env_opt_out: [EnvVector]
    }

    struct EventSpec: Decodable {
        let allowed_dims: [String: JSONValue]
    }

    let version: Int
    let endpoint_path: String
    let batch_request_fields: [String]
    let event_item_fields: [String]
    let default_enabled: Bool
    let max_events_per_batch: Int
    let max_count_per_event: Int
    let builtin_agent_ids: [String]
    let fallback_agent_id: String
    let error_codes: [String]
    let fallback_error_code: String
    let forbidden_fields: [String]
    let events: [String: EventSpec]
    let vectors: Vectors
}

private final class MockTelemetryTransport: TelemetryHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var capturedRequests: [URLRequest] = []
    private var handler: @Sendable (URLRequest) async throws -> (Data, URLResponse)

    init(
        statusCode: Int = 200,
        errorToThrow: Error? = nil
    ) {
        self.handler = { request in
            if let errorToThrow {
                throw errorToThrow
            }
            let response = HTTPURLResponse(
                url: request.url ?? URL(string: "https://example.invalid/telemetry/batch")!,
                statusCode: statusCode,
                httpVersion: "HTTP/1.1",
                headerFields: nil
            )!
            return (Data("{\"ok\":true,\"accepted\":1,\"dropped\":0,\"bucket_date\":\"2026-12-19\"}".utf8), response)
        }
    }

    var requests: [URLRequest] {
        lock.withLock { capturedRequests }
    }

    func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        lock.withLock { capturedRequests.append(request) }
        return try await handler(request)
    }
}

private final class MutableClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ date: Date) {
        self.current = date
    }

    var now: Date {
        get { lock.withLock { current } }
        set { lock.withLock { current = newValue } }
    }
}

private func contractRootURL() -> URL {
    // Tests/AAClientCoreTests/TelemetryReporterTests.swift -> alpha/ or repo root (5 levels up)
    URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent() // AAClientCoreTests
        .deletingLastPathComponent() // Tests
        .deletingLastPathComponent() // AAClientCore
        .deletingLastPathComponent() // Packages
        .deletingLastPathComponent() // ios-alpha / ios-v3
        .deletingLastPathComponent() // alpha / repo root
}

private func makeIsolatedTelemetryConfig() -> (LocalConfigService, InMemoryKvStorage) {
    let storage = InMemoryKvStorage()
    let config = LocalConfigService(storage: storage)
    config.hydrateSync()
    return (config, storage)
}

private func isoDate(_ raw: String) -> Date {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f.date(from: raw)!
}

@Suite("TelemetryReporter & SSOT Contract")
struct TelemetryReporterTests {
    @Test("All SSOT vectors and allowlists match contracts/aa-v3/telemetry.json 1:1")
    func ssotVectorsMatchContract() throws {
        let url = contractRootURL().appendingPathComponent("contracts/aa-v3/telemetry.json")
        let data = try Data(contentsOf: url)
        let contract = try JSONDecoder().decode(TelemetrySSOTContractFile.self, from: data)

        #expect(TelemetryContract.schemaVersion == contract.version)
        #expect(TelemetryContract.endpointPath == contract.endpoint_path)
        #expect(TelemetryContract.defaultEnabled == contract.default_enabled)
        #expect(TelemetryContract.maxEventsPerBatch == contract.max_events_per_batch)
        #expect(TelemetryContract.maxCountPerEvent == contract.max_count_per_event)
        #expect(TelemetryContract.builtinAgentIDs == Set(contract.builtin_agent_ids))
        #expect(TelemetryContract.fallbackAgentID == contract.fallback_agent_id)
        #expect(TelemetryContract.errorCodes == Set(contract.error_codes))
        #expect(TelemetryContract.fallbackErrorCode == contract.fallback_error_code)
        #expect(TelemetryContract.forbiddenFields == Set(contract.forbidden_fields))

        if case .array(let featureValues) = contract.events["feature.used"]?.allowed_dims["feature"] {
            let expectedFeatures = Set(featureValues.compactMap(\.stringValue))
            #expect(Set(TelemetryFeature.allCases.map(\.rawValue)) == expectedFeatures)
        } else {
            Issue.record("Missing feature.used allowed_dims.feature in telemetry.json")
        }

        if case .array(let moduleValues) = contract.events["client.error"]?.allowed_dims["module"] {
            let expectedModules = Set(moduleValues.compactMap(\.stringValue))
            #expect(Set(TelemetryClientErrorModule.allCases.map(\.rawValue)) == expectedModules)
        } else {
            Issue.record("Missing client.error allowed_dims.module in telemetry.json")
        }

        for vec in contract.vectors.agent_id_normalization {
            #expect(TelemetryReporter.normalizeAgentId(vec.input) == vec.expected)
        }
        #expect(TelemetryReporter.normalizeAgentId(nil) == "custom")

        for vec in contract.vectors.error_code_normalization {
            #expect(TelemetryReporter.normalizeErrorCode(vec.input) == vec.expected)
        }
        #expect(TelemetryReporter.normalizeErrorCode(nil) == "unknown")

        for vec in contract.vectors.latency_buckets {
            #expect(TelemetryReporter.bucketLatencyMs(vec.ms) == vec.expected)
        }

        for vec in contract.vectors.turn_buckets {
            #expect(TelemetryReporter.bucketTurnCount(vec.turns) == vec.expected)
        }

        for vec in contract.vectors.env_opt_out {
            #expect(TelemetryReporter.isTelemetryDisabledByEnv(vec.env) == vec.expected_disabled)
        }
    }

    @Test("Monthly UTC anon_id stays stable within a month and rotates at UTC month boundary")
    func monthlyUtcAnonIdRotation() async throws {
        let (config, storage) = makeIsolatedTelemetryConfig()

        let store = LocalConfigTelemetryPreferencesStore(config: config)
        #expect(store.isEnabled() == true)

        let marchStart = isoDate("2026-03-01T00:00:00Z")
        let marchEnd = isoDate("2026-03-31T23:59:59Z")
        let aprilStart = isoDate("2026-04-01T00:00:00Z")

        let id1 = store.getOrRotateAnonID(now: marchStart)
        let id2 = store.getOrRotateAnonID(now: marchEnd)
        #expect(TelemetryReporter.isValidAnonID(id1))
        #expect(id1 == id2)
        try await config.flush()
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.telemetryAnonID.id) == .string(id1))

        let id3 = store.getOrRotateAnonID(now: aprilStart)
        #expect(TelemetryReporter.isValidAnonID(id3))
        #expect(id3 != id1)
        try await config.flush()
        #expect(storage.rawValue(namespace: LocalConfigService.deviceNamespace, key: ClientConfigKeys.telemetryAnonID.id) == .string(id3))

        // Corrupted value in storage is immediately replaced with a valid 32-hex ID.
        config.set(ClientConfigKeys.telemetryAnonID, "not-hex-id")
        let recovered = store.getOrRotateAnonID(now: aprilStart)
        #expect(TelemetryReporter.isValidAnonID(recovered))
        #expect(recovered != "not-hex-id")
    }

    @Test("Outgoing telemetry request carries zero Authorization header and exact wire keys")
    func outgoingRequestWireFormatAndNoAuthHeader() async throws {
        let (config, _) = makeIsolatedTelemetryConfig()

        let clock = MutableClock(isoDate("2026-12-19T12:00:00Z"))
        let transport = MockTelemetryTransport(statusCode: 200)
        let store = LocalConfigTelemetryPreferencesStore(config: config)

        let reporter = TelemetryReporter(
            ownerScope: Scope.root("test-telemetry"),
            preferences: store,
            getServerURL: { "https://control.example.com/api/control///" },
            transport: transport,
            appVersion: "3.0.0-beta.1",
            osVersion: "iOS 26",
            webviewMajor: nil,
            formFactor: .phone,
            envProvider: { [:] },
            nowProvider: { clock.now },
            flushIntervalSeconds: 0,
            activeDedupIntervalSeconds: 1800
        )

        await reporter.recordClientActive()
        await reporter.recordClientActive() // Deduped within 30m window
        await reporter.recordFeatureUsed(.terminal)
        await reporter.recordFeatureUsed(.terminal)
        await reporter.recordFeatureUsed(.orchesCloud)
        await reporter.recordConnectionResult(connection: .lan, outcome: .ok, latencyMs: 120)
        await reporter.recordConnectionResult(
            connection: .cloud,
            outcome: .error,
            latencyMs: 3500,
            errorCode: "/Users/alice/secret/path failed"
        )
        await reporter.recordClientError(module: .webview, errorCode: "WEBVIEW_CRASH")
        await reporter.flushNow()

        let requests = transport.requests
        #expect(requests.count == 1)

        let req = try #require(requests.first)
        #expect(req.httpMethod == "POST")
        #expect(req.url?.absoluteString == "https://control.example.com/api/control/telemetry/batch")
        #expect(req.httpShouldHandleCookies == false)
        #expect(req.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(req.value(forHTTPHeaderField: "Cookie") == nil)
        let allHeaderKeys = Set((req.allHTTPHeaderFields ?? [:]).keys.map { $0.lowercased() })
        #expect(!allHeaderKeys.contains("authorization"))
        #expect(!allHeaderKeys.contains("cookie"))
        #expect(req.value(forHTTPHeaderField: "Content-Type") == "application/json")

        let body = try #require(req.httpBody)
        let rawObj = try #require(try JSONSerialization.jsonObject(with: body) as? [String: Any])
        let expectedKeys: Set<String> = [
            "schema_version",
            "anon_id",
            "channel",
            "platform",
            "app_version",
            "os_version",
            "webview_major",
            "form_factor",
            "events",
        ]
        #expect(Set(rawObj.keys) == expectedKeys)
        #expect(rawObj["schema_version"] as? Int == 1)
        #expect(TelemetryReporter.isValidAnonID(rawObj["anon_id"] as? String))
        #expect(rawObj["channel"] as? String == TelemetryReporter.normalizeChannel(AppChannelConfig.current.channel))
        #expect(rawObj["platform"] as? String == "ios")
        #expect(rawObj["app_version"] as? String == "3.0.0-beta.1")
        #expect(rawObj["os_version"] as? String == "iOS 26")
        #expect(rawObj["webview_major"] is NSNull)
        #expect(rawObj["form_factor"] as? String == "phone")

        let decoded = try JSONDecoder().decode(TelemetryBatchPayload.self, from: body)
        #expect(decoded.events.count == 6)

        let activeMatch = decoded.events.first { $0.name == "client.active" }
        let active = try #require(activeMatch)
        #expect(active.count == 1)
        #expect(active.dims.isEmpty)

        let terminalMatch = decoded.events.first {
            $0.name == "feature.used" && $0.dims["feature"] == "terminal"
        }
        let terminal = try #require(terminalMatch)
        #expect(terminal.count == 2)

        let orchesMatch = decoded.events.first {
            $0.name == "feature.used" && $0.dims["feature"] == "orches_cloud"
        }
        let orches = try #require(orchesMatch)
        #expect(orches.count == 1)

        let lanOkMatch = decoded.events.first {
            $0.name == "connection.result" && $0.dims["connection"] == "lan"
        }
        let lanOk = try #require(lanOkMatch)
        #expect(lanOk.dims["outcome"] == "ok")
        #expect(lanOk.dims["latency_bucket"] == "<300ms")
        #expect(lanOk.dims["error_code"] == nil)

        let cloudErrMatch = decoded.events.first {
            $0.name == "connection.result" && $0.dims["connection"] == "cloud"
        }
        let cloudErr = try #require(cloudErrMatch)
        #expect(cloudErr.dims["outcome"] == "error")
        #expect(cloudErr.dims["latency_bucket"] == ">3s")
        #expect(cloudErr.dims["error_code"] == "unknown")

        let webviewErrMatch = decoded.events.first { $0.name == "client.error" }
        let webviewErr = try #require(webviewErrMatch)
        #expect(webviewErr.dims["module"] == "webview")
        #expect(webviewErr.dims["error_code"] == "webview_crash")
    }

    @Test("Opt-out toggle, env override, missing serverURL, and HTTP/network errors fail silently")
    func optOutAndSilentFailureHandling() async {
        let (config, _) = makeIsolatedTelemetryConfig()

        // 1. User opt-out clears buffer and never sends HTTP requests.
        let transport = MockTelemetryTransport(statusCode: 200)
        let store = LocalConfigTelemetryPreferencesStore(config: config)
        let reporter = TelemetryReporter(
            ownerScope: Scope.root("test-telemetry"),
            preferences: store,
            getServerURL: { "https://control.example.com/api/control" },
            transport: transport,
            envProvider: { [:] },
            nowProvider: { isoDate("2026-12-19T12:00:00Z") },
            flushIntervalSeconds: 0
        )

        await reporter.recordFeatureUsed(.files)
        #expect(await reporter.bufferedEventCount == 1)
        await reporter.setEnabled(false)
        #expect(await reporter.bufferedEventCount == 0)
        #expect(store.isEnabled() == false)
        await reporter.recordFeatureUsed(.terminal)
        await reporter.flushNow()
        #expect(transport.requests.isEmpty)

        // 2. Environment opt-out blocks even when user preference is enabled.
        store.setEnabled(true)
        let envBlocked = TelemetryReporter(
            ownerScope: Scope.root("test-telemetry-env"),
            preferences: store,
            getServerURL: { "https://control.example.com/api/control" },
            transport: transport,
            envProvider: { ["DO_NOT_TRACK": "1"] },
            nowProvider: { isoDate("2026-12-19T12:00:00Z") },
            flushIntervalSeconds: 0
        )
        await envBlocked.recordClientActive()
        await envBlocked.flushNow()
        #expect(transport.requests.isEmpty)

        // 3. Unconfigured / LAN-only mode (nil serverURL) never dials out.
        let offlineOnly = TelemetryReporter(
            ownerScope: Scope.root("test-telemetry-offline"),
            preferences: store,
            getServerURL: { nil },
            transport: transport,
            envProvider: { [:] },
            nowProvider: { isoDate("2026-12-19T12:00:00Z") },
            flushIntervalSeconds: 0
        )
        await offlineOnly.recordClientActive()
        await offlineOnly.flushNow()
        #expect(transport.requests.isEmpty)

        // 4. 404 / 422 / 500 / offline transport failures swallow silently with zero retries.
        for transportCase in [
            MockTelemetryTransport(statusCode: 404),
            MockTelemetryTransport(statusCode: 422),
            MockTelemetryTransport(statusCode: 500),
            MockTelemetryTransport(errorToThrow: URLError(.notConnectedToInternet)),
        ] {
            let r = TelemetryReporter(
                ownerScope: Scope.root("test-telemetry-fail"),
                preferences: store,
                getServerURL: { "https://control.example.com/api/control" },
                transport: transportCase,
                envProvider: { [:] },
                nowProvider: { isoDate("2026-12-19T12:00:00Z") },
                flushIntervalSeconds: 0
            )
            await r.recordFeatureUsed(.portPreview)
            await r.flushNow()
            #expect(transportCase.requests.count == 1)
            #expect(await r.bufferedEventCount == 0)
        }
    }

    @Test("Batch caps at 50 distinct buckets and clamps per-event count to 10,000")
    func batchSizeAndCountLimits() async throws {
        let (config, _) = makeIsolatedTelemetryConfig()

        let transport = MockTelemetryTransport(statusCode: 200)
        let store = LocalConfigTelemetryPreferencesStore(config: config)
        let reporter = TelemetryReporter(
            ownerScope: Scope.root("test-telemetry"),
            preferences: store,
            getServerURL: { "https://control.example.com/api/control" },
            transport: transport,
            envProvider: { [:] },
            nowProvider: { isoDate("2026-12-19T12:00:00Z") },
            flushIntervalSeconds: 0
        )

        await reporter.recordFeatureUsed(.terminal, count: 9_990)
        await reporter.recordFeatureUsed(.terminal, count: 500)

        // Fill more than 50 distinct buckets across modules & error codes.
        for mod in TelemetryClientErrorModule.allCases {
            for code in TelemetryContract.errorCodes {
                await reporter.recordClientError(module: mod, errorCode: code)
            }
        }
        #expect(await reporter.bufferedEventCount == TelemetryContract.maxEventsPerBatch)

        await reporter.flushNow()
        let req = try #require(transport.requests.first)
        let reqBody = try #require(req.httpBody)
        let decoded = try JSONDecoder().decode(TelemetryBatchPayload.self, from: reqBody)
        #expect(decoded.events.count == TelemetryContract.maxEventsPerBatch)
        let terminalMatch = decoded.events.first {
            $0.name == "feature.used" && $0.dims["feature"] == "terminal"
        }
        let terminal = try #require(terminalMatch)
        #expect(terminal.count == TelemetryContract.maxCountPerEvent)
    }

    @Test("classifyError maps runtime errors strictly onto allowlisted codes")
    func classifyErrorUsesAllowlistOnly() {
        #expect(TelemetryReporter.classifyError(CancellationError()) == "cancelled")
        #expect(TelemetryReporter.classifyError(PairingError(.e2eHandshakeFailed, "/secret/path")) == "e2e_handshake_failed")
        #expect(TelemetryReporter.classifyError(PairingError(.tunnelRevoked, "revoked")) == "auth_expired")
        #expect(TelemetryReporter.classifyError(LanError(.unreachable, "192.168.1.9")) == "offline")
        #expect(TelemetryReporter.classifyError(MeshCallError(.deadlineExceeded, "slow")) == "timeout")
        #expect(TelemetryReporter.classifyError(URLError(.notConnectedToInternet)) == "offline")
        #expect(TelemetryReporter.classifyError(URLError(.timedOut)) == "timeout")
    }

    @Test("Backward-compatible decoding of DeviceSettings & DeviceInfo missing telemetry fields")
    func backwardCompatibleDeviceSettingsDecoding() throws {
        // Older Connector payload omitting both `telemetry_enabled` and `telemetry_env_disabled`.
        let legacySettingsJSON = Data("""
        {
          "idle_sleep_seconds": 3600,
          "sort_mode": "recent",
          "default_cwd": "/Users/dev",
          "device_name": "Old Mac",
          "device_color": "blue"
        }
        """.utf8)

        let decodedSettings = try JSONDecoder().decode(DeviceSettings.self, from: legacySettingsJSON)
        #expect(decodedSettings.sortMode == "recent")
        #expect(decodedSettings.deviceName == "Old Mac")
        #expect(decodedSettings.telemetryEnabled == nil)
        #expect(decodedSettings.telemetryEnvDisabled == nil)

        let decodedInfoSettings = try JSONDecoder().decode(DeviceInfoDeviceSettings.self, from: legacySettingsJSON)
        #expect(decodedInfoSettings.sortMode == "recent")
        #expect(decodedInfoSettings.telemetryEnabled == nil)
        #expect(decodedInfoSettings.telemetryEnvDisabled == nil)

        // Newer Connector payload including telemetry fields.
        let modernSettingsJSON = Data("""
        {
          "idle_sleep_seconds": null,
          "sort_mode": "manual",
          "default_cwd": null,
          "device_name": "New Mac",
          "device_color": null,
          "telemetry_enabled": false,
          "telemetry_env_disabled": true
        }
        """.utf8)
        let decodedModern = try JSONDecoder().decode(DeviceSettings.self, from: modernSettingsJSON)
        #expect(decodedModern.telemetryEnabled == false)
        #expect(decodedModern.telemetryEnvDisabled == true)
    }
}
