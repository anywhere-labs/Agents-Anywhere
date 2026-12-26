// Product Improvement Program (anonymous telemetry & diagnostics) reporter for iOS / iPadOS.
//
// Aligned 1:1 with `contracts/aa-v3/telemetry.json`:
// - Strict allowlists for event names, built-in agent IDs, error codes, features, and dimensions.
// - Privacy by construction: NEVER sends `Authorization` headers, cookies, credentials, `user_id`,
//   `device_id`, `device_name`, `hostname`, paths, prompts, titles, or custom agent names.
// - Monthly UTC rotating 32-hex `anon_id` stored via `LocalConfigDomain` (`telemetry.anon_id`),
//   completely independent of any user or device identity.
// - Sends ONLY to the currently configured control server (`${serverUrl}/telemetry/batch`) via an
//   injected anonymous `HttpService` / `TelemetryHTTPTransport`, silently swallowing failures.

import CryptoKit
import Foundation
import MeshCall

public enum TelemetryContract {
    public static let schemaVersion = 1
    public static let endpointPath = "/telemetry/batch"
    public static let defaultEnabled = true
    public static let maxEventsPerBatch = 50
    public static let maxCountPerEvent = 10_000
    public static let defaultFlushIntervalSeconds: TimeInterval = 5 * 60
    public static let defaultRequestTimeoutSeconds: TimeInterval = 8
    public static let defaultActiveDedupIntervalSeconds: TimeInterval = 30 * 60

    public static let enabledUserDefaultsKey = "aa.telemetry.enabled"
    public static let anonIDUserDefaultsKey = "aa.telemetry.anon_id"
    public static let anonIDMonthUserDefaultsKey = "aa.telemetry.anon_id_month"

    public static let fallbackAgentID = "custom"
    public static let fallbackErrorCode = "unknown"

    public static let channels: Set<String> = ["release", "beta", "alpha"]

    public static let builtinAgentIDs: Set<String> = [
        "claude",
        "codex",
        "codex-native",
        "antigravity",
        "antigravity-acp",
        "pi",
        "dsh",
        "workbuddy",
        "opencode",
        "gemini",
        "aider",
        "cline",
        "goose",
        "qwen",
        "kiro",
        "cursor",
        "amp",
        "factory",
        "junie",
    ]

    public static let errorCodes: Set<String> = [
        "timeout",
        "offline",
        "network",
        "auth_expired",
        "permission_denied",
        "not_found",
        "already_running",
        "brew_conflict",
        "npm_failed",
        "rate_limited",
        "steer_no_active_turn",
        "e2e_handshake_failed",
        "webview_crash",
        "unhandled_exception",
        "cancelled",
        "unknown",
    ]

    public static let forbiddenFields: Set<String> = [
        "user_id",
        "email",
        "device_id",
        "device_name",
        "hostname",
        "session_id",
        "prompt",
        "message",
        "content",
        "title",
        "cwd",
        "path",
        "repo",
        "command",
        "api_key",
        "token",
        "ip",
    ]

    static let aaTelemetryOptOutValues: Set<String> = ["0", "false", "off", "no"]
    static let doNotTrackOptOutValues: Set<String> = ["1", "true"]
}

public enum TelemetryFeature: String, Codable, Sendable, Hashable, CaseIterable {
    case terminal
    case files
    case gitDiff = "git_diff"
    case sideBrowser = "side_browser"
    case portPreview = "port_preview"
    case rewind
    case fork
    case steer
    case exportContext = "export_context"
    case mentions
    case voiceInput = "voice_input"
    case attachments
    case orchesLocal = "orches_local"
    case orchesCloud = "orches_cloud"
    case pushNotifications = "push_notifications"
    case liveActivity = "live_activity"
    case lanPairing = "lan_pairing"
    case deviceShare = "device_share"
}

public enum TelemetryConnection: String, Codable, Sendable, Hashable, CaseIterable {
    case cloud
    case lan
    case lanRelay = "lan_relay"
    case local
}

public enum TelemetryOutcome: String, Codable, Sendable, Hashable {
    case ok
    case error
}

public enum TelemetryClientErrorModule: String, Codable, Sendable, Hashable, CaseIterable {
    case webview
    case ui
    case mesh
    case terminal
    case storage
    case push
    case updater
    case other
}

public enum TelemetryFormFactor: String, Codable, Sendable, Hashable, CaseIterable {
    case desktop
    case phone
    case tablet
    case foldable
    case server
    case unknown
}

public enum TelemetryAgentTransport: String, Codable, Sendable, Hashable, CaseIterable {
    case native
    case acp
    case unknown
}

public enum TelemetryAgentLifecycleOp: String, Codable, Sendable, Hashable, CaseIterable {
    case install
    case update
    case launch
    case turn
}

public struct TelemetryEventItem: Codable, Sendable, Equatable, Hashable {
    public let name: String
    public var count: Int
    public let dims: [String: String]

    public init(name: String, count: Int, dims: [String: String] = [:]) {
        self.name = name
        self.count = count
        self.dims = dims
    }
}

public struct TelemetryBatchPayload: Codable, Sendable, Equatable {
    public let schemaVersion: Int
    public let anonID: String
    public let channel: String
    public let platform: String
    public let appVersion: String
    public let osVersion: String
    public let webviewMajor: Int?
    public let formFactor: String
    public let events: [TelemetryEventItem]

    public init(
        schemaVersion: Int = TelemetryContract.schemaVersion,
        anonID: String,
        channel: String,
        platform: String = "ios",
        appVersion: String,
        osVersion: String,
        webviewMajor: Int? = nil,
        formFactor: String,
        events: [TelemetryEventItem]
    ) {
        self.schemaVersion = schemaVersion
        self.anonID = anonID
        self.channel = channel
        self.platform = platform
        self.appVersion = appVersion
        self.osVersion = osVersion
        self.webviewMajor = webviewMajor
        self.formFactor = formFactor
        self.events = events
    }

    enum CodingKeys: String, CodingKey {
        case schemaVersion = "schema_version"
        case anonID = "anon_id"
        case channel
        case platform
        case appVersion = "app_version"
        case osVersion = "os_version"
        case webviewMajor = "webview_major"
        case formFactor = "form_factor"
        case events
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(schemaVersion, forKey: .schemaVersion)
        try container.encode(anonID, forKey: .anonID)
        try container.encode(channel, forKey: .channel)
        try container.encode(platform, forKey: .platform)
        try container.encode(appVersion, forKey: .appVersion)
        try container.encode(osVersion, forKey: .osVersion)
        // Encode explicit JSON `null` when nil so the wire payload matches `batch_request_fields` 1:1.
        try container.encode(webviewMajor, forKey: .webviewMajor)
        try container.encode(formFactor, forKey: .formFactor)
        try container.encode(events, forKey: .events)
    }
}

public protocol TelemetryPreferencesStore: Sendable {
    func isEnabled() -> Bool
    func setEnabled(_ enabled: Bool)
    func getOrRotateAnonID(now: Date) -> String
}

/// `LocalConfigDomain`-backed store for local telemetry preference (`telemetry.enabled`, default
/// `true`) and monthly UTC rotating 32-hex anonymous identifier (`telemetry.anon_id`).
public final class LocalConfigTelemetryPreferencesStore: TelemetryPreferencesStore, @unchecked Sendable {
    private let lock = NSLock()
    private let config: any LocalConfigDomain
    private let idGenerator: @Sendable () -> String

    public init(
        config: any LocalConfigDomain = LocalConfigService(storage: InMemoryKvStorage()),
        idGenerator: @escaping @Sendable () -> String = TelemetryReporter.generateAnonID
    ) {
        self.config = config
        self.idGenerator = idGenerator
    }

    public func isEnabled() -> Bool {
        lock.withLock {
            config.get(ClientConfigKeys.telemetryEnabled)
        }
    }

    public func setEnabled(_ enabled: Bool) {
        lock.withLock {
            config.set(ClientConfigKeys.telemetryEnabled, enabled)
        }
    }

    public func getOrRotateAnonID(now: Date) -> String {
        let currentMonth = TelemetryReporter.utcYearMonth(from: now)
        return lock.withLock {
            let storedID = config.get(ClientConfigKeys.telemetryAnonID)
            let storedMonth = config.get(ClientConfigKeys.telemetryAnonIDMonth)
            if storedMonth == currentMonth, let storedID, TelemetryReporter.isValidAnonID(storedID) {
                return storedID
            }
            let generated = idGenerator()
            let freshID = TelemetryReporter.isValidAnonID(generated)
                ? generated
                : TelemetryReporter.generateAnonID()
            config.set(ClientConfigKeys.telemetryAnonID, freshID)
            config.set(ClientConfigKeys.telemetryAnonIDMonth, currentMonth)
            return freshID
        }
    }
}

public protocol TelemetryHTTPTransport: Sendable {
    func send(_ request: URLRequest) async throws -> (Data, URLResponse)
}

/// `HttpService`-backed telemetry transport.
/// Platform roots compose this with `URLSessionHttpService.ephemeralAnonymous(...)`.
public final class HttpServiceTelemetryTransport: TelemetryHTTPTransport, Sendable {
    private let httpService: any HttpService
    private let scope: Scope?

    public init(httpService: any HttpService, scope: Scope? = nil) {
        self.httpService = httpService
        self.scope = scope
    }

    public func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        guard let url = request.url else {
            throw URLError(.badURL)
        }
        var headers = request.allHTTPHeaderFields ?? [:]
        // Defense in depth: strip auth/cookie headers before leaving telemetry transport.
        headers = headers.filter { key, _ in
            let lower = key.lowercased()
            return lower != "authorization" && lower != "cookie"
        }
        let timeoutMs: Int64? = request.timeoutInterval > 0
            ? Int64((request.timeoutInterval * 1000.0).rounded())
            : nil
        let httpReq = HttpRequest(
            method: request.httpMethod ?? "POST",
            url: url.absoluteString,
            headers: headers,
            body: request.httpBody,
            timeoutMs: timeoutMs,
            followRedirects: false
        )
        let response = try await httpService.request(httpReq, scope: scope)
        let urlResp = HTTPURLResponse(
            url: url,
            statusCode: response.status,
            httpVersion: "HTTP/1.1",
            headerFields: response.headers
        ) ?? URLResponse(url: url, mimeType: nil, expectedContentLength: response.body.count, textEncodingName: nil)
        return (response.body, urlResp)
    }
}

public actor TelemetryReporter {
    private let preferences: any TelemetryPreferencesStore
    private let getServerURL: @Sendable () async -> String?
    private let transport: any TelemetryHTTPTransport
    private let ownerScope: Scope
    private let clock: (any ClockService)?
    private let channel: String
    private let platform: String
    private let appVersion: String
    private let osVersion: String
    private let webviewMajor: Int?
    private let formFactor: String
    private let envProvider: @Sendable () -> [String: String]
    private let nowProvider: @Sendable () -> Date
    private let flushIntervalSeconds: TimeInterval
    private let requestTimeoutSeconds: TimeInterval
    private let activeDedupIntervalSeconds: TimeInterval

    private var buffer: [String: TelemetryEventItem] = [:]
    private var lastActiveRecordedAt: Date?
    private let periodicSlot = ScopedTaskSlot()
    private var isFlushing = false

    public init(
        ownerScope: Scope,
        preferences: any TelemetryPreferencesStore = LocalConfigTelemetryPreferencesStore(),
        getServerURL: @escaping @Sendable () async -> String?,
        httpService: any HttpService,
        clock: any ClockService,
        channel: String = AppChannelConfig.current.channel,
        platform: String = "ios",
        appVersion: String = "unknown",
        osVersion: String = "unknown",
        webviewMajor: Int? = nil,
        formFactor: TelemetryFormFactor = .unknown,
        envProvider: @escaping @Sendable () -> [String: String] = { [:] },
        flushIntervalSeconds: TimeInterval = TelemetryContract.defaultFlushIntervalSeconds,
        requestTimeoutSeconds: TimeInterval = TelemetryContract.defaultRequestTimeoutSeconds,
        activeDedupIntervalSeconds: TimeInterval = TelemetryContract.defaultActiveDedupIntervalSeconds
    ) {
        self.init(
            ownerScope: ownerScope,
            preferences: preferences,
            getServerURL: getServerURL,
            transport: HttpServiceTelemetryTransport(httpService: httpService, scope: ownerScope),
            clock: clock,
            channel: channel,
            platform: platform,
            appVersion: appVersion,
            osVersion: osVersion,
            webviewMajor: webviewMajor,
            formFactor: formFactor,
            envProvider: envProvider,
            nowProvider: { clock.nowDate() },
            flushIntervalSeconds: flushIntervalSeconds,
            requestTimeoutSeconds: requestTimeoutSeconds,
            activeDedupIntervalSeconds: activeDedupIntervalSeconds
        )
    }

    public init(
        ownerScope: Scope,
        preferences: any TelemetryPreferencesStore = LocalConfigTelemetryPreferencesStore(),
        getServerURL: @escaping @Sendable () async -> String?,
        transport: any TelemetryHTTPTransport,
        clock: (any ClockService)? = nil,
        channel: String = AppChannelConfig.current.channel,
        platform: String = "ios",
        appVersion: String = "unknown",
        osVersion: String = "unknown",
        webviewMajor: Int? = nil,
        formFactor: TelemetryFormFactor = .unknown,
        envProvider: @escaping @Sendable () -> [String: String] = { [:] },
        nowProvider: @escaping @Sendable () -> Date,
        flushIntervalSeconds: TimeInterval = TelemetryContract.defaultFlushIntervalSeconds,
        requestTimeoutSeconds: TimeInterval = TelemetryContract.defaultRequestTimeoutSeconds,
        activeDedupIntervalSeconds: TimeInterval = TelemetryContract.defaultActiveDedupIntervalSeconds
    ) {
        self.preferences = preferences
        self.getServerURL = getServerURL
        let clampedTimeout = max(0.5, requestTimeoutSeconds)
        self.transport = transport
        self.ownerScope = ownerScope
        self.clock = clock
        self.channel = Self.normalizeChannel(channel)
        self.platform = platform
        self.appVersion = Self.sanitizeShortVersion(appVersion)
        self.osVersion = Self.sanitizeShortVersion(osVersion)
        self.webviewMajor = webviewMajor
        self.formFactor = formFactor.rawValue
        self.envProvider = envProvider
        self.nowProvider = nowProvider
        self.flushIntervalSeconds = max(0, flushIntervalSeconds)
        self.requestTimeoutSeconds = clampedTimeout
        self.activeDedupIntervalSeconds = max(0, activeDedupIntervalSeconds)
        let slot = self.periodicSlot
        _ = ownerScope.onAbort {
            slot.clear()
        }
    }

    // MARK: - Pure SSOT Helpers (1:1 with `contracts/aa-v3/telemetry.json`)

    public static func normalizeAgentId(_ raw: String?) -> String {
        guard let raw else { return TelemetryContract.fallbackAgentID }
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !cleaned.isEmpty, TelemetryContract.builtinAgentIDs.contains(cleaned) else {
            return TelemetryContract.fallbackAgentID
        }
        return cleaned
    }

    public static func normalizeErrorCode(_ raw: String?) -> String {
        guard let raw else { return TelemetryContract.fallbackErrorCode }
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !cleaned.isEmpty, TelemetryContract.errorCodes.contains(cleaned) else {
            return TelemetryContract.fallbackErrorCode
        }
        return cleaned
    }

    public static func bucketLatencyMs(_ ms: Double) -> String {
        if !ms.isFinite || ms < 300 { return "<300ms" }
        if ms < 1000 { return "300ms-1s" }
        if ms < 3000 { return "1-3s" }
        return ">3s"
    }

    public static func bucketLatencyMs(_ ms: Int) -> String {
        bucketLatencyMs(Double(ms))
    }

    public static func bucketTurnCount(_ turns: Int) -> String {
        if turns <= 1 { return "1" }
        if turns <= 5 { return "2-5" }
        if turns <= 20 { return "6-20" }
        return "21+"
    }

    public static func isTelemetryDisabledByEnv(
        _ env: [String: String]
    ) -> Bool {
        if let aaRaw = env["AA_TELEMETRY"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !aaRaw.isEmpty,
           TelemetryContract.aaTelemetryOptOutValues.contains(aaRaw) {
            return true
        }
        if let dntRaw = env["DO_NOT_TRACK"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !dntRaw.isEmpty,
           TelemetryContract.doNotTrackOptOutValues.contains(dntRaw) {
            return true
        }
        return false
    }

    public static func normalizeChannel(_ raw: String?) -> String {
        let cleaned = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if TelemetryContract.channels.contains(cleaned) {
            return cleaned
        }
        return AppChannelConfig.defaultChannel
    }

    public static func sanitizeShortVersion(_ raw: String?) -> String {
        guard let raw else { return "unknown" }
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, cleaned.count <= 32 else { return "unknown" }
        let isSafe = cleaned.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39) // 0-9
                || (scalar.value >= 0x41 && scalar.value <= 0x5A) // A-Z
                || (scalar.value >= 0x61 && scalar.value <= 0x7A) // a-z
                || scalar == "." || scalar == "_" || scalar == "+" || scalar == "-" || scalar == " "
        }
        return isSafe ? cleaned : "unknown"
    }

    public static func defaultOSVersion(
        systemName: String = "iOS",
        majorVersion: Int
    ) -> String {
        let safePrefix = sanitizeShortVersion(systemName)
        guard majorVersion > 0 else { return safePrefix }
        return sanitizeShortVersion("\(safePrefix) \(majorVersion)")
    }

    public static func isValidAnonID(_ value: String?) -> Bool {
        guard let value, value.count == 32 else { return false }
        return value.unicodeScalars.allSatisfy { scalar in
            (scalar.value >= 0x30 && scalar.value <= 0x39)
                || (scalar.value >= 0x61 && scalar.value <= 0x66)
        }
    }

    public static func generateAnonID() -> String {
        let key = SymmetricKey(size: .bits128)
        return key.withUnsafeBytes { bytes in
            bytes.map { String(format: "%02x", $0) }.joined()
        }
    }

    public static func utcYearMonth(from date: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0) ?? .gmt
        let comps = calendar.dateComponents([.year, .month], from: date)
        let year = comps.year ?? 1970
        let month = comps.month ?? 1
        return String(format: "%04d-%02d", year, month)
    }

    /// Safely classifies a runtime error into an allowlisted SSOT error code.
    /// Never leaks raw error messages, file paths, hostnames, or user input.
    public static func classifyError(_ error: Error) -> String {
        if error is CancellationError {
            return "cancelled"
        }
        if let pairing = error as? PairingError {
            switch pairing.code {
            case .e2eHandshakeFailed, .devicePubMismatch:
                return "e2e_handshake_failed"
            case .tunnelRevoked, .pairingExpired, .pairingInvalidated:
                return "auth_expired"
            case .e2eNotPaired, .e2eRequiredLocally, .pairingRejected, .invalidPairingCode:
                return "permission_denied"
            case .pairingRateLimited:
                return "rate_limited"
            }
        }
        if let lan = error as? LanError {
            switch lan.code {
            case .unreachable, .relayHostOffline:
                return "offline"
            case .clientNotPaired, .invalidPairToken, .invalidProof, .timestampSkew, .nonceReplayed:
                return "auth_expired"
            case .lanScopeForbidden, .relayHopLimit:
                return "permission_denied"
            case .e2ePublicKeyMismatch, .deviceIDMismatch:
                return "e2e_handshake_failed"
            case .httpError:
                switch lan.httpStatus {
                case 401: return "auth_expired"
                case 403: return "permission_denied"
                case 404: return "not_found"
                case 429: return "rate_limited"
                case 408, 504: return "timeout"
                default: return "network"
                }
            default:
                return "network"
            }
        }
        if let mc = error as? MeshCallError {
            if let reason = mc.reason {
                let normalized = normalizeErrorCode(reason)
                if normalized != TelemetryContract.fallbackErrorCode {
                    return normalized
                }
                let lowered = reason.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if lowered.contains("e2e") && lowered.contains("handshake") {
                    return "e2e_handshake_failed"
                }
                if lowered == "client_revoked" || lowered == "client_not_paired" {
                    return "auth_expired"
                }
                if lowered.contains("steer") && lowered.contains("turn") {
                    return "steer_no_active_turn"
                }
            }
            switch mc.code {
            case .deadlineExceeded:
                return "timeout"
            case .unauthenticated:
                return "auth_expired"
            case .permissionDenied:
                return "permission_denied"
            case .methodNotFound:
                return "not_found"
            case .resourceExhausted:
                return "rate_limited"
            case .cancelled:
                return "cancelled"
            case .unavailable:
                return "network"
            default:
                if mc.code.rawValue == "not_found" {
                    return "not_found"
                }
                return "unknown"
            }
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .timedOut:
                return "timeout"
            case .cancelled:
                return "cancelled"
            case .notConnectedToInternet, .dataNotAllowed:
                return "offline"
            case .networkConnectionLost, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed, .secureConnectionFailed:
                return "network"
            default:
                return "network"
            }
        }
        return TelemetryContract.fallbackErrorCode
    }

    public static func buildBatchEndpointURL(from serverURL: String?) -> URL? {
        guard var trimmed = serverURL?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty
        else {
            return nil
        }
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("https://") || lower.hasPrefix("http://") else {
            return nil
        }
        return URL(string: "\(trimmed)\(TelemetryContract.endpointPath)")
    }

    public static func buildBatchRequest(
        serverURL: String?,
        payload: TelemetryBatchPayload,
        timeoutSeconds: TimeInterval = TelemetryContract.defaultRequestTimeoutSeconds
    ) -> URLRequest? {
        guard let endpointURL = buildBatchEndpointURL(from: serverURL) else {
            return nil
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let body = try? encoder.encode(payload) else {
            return nil
        }
        var request = URLRequest(url: endpointURL)
        request.httpMethod = "POST"
        request.timeoutInterval = max(0.5, timeoutSeconds)
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        // Security invariant: NEVER attach Authorization or Cookie headers.
        request.setValue(nil, forHTTPHeaderField: "Authorization")
        request.setValue(nil, forHTTPHeaderField: "Cookie")
        request.httpBody = body
        return request
    }

    // MARK: - State & Lifecycle

    public func isDisabledByEnv() -> Bool {
        Self.isTelemetryDisabledByEnv(envProvider())
    }

    public func isUserEnabled() -> Bool {
        preferences.isEnabled()
    }

    public func isEffectivelyEnabled() -> Bool {
        guard !isDisabledByEnv() else { return false }
        return preferences.isEnabled()
    }

    public func setEnabled(_ enabled: Bool) {
        preferences.setEnabled(enabled)
        if !enabled {
            buffer.removeAll()
        }
    }

    public var bufferedEventCount: Int {
        buffer.count
    }

    public func clearBuffer() {
        buffer.removeAll()
    }

    public func start() {
        guard !periodicSlot.isActive, !ownerScope.isDisposed, flushIntervalSeconds > 0 else { return }
        let interval = flushIntervalSeconds
        let intervalMs = Int64(max(1.0, (interval * 1000.0).rounded()))
        let clock = self.clock
        periodicSlot.replace(under: ownerScope, name: "telemetry-flush") { [weak self] slotScope in
            while !Task.isCancelled && !slotScope.isDisposed {
                guard let self else { return }
                if let clock {
                    do {
                        try await clock.sleep(ms: intervalMs, scope: slotScope)
                    } catch {
                        return
                    }
                } else {
                    let targetDate = await self.currentDate().addingTimeInterval(interval)
                    while !Task.isCancelled && !slotScope.isDisposed {
                        let remaining = targetDate.timeIntervalSince(await self.currentDate())
                        if remaining <= 0 { break }
                        let sleepMs = Int64(max(50.0, remaining * 1000.0))
                        do {
                            try await slotScope.runCancellable {
                                try await Task.sleep(for: .milliseconds(sleepMs))
                            }
                        } catch {
                            return
                        }
                    }
                }
                guard !Task.isCancelled && !slotScope.isDisposed else { return }
                await self.flushNow()
            }
        }
    }

    public func stop() {
        periodicSlot.clear()
    }

    private func currentDate() -> Date {
        nowProvider()
    }

    // MARK: - Recording Events

    public func recordClientActive(force: Bool = false) {
        guard isEffectivelyEnabled() else {
            buffer.removeAll()
            return
        }
        let now = nowProvider()
        if !force, let last = lastActiveRecordedAt,
           now.timeIntervalSince(last) < activeDedupIntervalSeconds {
            return
        }
        lastActiveRecordedAt = now
        enqueue(name: "client.active", dims: [:], count: 1)
    }

    public func recordFeatureUsed(_ feature: TelemetryFeature, count: Int = 1) {
        enqueue(name: "feature.used", dims: ["feature": feature.rawValue], count: count)
    }

    public func recordConnectionResult(
        connection: TelemetryConnection,
        outcome: TelemetryOutcome,
        latencyMs: Double? = nil,
        errorCode: String? = nil
    ) {
        var dims: [String: String] = [
            "connection": connection.rawValue,
            "outcome": outcome.rawValue,
        ]
        if let latencyMs {
            dims["latency_bucket"] = Self.bucketLatencyMs(latencyMs)
        }
        if outcome == .error {
            dims["error_code"] = Self.normalizeErrorCode(errorCode)
        }
        enqueue(name: "connection.result", dims: dims, count: 1)
    }

    public func recordClientError(
        module: TelemetryClientErrorModule,
        errorCode: String?
    ) {
        enqueue(
            name: "client.error",
            dims: [
                "module": module.rawValue,
                "error_code": Self.normalizeErrorCode(errorCode),
            ],
            count: 1
        )
    }

    public func recordSessionCreated(
        agentID: String?,
        transport: TelemetryAgentTransport = .unknown,
        connection: TelemetryConnection? = nil
    ) {
        var dims: [String: String] = [
            "agent_id": Self.normalizeAgentId(agentID),
            "transport": transport.rawValue,
        ]
        if let connection {
            dims["connection"] = connection.rawValue
        }
        enqueue(name: "agent.session_created", dims: dims, count: 1)
    }

    public func recordTurnSent(
        agentID: String?,
        connection: TelemetryConnection? = nil,
        turnCount: Int
    ) {
        var dims: [String: String] = [
            "agent_id": Self.normalizeAgentId(agentID),
            "turn_bucket": Self.bucketTurnCount(turnCount),
        ]
        if let connection {
            dims["connection"] = connection.rawValue
        }
        enqueue(name: "agent.turn_sent", dims: dims, count: 1)
    }

    // MARK: - Batch Aggregation & Flushing

    private func enqueue(name: String, dims: [String: String], count: Int) {
        guard isEffectivelyEnabled() else {
            buffer.removeAll()
            return
        }
        let delta = max(1, count)
        let safeDims = dims.filter { !TelemetryContract.forbiddenFields.contains($0.key) }
        let dimKey = safeDims.keys.sorted().map { "\($0)=\(safeDims[$0] ?? "")" }.joined(separator: "&")
        let bucketKey = "\(name)\0\(dimKey)"

        if var existing = buffer[bucketKey] {
            existing.count = min(TelemetryContract.maxCountPerEvent, existing.count + delta)
            buffer[bucketKey] = existing
            return
        }
        guard buffer.count < TelemetryContract.maxEventsPerBatch else {
            return
        }
        buffer[bucketKey] = TelemetryEventItem(
            name: name,
            count: min(TelemetryContract.maxCountPerEvent, delta),
            dims: safeDims
        )
    }

    /// Flushes all aggregated events anonymously to `${serverUrl}/telemetry/batch`.
    /// Silently swallows missing server URL, opt-out, HTTP 404/422/5xx, and offline/network errors.
    public func flushNow() async {
        guard !ownerScope.isDisposed else {
            buffer.removeAll()
            return
        }
        guard !isFlushing else { return }
        guard isEffectivelyEnabled() else {
            buffer.removeAll()
            return
        }
        guard !buffer.isEmpty else { return }

        isFlushing = true
        defer { isFlushing = false }

        let serverURL = await getServerURL()
        guard Self.buildBatchEndpointURL(from: serverURL) != nil else {
            buffer.removeAll()
            return
        }

        // Re-check opt-out after awaiting serverURL.
        guard isEffectivelyEnabled() else {
            buffer.removeAll()
            return
        }

        let events = buffer.keys.sorted().prefix(TelemetryContract.maxEventsPerBatch).compactMap { buffer[$0] }
        buffer.removeAll()
        guard !events.isEmpty else { return }

        let anonID = preferences.getOrRotateAnonID(now: nowProvider())
        guard Self.isValidAnonID(anonID) else { return }

        let payload = TelemetryBatchPayload(
            schemaVersion: TelemetryContract.schemaVersion,
            anonID: anonID,
            channel: channel,
            platform: platform,
            appVersion: appVersion,
            osVersion: osVersion,
            webviewMajor: webviewMajor,
            formFactor: formFactor,
            events: events
        )

        guard let request = Self.buildBatchRequest(
            serverURL: serverURL,
            payload: payload,
            timeoutSeconds: requestTimeoutSeconds
        ) else {
            return
        }

        do {
            _ = try await transport.send(request)
        } catch {
            // Silently swallow all network/HTTP/offline failures without retrying or surfacing errors.
        }
    }
}
