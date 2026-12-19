// Shared Live Activity (Dynamic Island + Lock Screen) models, E2EE redaction policy,
// priority arbitration, multi-session snapshot helpers, and deep-link routing shared across
// `AgentsAnywhere` and `AgentsAnywhereLiveActivity` (WidgetKit extension), aligned 1:1 with
// `server-v3`'s APNs `apns-push-type: liveactivity` `aps.content-state` JSON schema.

import Foundation
#if canImport(ActivityKit) && os(iOS)
import ActivityKit
#endif

public enum LiveActivityPhase: String, Codable, Hashable, Sendable {
    case running
    case waitingApproval = "waiting_approval"
    case completed
    case error

    public var isTerminal: Bool {
        self == .completed || self == .error
    }
}

/// One active session entry inside `SessionActivityState.sessions` (max 3 visible rows; index 0 is primary).
/// Strictly enforces the E2EE redline in both `init` and `init(from:)`: encrypted rows NEVER carry
/// `sessionID`, `agentID`, `agentName`, `detail`, or `todoDone/todoTotal`, and always display `"已加密"`.
public struct LiveActivitySessionItem: Codable, Hashable, Sendable, Identifiable {
    public var deviceID: String
    public var deviceName: String
    public var deviceColor: String?
    public var sessionID: String?
    public var agentID: String?
    public var agentName: String?
    public var title: String
    public var detail: String?
    public var phase: LiveActivityPhase
    public var todoDone: Int
    public var todoTotal: Int
    public var startedAtEpoch: Double
    public var encrypted: Bool

    public var id: String {
        if !encrypted, let sessionID, !sessionID.isEmpty {
            return "\(deviceID):\(sessionID)"
        }
        return "\(deviceID):encrypted"
    }

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case deviceName = "device_name"
        case deviceColor = "device_color"
        case sessionID = "session_id"
        case agentID = "agent_id"
        case agentName = "agent_name"
        case title
        case detail
        case phase
        case todoDone = "todo_done"
        case todoTotal = "todo_total"
        case startedAtEpoch = "started_at_epoch"
        case encrypted
    }

    public init(
        deviceID: String,
        deviceName: String,
        deviceColor: String? = nil,
        sessionID: String? = nil,
        agentID: String? = nil,
        agentName: String? = nil,
        title: String,
        detail: String? = nil,
        phase: LiveActivityPhase = .running,
        todoDone: Int = 0,
        todoTotal: Int = 0,
        startedAtEpoch: Double = 0,
        encrypted: Bool = false
    ) {
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        self.encrypted = encrypted
        self.phase = phase
        self.startedAtEpoch = startedAtEpoch
        if encrypted {
            self.sessionID = nil
            self.agentID = nil
            self.agentName = nil
            self.title = "已加密"
            self.detail = nil
            self.todoDone = 0
            self.todoTotal = 0
        } else {
            self.sessionID = sessionID
            self.agentID = agentID
            self.agentName = agentName
            self.title = title
            self.detail = detail
            self.todoDone = max(0, todoDone)
            self.todoTotal = max(0, todoTotal)
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let deviceID = (try? c.decodeIfPresent(String.self, forKey: .deviceID)) ?? ""
        let deviceName = (try? c.decodeIfPresent(String.self, forKey: .deviceName)) ?? ""
        let deviceColor = try? c.decodeIfPresent(String.self, forKey: .deviceColor)
        let encrypted = (try? c.decodeIfPresent(Bool.self, forKey: .encrypted)) ?? false
        let phaseRaw = (try? c.decodeIfPresent(String.self, forKey: .phase)) ?? LiveActivityPhase.running.rawValue
        let phase = LiveActivityPhase(rawValue: phaseRaw) ?? .running
        let startedAtEpoch = (try? c.decodeIfPresent(Double.self, forKey: .startedAtEpoch)) ?? 0

        if encrypted {
            self.init(
                deviceID: deviceID,
                deviceName: deviceName,
                deviceColor: deviceColor,
                sessionID: nil,
                agentID: nil,
                agentName: nil,
                title: "已加密",
                detail: nil,
                phase: phase,
                todoDone: 0,
                todoTotal: 0,
                startedAtEpoch: startedAtEpoch,
                encrypted: true
            )
        } else {
            self.init(
                deviceID: deviceID,
                deviceName: deviceName,
                deviceColor: deviceColor,
                sessionID: try? c.decodeIfPresent(String.self, forKey: .sessionID),
                agentID: try? c.decodeIfPresent(String.self, forKey: .agentID),
                agentName: try? c.decodeIfPresent(String.self, forKey: .agentName),
                title: (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "",
                detail: try? c.decodeIfPresent(String.self, forKey: .detail),
                phase: phase,
                todoDone: max(0, (try? c.decodeIfPresent(Int.self, forKey: .todoDone)) ?? 0),
                todoTotal: max(0, (try? c.decodeIfPresent(Int.self, forKey: .todoTotal)) ?? 0),
                startedAtEpoch: startedAtEpoch,
                encrypted: false
            )
        }
    }

    /// Only show active todo progress while running with unfinished steps (`done < total`).
    public var hasTodoProgress: Bool {
        !encrypted && phase == .running && todoTotal > 0 && todoDone < todoTotal
    }

    public var todoFraction: Double {
        guard todoTotal > 0 else { return 0 }
        return min(1.0, max(0.0, Double(todoDone) / Double(todoTotal)))
    }

    public var deepLinkURL: URL? {
        LiveActivityDeepLink.url(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted)
    }

    public var subtitleText: String {
        let trimmedDevice = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        if encrypted {
            return trimmedDevice
        }
        let parts = [agentName, trimmedDevice]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return parts.joined(separator: " · ")
    }
}

/// Dynamic `ContentState` updated locally via ActivityKit and remotely via APNs `liveactivity`.
/// Uses snake_case JSON keys matching `server-v3/aa_control/infra/push/payload.py` 1:1.
/// Additive `sessions` & `total_active_count` fields decode via `decodeIfPresent`, keeping 100%
/// backward compatibility with existing single-session `server-v3` APNs payloads.
public struct SessionActivityState: Codable, Hashable, Sendable {
    public var phase: LiveActivityPhase
    public var title: String
    public var detail: String?
    public var todoDone: Int
    public var todoTotal: Int
    public var startedAtEpoch: Double
    public var updatedAtEpoch: Double
    public var encrypted: Bool
    /// Ordered visible sessions (up to `LiveActivityArbitrator.maxVisibleSessions`, index 0 = primary).
    /// Empty when decoded from legacy single-session `server-v3` APNs updates.
    public var sessions: [LiveActivitySessionItem]
    /// Total active/waiting sessions across the sidebar (may exceed 3). `0` when omitted by legacy payloads.
    public var totalActiveCount: Int

    enum CodingKeys: String, CodingKey {
        case phase
        case title
        case detail
        case todoDone = "todo_done"
        case todoTotal = "todo_total"
        case startedAtEpoch = "started_at_epoch"
        case updatedAtEpoch = "updated_at_epoch"
        case encrypted
        case sessions
        case totalActiveCount = "total_active_count"
    }

    public init(
        phase: LiveActivityPhase,
        title: String,
        detail: String? = nil,
        todoDone: Int = 0,
        todoTotal: Int = 0,
        startedAtEpoch: Double = 0,
        updatedAtEpoch: Double = 0,
        encrypted: Bool = false,
        sessions: [LiveActivitySessionItem] = [],
        totalActiveCount: Int = 0
    ) {
        self.phase = phase
        self.title = title
        self.detail = detail
        self.todoDone = max(0, todoDone)
        self.todoTotal = max(0, todoTotal)
        self.startedAtEpoch = startedAtEpoch
        self.updatedAtEpoch = updatedAtEpoch
        self.encrypted = encrypted
        self.sessions = Array(sessions.prefix(LiveActivityArbitrator.maxVisibleSessions))
        self.totalActiveCount = max(0, totalActiveCount)
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let phaseRaw = (try? c.decodeIfPresent(String.self, forKey: .phase)) ?? LiveActivityPhase.running.rawValue
        self.phase = LiveActivityPhase(rawValue: phaseRaw) ?? .running
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.detail = try? c.decodeIfPresent(String.self, forKey: .detail)
        self.todoDone = max(0, (try? c.decodeIfPresent(Int.self, forKey: .todoDone)) ?? 0)
        self.todoTotal = max(0, (try? c.decodeIfPresent(Int.self, forKey: .todoTotal)) ?? 0)
        self.startedAtEpoch = (try? c.decodeIfPresent(Double.self, forKey: .startedAtEpoch)) ?? 0
        self.updatedAtEpoch = (try? c.decodeIfPresent(Double.self, forKey: .updatedAtEpoch)) ?? 0
        self.encrypted = (try? c.decodeIfPresent(Bool.self, forKey: .encrypted)) ?? false
        let decodedSessions = (try? c.decodeIfPresent([LiveActivitySessionItem].self, forKey: .sessions)) ?? []
        self.sessions = Array(decodedSessions.prefix(LiveActivityArbitrator.maxVisibleSessions))
        self.totalActiveCount = max(0, (try? c.decodeIfPresent(Int.self, forKey: .totalActiveCount)) ?? 0)
    }

    /// Only show active todo progress while running with unfinished steps (`done < total`).
    /// Once all todos finish (`done >= total`), drop todo counters and fall back to running / completed UI.
    public var hasTodoProgress: Bool {
        !encrypted && phase == .running && todoTotal > 0 && todoDone < todoTotal
    }

    public var todoFraction: Double {
        guard todoTotal > 0 else { return 0 }
        return min(1.0, max(0.0, Double(todoDone) / Double(todoTotal)))
    }

    /// Resolves the ordered list of sessions (1..3 items) for WidgetKit rendering.
    /// Falls back cleanly to `fallback` static attributes + top-level state when `sessions` is empty
    /// (e.g., legacy single-session `server-v3` APNs updates).
    public func resolvedSessions(fallback: SessionActivityStaticContext) -> [LiveActivitySessionItem] {
        if !sessions.isEmpty {
            return Array(sessions.prefix(LiveActivityArbitrator.maxVisibleSessions))
        }
        let effectiveEncrypted = fallback.encrypted || encrypted
        let effectiveStart = startedAtEpoch > 0 ? startedAtEpoch : fallback.startedAtEpoch
        return [
            LiveActivitySessionItem(
                deviceID: fallback.deviceID,
                deviceName: fallback.deviceName,
                deviceColor: fallback.deviceColor,
                sessionID: effectiveEncrypted ? nil : fallback.sessionID,
                agentID: effectiveEncrypted ? nil : fallback.agentID,
                agentName: effectiveEncrypted ? nil : fallback.agentName,
                title: effectiveEncrypted ? "已加密" : title,
                detail: effectiveEncrypted ? nil : detail,
                phase: phase,
                todoDone: effectiveEncrypted ? 0 : todoDone,
                todoTotal: effectiveEncrypted ? 0 : todoTotal,
                startedAtEpoch: effectiveStart,
                encrypted: effectiveEncrypted
            )
        ]
    }

    /// Primary session rendered in Compact Dynamic Island, Minimal island, and 1-session views.
    public func primarySession(fallback: SessionActivityStaticContext) -> LiveActivitySessionItem {
        resolvedSessions(fallback: fallback)[0]
    }

    /// Number of additional active sessions beyond the visible 3 rows (`"另有 N 个对话运行中"`).
    public func overflowSessionCount(fallback: SessionActivityStaticContext) -> Int {
        let visible = resolvedSessions(fallback: fallback)
        let effectiveTotal = max(totalActiveCount, visible.count)
        return max(0, effectiveTotal - visible.count)
    }

    /// Outer Dynamic Island `keylineTint` phase: lights amber whenever ANY visible row awaits approval,
    /// otherwise reflects the primary session's phase.
    public func effectiveKeylinePhase(fallback: SessionActivityStaticContext) -> LiveActivityPhase {
        let visible = resolvedSessions(fallback: fallback)
        if visible.contains(where: { $0.phase == .waitingApproval }) || phase == .waitingApproval {
            return .waitingApproval
        }
        return visible.first?.phase ?? phase
    }

    /// Compares all user-visible fields while deliberately ignoring `updatedAtEpoch`.
    /// Prevents `LiveActivityCoordinator` from firing redundant `Activity.update(...)` calls
    /// every 1.5s when only the timestamp advanced during streaming.
    public func hasSameVisibleContent(as other: SessionActivityState) -> Bool {
        phase == other.phase
            && title == other.title
            && detail == other.detail
            && todoDone == other.todoDone
            && todoTotal == other.todoTotal
            && startedAtEpoch == other.startedAtEpoch
            && encrypted == other.encrypted
            && sessions == other.sessions
            && totalActiveCount == other.totalActiveCount
    }
}

/// Static attributes fixed when a Live Activity is started.
public struct SessionActivityStaticContext: Codable, Hashable, Sendable {
    public let deviceID: String
    public let deviceName: String
    public let deviceColor: String?
    public let sessionID: String?
    public let agentID: String?
    public let agentName: String?
    public let encrypted: Bool
    public let startedAtEpoch: Double

    public init(
        deviceID: String,
        deviceName: String,
        deviceColor: String?,
        sessionID: String?,
        agentID: String?,
        agentName: String?,
        encrypted: Bool,
        startedAtEpoch: Double
    ) {
        self.deviceID = deviceID
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        // Strict E2EE redline (Decision 2A): never carry session/agent metadata into
        // Live Activity attributes on encrypted devices, even for local updates.
        self.sessionID = encrypted ? nil : sessionID
        self.agentID = encrypted ? nil : agentID
        self.agentName = encrypted ? nil : agentName
        self.encrypted = encrypted
        self.startedAtEpoch = startedAtEpoch
    }

    public var deepLinkURL: URL? {
        LiveActivityDeepLink.url(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted)
    }
}

#if canImport(ActivityKit) && os(iOS)
public struct SessionActivityAttributes: ActivityAttributes, Hashable, Sendable {
    public typealias ContentState = SessionActivityState

    public let deviceID: String
    public let deviceName: String
    public let deviceColor: String?
    public let sessionID: String?
    public let agentID: String?
    public let agentName: String?
    public let encrypted: Bool
    public let startedAtEpoch: Double

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case deviceName = "device_name"
        case deviceColor = "device_color"
        case sessionID = "session_id"
        case agentID = "agent_id"
        case agentName = "agent_name"
        case encrypted
        case startedAtEpoch = "started_at_epoch"
    }

    private enum LegacyCodingKeys: String, CodingKey {
        case deviceID
        case deviceName
        case deviceColor
        case sessionID
        case agentID
        case agentName
        case encrypted
        case startedAtEpoch
    }

    public init(context: SessionActivityStaticContext) {
        self.deviceID = context.deviceID
        self.deviceName = context.deviceName
        self.deviceColor = context.deviceColor
        self.sessionID = context.sessionID
        self.agentID = context.agentID
        self.agentName = context.agentName
        self.encrypted = context.encrypted
        self.startedAtEpoch = context.startedAtEpoch
    }

    /// Defensively decodes both snake_case (future `server-v3` APNs Push-to-Start `event: "start"`)
    /// and legacy camelCase (persisted ActivityKit records from earlier builds), enforcing the E2EE redline.
    public init(from decoder: Decoder) throws {
        let snake = try decoder.container(keyedBy: CodingKeys.self)
        let legacy = try decoder.container(keyedBy: LegacyCodingKeys.self)

        let encrypted =
            (try? snake.decodeIfPresent(Bool.self, forKey: .encrypted))
            ?? (try? legacy.decodeIfPresent(Bool.self, forKey: .encrypted))
            ?? false
        let deviceID =
            (try? snake.decodeIfPresent(String.self, forKey: .deviceID))
            ?? (try? legacy.decodeIfPresent(String.self, forKey: .deviceID))
            ?? ""
        let deviceName =
            (try? snake.decodeIfPresent(String.self, forKey: .deviceName))
            ?? (try? legacy.decodeIfPresent(String.self, forKey: .deviceName))
            ?? "工作设备"
        let deviceColor =
            (try? snake.decodeIfPresent(String.self, forKey: .deviceColor))
            ?? (try? legacy.decodeIfPresent(String.self, forKey: .deviceColor))
        let startedAtEpoch =
            (try? snake.decodeIfPresent(Double.self, forKey: .startedAtEpoch))
            ?? (try? legacy.decodeIfPresent(Double.self, forKey: .startedAtEpoch))
            ?? 0
        let rawSessionID =
            (try? snake.decodeIfPresent(String.self, forKey: .sessionID))
            ?? (try? legacy.decodeIfPresent(String.self, forKey: .sessionID))
        let rawAgentID =
            (try? snake.decodeIfPresent(String.self, forKey: .agentID))
            ?? (try? legacy.decodeIfPresent(String.self, forKey: .agentID))
        let rawAgentName =
            (try? snake.decodeIfPresent(String.self, forKey: .agentName))
            ?? (try? legacy.decodeIfPresent(String.self, forKey: .agentName))

        self.deviceID = deviceID
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        self.encrypted = encrypted
        self.startedAtEpoch = startedAtEpoch
        self.sessionID = encrypted ? nil : rawSessionID
        self.agentID = encrypted ? nil : rawAgentID
        self.agentName = encrypted ? nil : rawAgentName
    }

    public var staticContext: SessionActivityStaticContext {
        SessionActivityStaticContext(
            deviceID: deviceID,
            deviceName: deviceName,
            deviceColor: deviceColor,
            sessionID: sessionID,
            agentID: agentID,
            agentName: agentName,
            encrypted: encrypted,
            startedAtEpoch: startedAtEpoch
        )
    }

    public var deepLinkURL: URL? {
        LiveActivityDeepLink.url(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted)
    }
}
#endif

// MARK: - Privacy Redaction & Payload Normalization

public enum LiveActivityPrivacy {
    public static let maxTitleLength = 80
    /// Multi-session rows are always single-line (`lineLimit(1)`), so 48 characters already exceeds
    /// the widest iPhone display while keeping worst-case 3-row CJK APNs payloads safely under 2 KB.
    public static let maxMultiSessionTitleLength = 48
    public static let maxDetailLength = 100
    /// Default retention window after a turn completes or errors (Decision 3A: 5 minutes).
    public static let postCompletionRetentionSeconds: TimeInterval = 300

    public static func truncate(_ raw: String, limit: Int) -> String {
        let cleaned = raw
            .replacingOccurrences(of: "\r\n", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.count > limit else { return cleaned }
        let idx = cleaned.index(cleaned.startIndex, offsetBy: max(1, limit - 1))
        return String(cleaned[..<idx]) + "…"
    }

    /// Builds one sanitized `LiveActivitySessionItem` enforcing the strict E2EE redline.
    /// Pass `includeDetail: false` for secondary rows (index >= 1) to keep ActivityKit / APNs payloads lean.
    public static func buildSessionItem(
        deviceID: String,
        deviceName: String,
        deviceColor: String?,
        sessionID: String,
        agentID: String?,
        agentName: String?,
        encrypted: Bool,
        phase: LiveActivityPhase,
        rawTitle: String?,
        rawDetail: String?,
        todoDone: Int,
        todoTotal: Int,
        startedAtEpoch: Double,
        includeDetail: Bool = true
    ) -> LiveActivitySessionItem {
        let safeDeviceName = truncate(deviceName.isEmpty ? "工作设备" : deviceName, limit: 40)
        if encrypted {
            return LiveActivitySessionItem(
                deviceID: deviceID,
                deviceName: safeDeviceName,
                deviceColor: deviceColor,
                sessionID: nil,
                agentID: nil,
                agentName: nil,
                title: "已加密",
                detail: nil,
                phase: phase,
                todoDone: 0,
                todoTotal: 0,
                startedAtEpoch: startedAtEpoch,
                encrypted: true
            )
        }

        let trimmedTitle = (rawTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let displayTitle = truncate(trimmedTitle.isEmpty ? "正在处理对话" : trimmedTitle, limit: maxTitleLength)
        let keepActiveTodos = (phase == .running && todoTotal > 0 && todoDone < todoTotal)
        let detailValue: String? = {
            guard includeDetail else { return nil }
            if let raw = rawDetail?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
                // Avoid duplicating the top-right "正在运行" status pill in the bottom detail row.
                if phase == .running && (raw == "正在运行" || raw == "正在运行…" || raw == "正在运行...") {
                    return nil
                }
                return truncate(raw, limit: maxDetailLength)
            }
            switch phase {
            case .waitingApproval:
                return "Agent 等待你的确认 · 轻点前往审批"
            case .completed:
                return todoTotal > 0 ? "全部 \(todoTotal) 项步骤已完成 · 轻点查看回复" : "回复已完成 · 轻点查看结果"
            case .error:
                return "执行出错 · 轻点查看详情"
            case .running:
                return nil
            }
        }()

        return LiveActivitySessionItem(
            deviceID: deviceID,
            deviceName: safeDeviceName,
            deviceColor: deviceColor,
            sessionID: sessionID,
            agentID: agentID,
            agentName: agentName.map { truncate($0, limit: 32) },
            title: displayTitle,
            detail: detailValue,
            phase: phase,
            todoDone: keepActiveTodos ? max(0, todoDone) : 0,
            todoTotal: keepActiveTodos ? max(0, todoTotal) : 0,
            startedAtEpoch: startedAtEpoch,
            encrypted: false
        )
    }

    /// Builds a strictly sanitized single-session `(context, state)` pair that enforces the E2EE redline
    /// identically for both local ActivityKit updates and server APNs registration.
    public static func buildSanitized(
        deviceID: String,
        deviceName: String,
        deviceColor: String?,
        sessionID: String,
        agentID: String?,
        agentName: String?,
        encrypted: Bool,
        phase: LiveActivityPhase,
        rawTitle: String?,
        rawDetail: String?,
        todoDone: Int,
        todoTotal: Int,
        startedAtEpoch: Double,
        updatedAtEpoch: Double
    ) -> (context: SessionActivityStaticContext, state: SessionActivityState) {
        let item = buildSessionItem(
            deviceID: deviceID,
            deviceName: deviceName,
            deviceColor: deviceColor,
            sessionID: sessionID,
            agentID: agentID,
            agentName: agentName,
            encrypted: encrypted,
            phase: phase,
            rawTitle: rawTitle,
            rawDetail: rawDetail,
            todoDone: todoDone,
            todoTotal: todoTotal,
            startedAtEpoch: startedAtEpoch,
            includeDetail: true
        )
        return buildMultiSession(items: [item], totalActiveCount: 1, updatedAtEpoch: updatedAtEpoch)!
    }

    /// Builds a sanitized multi-session `(context, state)` pair from 1..3 ordered `LiveActivitySessionItem`s
    /// (index 0 is the primary session mirrored into top-level `state` and `context` for 100% legacy parity).
    public static func buildMultiSession(
        items: [LiveActivitySessionItem],
        totalActiveCount: Int,
        updatedAtEpoch: Double
    ) -> (context: SessionActivityStaticContext, state: SessionActivityState)? {
        let capped = Array(items.prefix(LiveActivityArbitrator.maxVisibleSessions))
        guard !capped.isEmpty else { return nil }
        let isMultiRow = capped.count > 1

        // Single-session mode preserves `detail` (for Lock Screen & Expanded single-session cards).
        // Multi-session mode renders compact single-line rows without `detail`, so stripping `detail`
        // and tightening row titles to 48 chars keeps worst-case 3-row CJK payloads well below 2 KB
        // (leaving ample headroom inside Apple's 4,096-byte APNs Push-to-Start / Update limit).
        let normalizedItems: [LiveActivitySessionItem] = capped.map { item in
            guard isMultiRow else { return item }
            var compact = item
            compact.detail = nil
            if !compact.encrypted {
                compact.title = truncate(compact.title, limit: maxMultiSessionTitleLength)
            }
            return compact
        }
        let primary = normalizedItems[0]

        let context = SessionActivityStaticContext(
            deviceID: primary.deviceID,
            deviceName: primary.deviceName,
            deviceColor: primary.deviceColor,
            sessionID: primary.sessionID,
            agentID: primary.agentID,
            agentName: primary.agentName,
            encrypted: primary.encrypted,
            startedAtEpoch: primary.startedAtEpoch
        )
        let state = SessionActivityState(
            phase: primary.phase,
            title: primary.title,
            detail: primary.detail,
            todoDone: primary.todoDone,
            todoTotal: primary.todoTotal,
            startedAtEpoch: primary.startedAtEpoch,
            updatedAtEpoch: updatedAtEpoch,
            encrypted: primary.encrypted,
            sessions: normalizedItems,
            totalActiveCount: max(totalActiveCount, normalizedItems.count)
        )
        return (context, state)
    }
}

// MARK: - Deep-Link Routing (`agents-anywhere://`)

public enum LiveActivityDeepLinkTarget: Equatable, Hashable, Sendable {
    case session(deviceID: String, sessionID: String)
    case device(deviceID: String)
}

public enum LiveActivityDeepLink {
    public static let scheme = "agents-anywhere"

    public static func url(deviceID: String, sessionID: String?, encrypted: Bool) -> URL? {
        guard !deviceID.isEmpty else { return nil }
        var components = URLComponents()
        components.scheme = scheme
        if !encrypted, let sessionID, !sessionID.isEmpty {
            components.host = "session"
            components.queryItems = [
                URLQueryItem(name: "device_id", value: deviceID),
                URLQueryItem(name: "session_id", value: sessionID),
            ]
        } else {
            components.host = "device"
            components.queryItems = [
                URLQueryItem(name: "device_id", value: deviceID),
            ]
        }
        return components.url
    }

    public static func parse(_ url: URL) -> LiveActivityDeepLinkTarget? {
        guard url.scheme?.lowercased() == scheme,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = components.host?.lowercased()
        else { return nil }

        let query = Dictionary(
            uniqueKeysWithValues: (components.queryItems ?? []).compactMap { item -> (String, String)? in
                guard let value = item.value, !value.isEmpty else { return nil }
                return (item.name, value)
            }
        )
        switch host {
        case "session":
            guard let deviceID = query["device_id"], let sessionID = query["session_id"] else { return nil }
            return .session(deviceID: deviceID, sessionID: sessionID)
        case "device":
            guard let deviceID = query["device_id"] else { return nil }
            return .device(deviceID: deviceID)
        default:
            return nil
        }
    }
}

// MARK: - Priority Arbitration (Primary: Manual Pin > Recently Opened Active > Waiting Approval > Recent Active)

public struct LiveActivityCandidate: Hashable, Sendable {
    public let deviceID: String
    public let sessionID: String
    public let phase: LiveActivityPhase
    public let updatedAtEpoch: Double
    public let isForegroundObserved: Bool
    /// Timestamp when the user last opened/viewed this conversation on this device (`nil` if never opened).
    public let lastOpenedAtEpoch: Double?
    public let encrypted: Bool

    public init(
        deviceID: String,
        sessionID: String,
        phase: LiveActivityPhase,
        updatedAtEpoch: Double,
        isForegroundObserved: Bool = false,
        lastOpenedAtEpoch: Double? = nil,
        encrypted: Bool = false
    ) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.phase = phase
        self.updatedAtEpoch = updatedAtEpoch
        self.isForegroundObserved = isForegroundObserved
        self.lastOpenedAtEpoch = lastOpenedAtEpoch
        self.encrypted = encrypted
    }

    public var key: String { "\(deviceID):\(sessionID)" }
}

public struct LiveActivitySelectionResult: Equatable, Sendable {
    /// Up to `maxCount` ordered candidates (`ordered.first` is the Compact primary session).
    public let ordered: [LiveActivityCandidate]
    /// Total deduplicated active/waiting candidates before slicing to `maxCount`.
    public let totalActiveCount: Int

    public init(ordered: [LiveActivityCandidate], totalActiveCount: Int) {
        self.ordered = ordered
        self.totalActiveCount = totalActiveCount
    }

    public var primary: LiveActivityCandidate? { ordered.first }
}

public enum LiveActivityArbitrator {
    public static let maxVisibleSessions = 3

    /// Selects up to `maxCount` ordered candidates for multi-session Dynamic Island & Lock Screen:
    ///
    /// **Primary (index 0 — Compact island & Expanded row 1)**:
    /// 1. Manually pinned session (`pinnedKey`), if present in `candidates`
    /// 2. Most recently opened session that is still active/waiting (`lastOpenedAtEpoch != nil` or `isForegroundObserved`)
    /// 3. Fallback when no recently opened session is active: `waitingApproval` first, then most recently updated running session
    ///
    /// **Remaining rows (index 1 ..< `maxCount`)**:
    /// - Other active/waiting sessions ordered by `waitingApproval` first, then most recently updated (`updatedAtEpoch` desc).
    ///
    /// **Encrypted privacy deduplication**:
    /// - Multiple active sessions on the same `encrypted == true` device collapse into one representative
    ///   (keeping highest priority: pinned > waitingApproval > most recently opened > most recently updated)
    ///   so encrypted devices never leak session count or duplicate identical `"已加密"` rows.
    public static func selectOrdered(
        from candidates: [LiveActivityCandidate],
        pinnedKey: String?,
        maxCount: Int = maxVisibleSessions
    ) -> LiveActivitySelectionResult {
        guard maxCount > 0 else {
            return LiveActivitySelectionResult(ordered: [], totalActiveCount: 0)
        }

        let pinnedCandidate = pinnedKey.flatMap { pk in candidates.first(where: { $0.key == pk }) }
        var eligible = candidates.filter { !$0.phase.isTerminal }
        if let pinnedCandidate, !eligible.contains(where: { $0.key == pinnedCandidate.key }) {
            eligible.append(pinnedCandidate)
        }
        guard !eligible.isEmpty else {
            return LiveActivitySelectionResult(ordered: [], totalActiveCount: 0)
        }

        let deduped = deduplicateEncryptedByDevice(eligible, pinnedKey: pinnedKey)
        guard !deduped.isEmpty else {
            return LiveActivitySelectionResult(ordered: [], totalActiveCount: 0)
        }

        let primary = pickPrimary(from: deduped, pinnedKey: pinnedKey)
        let rest = deduped
            .filter { $0.key != primary.key && !$0.phase.isTerminal }
            .sorted { lhs, rhs in
                secondarySortBefore(lhs, rhs)
            }

        let ordered = [primary] + Array(rest.prefix(max(0, maxCount - 1)))
        let activeCount = deduped.filter { !$0.phase.isTerminal }.count
        return LiveActivitySelectionResult(
            ordered: ordered,
            totalActiveCount: max(activeCount, ordered.count)
        )
    }

    /// Selects the single highest-priority candidate (equivalent to `selectOrdered(...).primary`).
    public static func selectPrimary(
        from candidates: [LiveActivityCandidate],
        pinnedKey: String?
    ) -> LiveActivityCandidate? {
        selectOrdered(from: candidates, pinnedKey: pinnedKey, maxCount: 1).primary
    }

    private static func pickPrimary(
        from candidates: [LiveActivityCandidate],
        pinnedKey: String?
    ) -> LiveActivityCandidate {
        if let pinnedKey, let pinned = candidates.first(where: { $0.key == pinnedKey }) {
            return pinned
        }

        // Tier 2: Most recently opened active/waiting conversation.
        let openedActive = candidates.filter {
            !$0.phase.isTerminal && ($0.lastOpenedAtEpoch != nil || $0.isForegroundObserved)
        }
        if let bestOpened = openedActive.max(by: { lhs, rhs in
            let lOpened = effectiveOpenedEpoch(lhs)
            let rOpened = effectiveOpenedEpoch(rhs)
            if lOpened != rOpened { return lOpened < rOpened }
            if lhs.isForegroundObserved != rhs.isForegroundObserved {
                return !lhs.isForegroundObserved && rhs.isForegroundObserved
            }
            let lPhase = phaseScore(lhs.phase)
            let rPhase = phaseScore(rhs.phase)
            if lPhase != rPhase { return lPhase < rPhase }
            if lhs.updatedAtEpoch != rhs.updatedAtEpoch { return lhs.updatedAtEpoch < rhs.updatedAtEpoch }
            return lhs.key > rhs.key
        }) {
            return bestOpened
        }

        // Tier 3: Fallback when no recently opened conversation is active — waitingApproval first, then most recent.
        return candidates.sorted { secondarySortBefore($0, $1) }[0]
    }

    private static func deduplicateEncryptedByDevice(
        _ candidates: [LiveActivityCandidate],
        pinnedKey: String?
    ) -> [LiveActivityCandidate] {
        var result: [LiveActivityCandidate] = []
        var encryptedByDevice: [String: LiveActivityCandidate] = [:]

        for candidate in candidates {
            if !candidate.encrypted {
                result.append(candidate)
                continue
            }
            if let existing = encryptedByDevice[candidate.deviceID] {
                if encryptedRepresentativeBeats(candidate, existing, pinnedKey: pinnedKey) {
                    encryptedByDevice[candidate.deviceID] = candidate
                }
            } else {
                encryptedByDevice[candidate.deviceID] = candidate
            }
        }
        result.append(contentsOf: encryptedByDevice.values)
        return result
    }

    private static func encryptedRepresentativeBeats(
        _ lhs: LiveActivityCandidate,
        _ rhs: LiveActivityCandidate,
        pinnedKey: String?
    ) -> Bool {
        let lPinned = (pinnedKey == lhs.key)
        let rPinned = (pinnedKey == rhs.key)
        if lPinned != rPinned { return lPinned }

        let lPhase = phaseScore(lhs.phase)
        let rPhase = phaseScore(rhs.phase)
        if lPhase != rPhase { return lPhase > rPhase }

        let lOpened = effectiveOpenedEpoch(lhs)
        let rOpened = effectiveOpenedEpoch(rhs)
        if lOpened != rOpened { return lOpened > rOpened }

        return lhs.updatedAtEpoch > rhs.updatedAtEpoch
    }

    private static func effectiveOpenedEpoch(_ candidate: LiveActivityCandidate) -> Double {
        if let opened = candidate.lastOpenedAtEpoch {
            return opened
        }
        return candidate.isForegroundObserved ? candidate.updatedAtEpoch : -Double.greatestFiniteMagnitude
    }

    private static func phaseScore(_ phase: LiveActivityPhase) -> Int {
        switch phase {
        case .waitingApproval: return 300
        case .running: return 200
        case .completed, .error: return 100
        }
    }

    private static func secondarySortBefore(_ lhs: LiveActivityCandidate, _ rhs: LiveActivityCandidate) -> Bool {
        let lPhase = phaseScore(lhs.phase)
        let rPhase = phaseScore(rhs.phase)
        if lPhase != rPhase { return lPhase > rPhase }
        if lhs.updatedAtEpoch != rhs.updatedAtEpoch { return lhs.updatedAtEpoch > rhs.updatedAtEpoch }
        let lOpened = effectiveOpenedEpoch(lhs)
        let rOpened = effectiveOpenedEpoch(rhs)
        if lOpened != rOpened { return lOpened > rOpened }
        return lhs.key < rhs.key
    }
}

// MARK: - Live Activity Lifecycle State-Machine Planner (Zero Deadlock / Zombie Protection)

public struct LiveActivityTrackedSnapshot: Equatable, Sendable {
    public var activeActivityID: String?
    public var activeSessionKey: String?
    public var activeContext: SessionActivityStaticContext?
    public var activeState: SessionActivityState?
    public var retainedEndedActivityID: String?

    public init(
        activeActivityID: String? = nil,
        activeSessionKey: String? = nil,
        activeContext: SessionActivityStaticContext? = nil,
        activeState: SessionActivityState? = nil,
        retainedEndedActivityID: String? = nil
    ) {
        self.activeActivityID = activeActivityID
        self.activeSessionKey = activeSessionKey
        self.activeContext = activeContext
        self.activeState = activeState
        self.retainedEndedActivityID = retainedEndedActivityID
    }
}

public enum LiveActivityStartOrUpdatePlan: Equatable, Sendable {
    /// Update the existing live `.active` Activity in-place (supports switching primary or updating multi-session rows without recreate).
    case updateInPlace(activityID: String)
    /// Dismiss any dead/retained/mismatched Activity IDs and request a fresh foreground Activity.
    case replaceAndRequest(idsToEnd: [String])
    /// Starting a new Activity is required, but app is backgrounded (`Activity.request` is foreground-only).
    case deferUntilForeground(idsToEnd: [String])
}

public enum LiveActivityLifecyclePlanner {
    /// Decides whether `startOrUpdate` can safely update an existing Activity in-place or must
    /// clean up stale/ended/retained IDs and call `Activity.request()` for a brand-new Live Activity.
    ///
    /// Critical invariants:
    /// 1. NEVER calls `act.update` on a non-`.active` Activity (e.g., ended by APNs `event: "end"`,
    ///    dismissed by user, or previously passed to `act.end(..., dismissalPolicy: .after(...))`).
    /// 2. NEVER reuses an Activity whose tracked state is already terminal (`completed`/`error`).
    /// 3. When an `.active` non-terminal Activity exists, updates it in-place even when switching primary
    ///    session or adding/removing secondary rows (because `SessionLiveActivityWidget` renders from
    ///    `state.sessions`), avoiding unnecessary Activity teardown/recreate in both foreground and background.
    /// 4. Always includes any lingering `retainedEndedActivityID` in `idsToEnd` when starting a new turn.
    public static func planStartOrUpdate(
        tracked: LiveActivityTrackedSnapshot,
        targetKey: String,
        targetContext: SessionActivityStaticContext,
        isSystemActivityActive: Bool,
        isAppForeground: Bool
    ) -> LiveActivityStartOrUpdatePlan {
        if let currentID = tracked.activeActivityID,
           isSystemActivityActive,
           tracked.activeState?.phase.isTerminal != true
        {
            return .updateInPlace(activityID: currentID)
        }

        var idsToEnd: [String] = []
        if let currentID = tracked.activeActivityID {
            idsToEnd.append(currentID)
        }
        if let retainedID = tracked.retainedEndedActivityID, !idsToEnd.contains(retainedID) {
            idsToEnd.append(retainedID)
        }
        return isAppForeground
            ? .replaceAndRequest(idsToEnd: idsToEnd)
            : .deferUntilForeground(idsToEnd: idsToEnd)
    }

    /// Returns `true` when a turn ending should dismiss the Live Activity immediately instead of
    /// leaving a 5-minute「已完成」retention banner (viewing now, locally interrupted, or
    /// cross-device manual interrupt recorded on/after this turn started).
    public static func shouldDismissImmediatelyOnTurnEnd(
        isViewingNow: Bool,
        isLocallyInterrupted: Bool,
        lastInterruptedAtEpoch: Double?,
        turnStartedAtEpoch: Double
    ) -> Bool {
        if isViewingNow || isLocallyInterrupted {
            return true
        }
        if let interruptedAt = lastInterruptedAtEpoch,
           interruptedAt > 0,
           interruptedAt >= turnStartedAtEpoch - 2.0
        {
            return true
        }
        return false
    }
}

public enum LiveActivityAlertSoundName {
    /// Bundled 50 ms silent CAF audio at app bundle root (`aa-silent.caf`).
    /// Used when expanding the Dynamic Island on Todo progress updates (or when notification sound is muted)
    /// because ActivityKit `AlertConfiguration` / APNs `aps.alert` require a sound to trigger expansion.
    public static let silent = "aa-silent.caf"
}

public enum LiveActivityAlertReason: String, Equatable, Hashable, Sendable {
    case waitingApproval = "waiting_approval"
    case completed
    case error
    case progress
}

public struct LiveActivityAlertDecision: Equatable, Hashable, Sendable {
    public let reason: LiveActivityAlertReason
    public let title: String
    public let body: String
    /// `true` plays the system default notification sound; `false` uses `LiveActivityAlertSoundName.silent`
    /// so the Dynamic Island expands without ringing.
    public let playsDefaultSound: Bool
    public let targetDeviceID: String
    public let targetSessionID: String?
    public let targetEncrypted: Bool

    public var soundFilename: String? {
        playsDefaultSound ? nil : LiveActivityAlertSoundName.silent
    }

    public init(
        reason: LiveActivityAlertReason,
        title: String,
        body: String,
        playsDefaultSound: Bool,
        targetDeviceID: String,
        targetSessionID: String?,
        targetEncrypted: Bool
    ) {
        self.reason = reason
        self.title = title
        self.body = body
        self.playsDefaultSound = playsDefaultSound
        self.targetDeviceID = targetDeviceID
        self.targetSessionID = targetEncrypted ? nil : targetSessionID
        self.targetEncrypted = targetEncrypted
    }
}

public struct LiveActivityAlertPreferences: Equatable, Hashable, Sendable {
    public var expandOnProgress: Bool
    public var notifyOnApproval: Bool
    public var notifyOnComplete: Bool
    public var notifyOnError: Bool
    public var soundEnabled: Bool
    public var progressCooldownSeconds: TimeInterval

    public init(
        expandOnProgress: Bool = false,
        notifyOnApproval: Bool = true,
        notifyOnComplete: Bool = true,
        notifyOnError: Bool = true,
        soundEnabled: Bool = true,
        progressCooldownSeconds: TimeInterval = 5.0
    ) {
        self.expandOnProgress = expandOnProgress
        self.notifyOnApproval = notifyOnApproval
        self.notifyOnComplete = notifyOnComplete
        self.notifyOnError = notifyOnError
        self.soundEnabled = soundEnabled
        self.progressCooldownSeconds = max(0, progressCooldownSeconds)
    }
}

public enum LiveActivityAlertPlanner {
    /// Decides whether a Live Activity state transition should attach an `AlertConfiguration`
    /// so iOS automatically expands the Dynamic Island (and replaces duplicate local banners):
    ///
    /// 1. `completed` / `error` transitions always expand (respecting `notifyOnComplete` / `notifyOnError`).
    /// 2. Any visible row newly entering `waiting_approval` always expands (respecting `notifyOnApproval`).
    /// 3. Running Todo counter advances (`todoDone` / `todoTotal` change, ignoring pure detail text tweaks)
    ///    expand silently (`aa-silent.caf`) ONLY when `expandOnProgress` is enabled and cooldown elapsed.
    /// 4. Strict E2EE redline: encrypted devices never include session title, agent name, or todo counts.
    public static func evaluate(
        previousState: SessionActivityState?,
        nextState: SessionActivityState,
        fallbackContext: SessionActivityStaticContext,
        preferences: LiveActivityAlertPreferences,
        nowEpoch: Double,
        lastProgressAlertEpoch: Double?
    ) -> LiveActivityAlertDecision? {
        let nextRows = nextState.resolvedSessions(fallback: fallbackContext)
        guard let primary = nextRows.first else { return nil }
        let prevRows = previousState?.resolvedSessions(fallback: fallbackContext) ?? []
        let prevByID = Dictionary(prevRows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

        // 1. Terminal completion / error transitions
        if nextState.phase == .completed, previousState?.phase != .completed {
            guard preferences.notifyOnComplete else { return nil }
            let encrypted = primary.encrypted || nextState.encrypted
            return LiveActivityAlertDecision(
                reason: .completed,
                title: encrypted ? "Agents Anywhere" : "回复已完成",
                body: encrypted
                    ? "加密设备有新动态，请打开应用查看。"
                    : formatAlertBody(title: primary.title, deviceName: primary.deviceName),
                playsDefaultSound: preferences.soundEnabled,
                targetDeviceID: primary.deviceID,
                targetSessionID: primary.sessionID,
                targetEncrypted: encrypted
            )
        }

        if nextState.phase == .error, previousState?.phase != .error {
            guard preferences.notifyOnError else { return nil }
            let encrypted = primary.encrypted || nextState.encrypted
            return LiveActivityAlertDecision(
                reason: .error,
                title: encrypted ? "Agents Anywhere" : "运行出错",
                body: encrypted
                    ? "加密设备有新动态，请打开应用查看。"
                    : formatAlertBody(title: primary.title, deviceName: primary.deviceName),
                playsDefaultSound: preferences.soundEnabled,
                targetDeviceID: primary.deviceID,
                targetSessionID: primary.sessionID,
                targetEncrypted: encrypted
            )
        }

        // 2. Any visible row newly entering `.waitingApproval`
        if preferences.notifyOnApproval,
           let newlyWaiting = nextRows.first(where: { row in
               row.phase == .waitingApproval && prevByID[row.id]?.phase != .waitingApproval
           })
        {
            return LiveActivityAlertDecision(
                reason: .waitingApproval,
                title: newlyWaiting.encrypted ? "Agents Anywhere" : "等待审批",
                body: newlyWaiting.encrypted
                    ? "加密设备有新动态，请打开应用查看。"
                    : formatAlertBody(title: newlyWaiting.title, deviceName: newlyWaiting.deviceName),
                playsDefaultSound: preferences.soundEnabled,
                targetDeviceID: newlyWaiting.deviceID,
                targetSessionID: newlyWaiting.sessionID,
                targetEncrypted: newlyWaiting.encrypted
            )
        }

        // 3. Optional silent expansion on Todo counter progress (never rings, ignores detail-only tweaks)
        guard preferences.expandOnProgress, previousState != nil else { return nil }
        if let lastProgressAlertEpoch,
           nowEpoch - lastProgressAlertEpoch < preferences.progressCooldownSeconds
        {
            return nil
        }

        if let progressedRow = nextRows.first(where: { row in
            guard !row.encrypted, row.hasTodoProgress else { return false }
            guard let prev = prevByID[row.id] else {
                // Newly added row already carrying active todo counters
                return row.todoTotal > 0
            }
            return row.todoDone != prev.todoDone || row.todoTotal != prev.todoTotal
        }) {
            let shortTitle = LiveActivityPrivacy.truncate(progressedRow.title, limit: 40)
            let bodyText = progressedRow.detail
                ?? (progressedRow.subtitleText.isEmpty ? "任务进度已更新" : progressedRow.subtitleText)
            return LiveActivityAlertDecision(
                reason: .progress,
                title: "\(progressedRow.todoDone)/\(progressedRow.todoTotal) · \(shortTitle)",
                body: bodyText,
                playsDefaultSound: false,
                targetDeviceID: progressedRow.deviceID,
                targetSessionID: progressedRow.sessionID,
                targetEncrypted: false
            )
        }

        return nil
    }

    private static func formatAlertBody(title: String, deviceName: String) -> String {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanDevice = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanTitle.isEmpty && !cleanDevice.isEmpty {
            return "\(cleanTitle) · \(cleanDevice)"
        }
        return !cleanTitle.isEmpty ? cleanTitle : cleanDevice
    }
}

// MARK: - Server APNs Live Activity Registration Models (`PUT/DELETE /push/live-activity`)

public struct PutLiveActivityTokenRequest: Encodable, Hashable, Sendable {
    public let clientID: String
    public let activityID: String
    public let pushToken: String
    public let deviceID: String
    public let sessionID: String?
    public let encrypted: Bool
    public let deviceName: String
    public let deviceColor: String?
    public let title: String?
    public let agentID: String?
    public let agentName: String?
    public let startedAtEpoch: Double
    public let todoDone: Int
    public let todoTotal: Int
    public let apnsEnvironment: String
    /// Optional v3.x server hint: when `true`, APNs `progress` pushes include a silent `aps.alert` (`aa-silent.caf`).
    public let expandOnProgress: Bool?
    /// Optional v3.x server hint: when `true`, APNs `approval`/`activity`/`error` expand the island and skip duplicate banners on this `client_id`.
    public let expandOnAlerts: Bool?
    /// Optional v3.x server hint: respects the user's notification sound toggle when building APNs Live Activity alerts.
    public let alertSoundEnabled: Bool?

    enum CodingKeys: String, CodingKey {
        case clientID = "client_id"
        case activityID = "activity_id"
        case pushToken = "push_token"
        case deviceID = "device_id"
        case sessionID = "session_id"
        case encrypted
        case deviceName = "device_name"
        case deviceColor = "device_color"
        case title
        case agentID = "agent_id"
        case agentName = "agent_name"
        case startedAtEpoch = "started_at_epoch"
        case todoDone = "todo_done"
        case todoTotal = "todo_total"
        case apnsEnvironment = "apns_environment"
        case expandOnProgress = "expand_on_progress"
        case expandOnAlerts = "expand_on_alerts"
        case alertSoundEnabled = "alert_sound_enabled"
    }

    public init(
        clientID: String,
        activityID: String,
        pushToken: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState,
        apnsEnvironment: String,
        expandOnProgress: Bool? = nil,
        expandOnAlerts: Bool? = nil,
        alertSoundEnabled: Bool? = nil
    ) {
        self.clientID = clientID
        self.activityID = activityID
        self.pushToken = pushToken
        self.deviceID = context.deviceID
        self.sessionID = context.encrypted ? nil : context.sessionID
        self.encrypted = context.encrypted
        self.deviceName = context.deviceName
        self.deviceColor = context.deviceColor
        // Enforce strict E2EE redline before bytes ever leave the iPhone.
        self.title = context.encrypted ? nil : state.title
        self.agentID = context.encrypted ? nil : context.agentID
        self.agentName = context.encrypted ? nil : context.agentName
        self.startedAtEpoch = context.startedAtEpoch
        self.todoDone = context.encrypted ? 0 : state.todoDone
        self.todoTotal = context.encrypted ? 0 : state.todoTotal
        self.apnsEnvironment = apnsEnvironment
        self.expandOnProgress = expandOnProgress
        self.expandOnAlerts = expandOnAlerts
        self.alertSoundEnabled = alertSoundEnabled
    }

    public var hasExtendedFields: Bool {
        expandOnProgress != nil || expandOnAlerts != nil || alertSoundEnabled != nil
    }

    /// Returns a legacy-compatible copy omitting extended fields for older `server-v3` (`extra="forbid"`).
    public func strippingExtendedFields() -> PutLiveActivityTokenRequest {
        PutLiveActivityTokenRequest(
            clientID: clientID,
            activityID: activityID,
            pushToken: pushToken,
            deviceID: deviceID,
            sessionID: sessionID,
            encrypted: encrypted,
            deviceName: deviceName,
            deviceColor: deviceColor,
            title: title,
            agentID: agentID,
            agentName: agentName,
            startedAtEpoch: startedAtEpoch,
            todoDone: todoDone,
            todoTotal: todoTotal,
            apnsEnvironment: apnsEnvironment,
            expandOnProgress: nil,
            expandOnAlerts: nil,
            alertSoundEnabled: nil
        )
    }

    private init(
        clientID: String,
        activityID: String,
        pushToken: String,
        deviceID: String,
        sessionID: String?,
        encrypted: Bool,
        deviceName: String,
        deviceColor: String?,
        title: String?,
        agentID: String?,
        agentName: String?,
        startedAtEpoch: Double,
        todoDone: Int,
        todoTotal: Int,
        apnsEnvironment: String,
        expandOnProgress: Bool?,
        expandOnAlerts: Bool?,
        alertSoundEnabled: Bool?
    ) {
        self.clientID = clientID
        self.activityID = activityID
        self.pushToken = pushToken
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.encrypted = encrypted
        self.deviceName = deviceName
        self.deviceColor = deviceColor
        self.title = title
        self.agentID = agentID
        self.agentName = agentName
        self.startedAtEpoch = startedAtEpoch
        self.todoDone = todoDone
        self.todoTotal = todoTotal
        self.apnsEnvironment = apnsEnvironment
        self.expandOnProgress = expandOnProgress
        self.expandOnAlerts = expandOnAlerts
        self.alertSoundEnabled = alertSoundEnabled
    }
}

public struct PutLiveActivityTokenResponse: Decodable, Hashable, Sendable {
    public let ok: Bool
    public let ttlSeconds: Int?

    enum CodingKeys: String, CodingKey {
        case ok
        case ttlSeconds = "ttl_seconds"
    }
}

public struct DeleteLiveActivityTokenResponse: Decodable, Hashable, Sendable {
    public let ok: Bool
}
