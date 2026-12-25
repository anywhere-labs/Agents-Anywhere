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
    case waitingQuestion = "waiting_question"
    case completed
    case error

    public var isTerminal: Bool {
        self == .completed || self == .error
    }

    public var isWaiting: Bool {
        self == .waitingApproval || self == .waitingQuestion
    }
}

/// Transient spotlight metadata attached to `SessionActivityState.alert_focus` when a manually pinned
/// session (slot 0) stays anchored while another session (e.g. slot 1) requires approval or has a question.
/// Matches `server-v3/aa_control/infra/push/payload.py` (`_sanitize_live_activity_alert_focus`) 1:1.
public struct LiveActivityAlertFocus: Codable, Hashable, Sendable {
    public var deviceID: String
    public var sessionID: String?
    public var eventType: String
    public var title: String
    public var detail: String?
    public var eventID: String?
    public var encrypted: Bool

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case sessionID = "session_id"
        case eventType = "event_type"
        case phase
        case title
        case detail
        case eventID = "event_id"
        case encrypted
    }

    public init(
        deviceID: String,
        sessionID: String? = nil,
        eventType: String = "approval",
        title: String,
        detail: String? = nil,
        eventID: String? = nil,
        encrypted: Bool = false
    ) {
        self.deviceID = deviceID
        self.encrypted = encrypted
        self.eventType = eventType
        self.eventID = eventID
        if encrypted {
            self.sessionID = nil
            self.title = E2EENotificationRedaction.liveActivityTitle
            self.detail = nil
        } else {
            self.sessionID = sessionID
            self.title = title
            self.detail = detail
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let deviceID = (try? c.decodeIfPresent(String.self, forKey: .deviceID)) ?? ""
        let encrypted = (try? c.decodeIfPresent(Bool.self, forKey: .encrypted)) ?? false
        let rawEventType = try? c.decodeIfPresent(String.self, forKey: .eventType)
        let rawPhase = try? c.decodeIfPresent(String.self, forKey: .phase)
        let resolvedEventType: String = {
            if let ev = rawEventType?.trimmingCharacters(in: .whitespacesAndNewlines), !ev.isEmpty {
                return ev
            }
            if rawPhase == LiveActivityPhase.waitingQuestion.rawValue {
                return "question"
            }
            return "approval"
        }()
        let eventID = try? c.decodeIfPresent(String.self, forKey: .eventID)
        if encrypted {
            self.init(
                deviceID: deviceID,
                sessionID: nil,
                eventType: resolvedEventType,
                title: E2EENotificationRedaction.liveActivityTitle,
                detail: nil,
                eventID: eventID,
                encrypted: true
            )
        } else {
            self.init(
                deviceID: deviceID,
                sessionID: try? c.decodeIfPresent(String.self, forKey: .sessionID),
                eventType: resolvedEventType,
                title: (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "",
                detail: try? c.decodeIfPresent(String.self, forKey: .detail),
                eventID: eventID,
                encrypted: false
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(deviceID, forKey: .deviceID)
        try c.encode(encrypted ? nil : sessionID, forKey: .sessionID)
        try c.encode(eventType, forKey: .eventType)
        try c.encode(encrypted ? E2EENotificationRedaction.liveActivityTitle : title, forKey: .title)
        try c.encode(encrypted ? nil : detail, forKey: .detail)
        try c.encodeIfPresent(eventID, forKey: .eventID)
        try c.encode(encrypted, forKey: .encrypted)
    }

    public var phase: LiveActivityPhase {
        switch eventType.lowercased() {
        case "question", "waiting_question":
            return .waitingQuestion
        case "error":
            return .error
        case "activity", "completed":
            return .completed
        default:
            return .waitingApproval
        }
    }

    public var deepLinkURL: URL? {
        LiveActivityDeepLink.url(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted)
    }

    public var url: URL? { deepLinkURL }

    public var sessionKey: String {
        if !encrypted, let sessionID, !sessionID.isEmpty {
            return "\(deviceID):\(sessionID)"
        }
        return "\(deviceID):encrypted"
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
    /// Transient spotlight target when a manually pinned session stays in slot 0 while another session needs approval/question.
    public var alertFocus: LiveActivityAlertFocus?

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
        case alertFocus = "alert_focus"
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
        totalActiveCount: Int = 0,
        alertFocus: LiveActivityAlertFocus? = nil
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
        self.alertFocus = alertFocus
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
        self.alertFocus = try? c.decodeIfPresent(LiveActivityAlertFocus.self, forKey: .alertFocus)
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

    /// Outer Dynamic Island `keylineTint` phase: spotlights `alertFocus` / any approval row first,
    /// then any non-blocking question row, otherwise reflects the primary session's phase.
    public func effectiveKeylinePhase(fallback: SessionActivityStaticContext) -> LiveActivityPhase {
        let visible = resolvedSessions(fallback: fallback)
        if alertFocus?.phase == .waitingApproval
            || visible.contains(where: { $0.phase == .waitingApproval })
            || phase == .waitingApproval
        {
            return .waitingApproval
        }
        if alertFocus?.phase == .waitingQuestion
            || visible.contains(where: { $0.phase == .waitingQuestion })
            || phase == .waitingQuestion
        {
            return .waitingQuestion
        }
        return visible.first?.phase ?? phase
    }

    /// Compact / Minimal Dynamic Island spotlight phase: prefers `alertFocus` (e.g. pinned A + B needs approval/question),
    /// otherwise reflects the primary session in slot 0.
    public func effectiveCompactPhase(fallback: SessionActivityStaticContext) -> LiveActivityPhase {
        if let alertFocus {
            return alertFocus.phase
        }
        return primarySession(fallback: fallback).phase
    }

    /// Deep-link URL when tapping the Live Activity container (Dynamic Island / Lock Screen):
    /// jumps directly to `alertFocus` (e.g. B waiting for approval while A is pinned) when active,
    /// otherwise opens the primary session in slot 0.
    public func effectiveTapURL(fallback: SessionActivityStaticContext) -> URL? {
        if let focusURL = alertFocus?.deepLinkURL {
            return focusURL
        }
        return primarySession(fallback: fallback).deepLinkURL
    }

    /// Convenience `.widgetURL` resolver using `alertFocus` or `sessions.first`.
    public var effectiveTapURL: URL? {
        if let focusURL = alertFocus?.deepLinkURL {
            return focusURL
        }
        return sessions.first?.deepLinkURL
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
            && alertFocus == other.alertFocus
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
            case .waitingQuestion:
                return "Agent 有个问题 · 轻点查看并回复"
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
        updatedAtEpoch: Double,
        alertFocus: LiveActivityAlertFocus? = nil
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

        let sanitizedFocus: LiveActivityAlertFocus? = alertFocus.map { focus in
            if focus.encrypted {
                return LiveActivityAlertFocus(
                    deviceID: focus.deviceID,
                    sessionID: nil,
                    eventType: focus.eventType,
                    title: E2EENotificationRedaction.liveActivityTitle,
                    detail: nil,
                    eventID: focus.eventID,
                    encrypted: true
                )
            }
            let cleanTitle = truncate(focus.title.isEmpty ? "等待确认" : focus.title, limit: maxTitleLength)
            let cleanDetail = focus.detail.flatMap { raw -> String? in
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                return trimmed.isEmpty ? nil : truncate(trimmed, limit: maxDetailLength)
            }
            return LiveActivityAlertFocus(
                deviceID: focus.deviceID,
                sessionID: focus.sessionID,
                eventType: focus.eventType,
                title: cleanTitle,
                detail: cleanDetail,
                eventID: focus.eventID,
                encrypted: false
            )
        }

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
            totalActiveCount: max(totalActiveCount, normalizedItems.count),
            alertFocus: sanitizedFocus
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
    public static var scheme: String {
        AppChannelConfig.current.urlScheme
    }

    public static func url(
        deviceID: String,
        sessionID: String?,
        encrypted: Bool,
        scheme: String = LiveActivityDeepLink.scheme
    ) -> URL? {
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

    public static func parse(
        _ url: URL,
        channelConfig: AppChannelConfig = .current
    ) -> LiveActivityDeepLinkTarget? {
        guard channelConfig.acceptsURLScheme(url.scheme),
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

// MARK: - Priority Arbitration (5-Tier SSOT: Pinned > Waiting Approval > Waiting Question > Recently Opened > Running)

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

    /// Canonical key matching `live_activity_session_key` in `server-v3/aa_control/core/live_activity_merge.py`.
    public var canonicalKey: String {
        if encrypted || sessionID.isEmpty {
            return "\(deviceID):encrypted"
        }
        return "\(deviceID):\(sessionID)"
    }
}

public struct LiveActivitySelectionResult: Equatable, Sendable {
    /// Up to `maxCount` (default 3) ordered visible candidates (`ordered.first` is slot 0 / primary).
    public let ordered: [LiveActivityCandidate]
    /// Up to `LiveActivityArbitrator.maxTrackedSessions` (12) ordered candidates for server registration.
    public let trackedOrdered: [LiveActivityCandidate]
    /// Total deduplicated active/waiting candidates before slicing to `maxCount`.
    public let totalActiveCount: Int
    /// Additional active sessions beyond the visible rows (`max(0, totalActiveCount - ordered.count)`).
    public let overflowCount: Int
    /// Highest-priority waiting (`waiting_approval` > `waiting_question`) non-primary candidate when
    /// slot 0 is occupied by a manually pinned session (`pinnedKey != nil`).
    public let alertFocusCandidate: LiveActivityCandidate?

    public init(
        ordered: [LiveActivityCandidate],
        trackedOrdered: [LiveActivityCandidate]? = nil,
        totalActiveCount: Int,
        alertFocusCandidate: LiveActivityCandidate? = nil
    ) {
        self.ordered = ordered
        self.trackedOrdered = trackedOrdered ?? ordered
        self.totalActiveCount = totalActiveCount
        self.overflowCount = max(0, totalActiveCount - ordered.count)
        self.alertFocusCandidate = alertFocusCandidate
    }

    public var primary: LiveActivityCandidate? { ordered.first }
}

public enum LiveActivityArbitrator {
    public static let maxVisibleSessions = 3
    public static let maxTrackedSessions = 12

    /// Selects ordered candidates strictly following the canonical 5-tier SSOT priority order in
    /// `contracts/aa-v3/notifications-and-live-activity.json` and `server-v3/aa_control/core/live_activity_merge.py`:
    ///
    /// 1. Manually pinned session (`pinnedKey`)
    /// 2. Waiting approval / blocking question (`waiting_approval`)
    /// 3. Pending non-blocking question (`waiting_question`)
    /// 4. Most recently opened active conversation (`lastOpenedAtEpoch != nil || isForegroundObserved`)
    /// 5. Other running tasks (sorted deterministically by `updatedAtEpoch` desc, `canonicalKey` asc)
    ///
    /// **Pinned A + B approval/question**:
    /// - Pinned A remains in slot 0 with its progress intact, B is promoted to slot 1, and
    ///   `alertFocusCandidate` points to B until B is handled.
    ///
    /// **Encrypted privacy deduplication**:
    /// - Multiple active sessions on the same `encrypted == true` device collapse into one representative
    ///   so encrypted devices never leak session count or duplicate `"已加密"` rows.
    public static func selectOrdered(
        from candidates: [LiveActivityCandidate],
        pinnedKey: String?,
        maxCount: Int = maxVisibleSessions
    ) -> LiveActivitySelectionResult {
        guard maxCount > 0 else {
            return LiveActivitySelectionResult(ordered: [], trackedOrdered: [], totalActiveCount: 0)
        }

        let pinnedCandidate = pinnedKey.flatMap { pk in
            candidates.first(where: { matchesPinnedKey($0, pinnedKey: pk) })
        }
        var eligible = candidates.filter { !$0.phase.isTerminal }
        if let pinnedCandidate, !eligible.contains(where: { $0.key == pinnedCandidate.key }) {
            eligible.append(pinnedCandidate)
        }
        guard !eligible.isEmpty else {
            return LiveActivitySelectionResult(ordered: [], trackedOrdered: [], totalActiveCount: 0)
        }

        let deduped = deduplicateCandidates(eligible, pinnedKey: pinnedKey)
        guard !deduped.isEmpty else {
            return LiveActivitySelectionResult(ordered: [], trackedOrdered: [], totalActiveCount: 0)
        }

        let sortedAll = deduped.sorted { lhs, rhs in
            sortsBefore(lhs, rhs, pinnedKey: pinnedKey)
        }
        let tracked = Array(sortedAll.prefix(maxTrackedSessions))
        let visible = Array(tracked.prefix(maxCount))
        let totalActive = deduped.count

        var alertFocus: LiveActivityCandidate? = nil
        if let pinnedKey,
           let primary = visible.first,
           matchesPinnedKey(primary, pinnedKey: pinnedKey)
        {
            alertFocus = tracked.dropFirst().first(where: { $0.phase.isWaiting })
        }

        return LiveActivitySelectionResult(
            ordered: visible,
            trackedOrdered: tracked,
            totalActiveCount: max(totalActive, visible.count),
            alertFocusCandidate: alertFocus
        )
    }

    /// Selects the single highest-priority candidate (equivalent to `selectOrdered(...).primary`).
    public static func selectPrimary(
        from candidates: [LiveActivityCandidate],
        pinnedKey: String?
    ) -> LiveActivityCandidate? {
        selectOrdered(from: candidates, pinnedKey: pinnedKey, maxCount: 1).primary
    }

    private static func matchesPinnedKey(_ candidate: LiveActivityCandidate, pinnedKey: String) -> Bool {
        if candidate.key == pinnedKey { return true }
        if candidate.canonicalKey == pinnedKey { return true }
        return false
    }

    private static func priorityTier(_ candidate: LiveActivityCandidate, pinnedKey: String?) -> Int {
        if let pinnedKey, matchesPinnedKey(candidate, pinnedKey: pinnedKey) {
            return 0
        }
        switch candidate.phase {
        case .waitingApproval:
            return 1
        case .waitingQuestion:
            return 2
        case .running, .completed, .error:
            if candidate.lastOpenedAtEpoch != nil || candidate.isForegroundObserved {
                return 3
            }
            return 4
        }
    }

    private static func effectiveOpenedEpoch(_ candidate: LiveActivityCandidate) -> Double {
        if let opened = candidate.lastOpenedAtEpoch {
            return opened
        }
        return candidate.isForegroundObserved ? candidate.updatedAtEpoch : -Double.greatestFiniteMagnitude
    }

    private static func sortsBefore(
        _ lhs: LiveActivityCandidate,
        _ rhs: LiveActivityCandidate,
        pinnedKey: String?
    ) -> Bool {
        let lTier = priorityTier(lhs, pinnedKey: pinnedKey)
        let rTier = priorityTier(rhs, pinnedKey: pinnedKey)
        if lTier != rTier { return lTier < rTier }

        if lTier == 3 {
            let lOpened = effectiveOpenedEpoch(lhs)
            let rOpened = effectiveOpenedEpoch(rhs)
            if lOpened != rOpened { return lOpened > rOpened }
            if lhs.isForegroundObserved != rhs.isForegroundObserved {
                return lhs.isForegroundObserved && !rhs.isForegroundObserved
            }
        }

        if lhs.updatedAtEpoch != rhs.updatedAtEpoch {
            return lhs.updatedAtEpoch > rhs.updatedAtEpoch
        }
        return lhs.canonicalKey < rhs.canonicalKey
    }

    private static func deduplicateCandidates(
        _ candidates: [LiveActivityCandidate],
        pinnedKey: String?
    ) -> [LiveActivityCandidate] {
        var bestByKey: [String: LiveActivityCandidate] = [:]
        for candidate in candidates {
            guard !candidate.deviceID.isEmpty else { continue }
            let dedupKey = candidate.canonicalKey
            if let existing = bestByKey[dedupKey] {
                if sortsBefore(candidate, existing, pinnedKey: pinnedKey) {
                    bestByKey[dedupKey] = candidate
                }
            } else {
                bestByKey[dedupKey] = candidate
            }
        }
        return Array(bestByKey.values)
    }
}

/// Pure multi-session Live Activity state merger aligned 1:1 with `server-v3/aa_control/core/live_activity_merge.py`
/// (`merge_live_activity_sessions`) for deterministic testing and local multi-session reconciliation.
public struct LiveActivityMergeStepResult: Equatable, Sendable {
    public let trackedSessions: [LiveActivitySessionItem]
    public let visibleSessions: [LiveActivitySessionItem]
    public let totalActiveCount: Int
    public let overflowCount: Int
    public let alertFocus: LiveActivityAlertFocus?
    /// `"update"` while active sessions remain; `"end"` ONLY when the last active session exits (`remaining == 0`).
    public let apnsEvent: String
    public let isTerminalEmpty: Bool

    public init(
        trackedSessions: [LiveActivitySessionItem],
        visibleSessions: [LiveActivitySessionItem],
        totalActiveCount: Int,
        overflowCount: Int,
        alertFocus: LiveActivityAlertFocus?,
        apnsEvent: String,
        isTerminalEmpty: Bool
    ) {
        self.trackedSessions = trackedSessions
        self.visibleSessions = visibleSessions
        self.totalActiveCount = totalActiveCount
        self.overflowCount = overflowCount
        self.alertFocus = alertFocus
        self.apnsEvent = apnsEvent
        self.isTerminalEmpty = isTerminalEmpty
    }
}

public enum LiveActivityMultiSessionMerger {
    public struct TrackedEntry: Hashable, Sendable {
        public var item: LiveActivitySessionItem
        public var updatedAtEpoch: Double
        public var lastOpenedAtEpoch: Double?

        public init(item: LiveActivitySessionItem, updatedAtEpoch: Double, lastOpenedAtEpoch: Double? = nil) {
            self.item = item
            self.updatedAtEpoch = updatedAtEpoch
            self.lastOpenedAtEpoch = lastOpenedAtEpoch
        }
    }

    public static func applyEvent(
        existing: [TrackedEntry],
        pinnedDeviceID: String?,
        pinnedSessionID: String?,
        deviceID: String,
        deviceName: String,
        deviceColor: String? = nil,
        sessionID: String?,
        eventType: String,
        title: String? = nil,
        detail: String? = nil,
        agentID: String? = nil,
        agentName: String? = nil,
        todoDone: Int? = nil,
        todoTotal: Int? = nil,
        encrypted: Bool = false,
        nowEpoch: Double
    ) -> (entries: [TrackedEntry], result: LiveActivityMergeStepResult) {
        var byKey: [String: TrackedEntry] = [:]
        for entry in existing {
            byKey[entry.item.id] = entry
        }

        let targetKey: String = {
            if !encrypted, let sid = sessionID, !sid.isEmpty {
                return "\(deviceID):\(sid)"
            }
            return "\(deviceID):encrypted"
        }()

        var effPinnedKey: String? = nil
        if let pDev = pinnedDeviceID, !pDev.isEmpty {
            if let pSess = pinnedSessionID, !pSess.isEmpty {
                effPinnedKey = "\(pDev):\(pSess)"
            } else {
                effPinnedKey = "\(pDev):encrypted"
            }
        }

        let lower = eventType.lowercased()
        if lower == "activity" || lower == "error" || lower == "interrupted" {
            byKey.removeValue(forKey: targetKey)
            if effPinnedKey == targetKey {
                effPinnedKey = nil
            }
            let remaining = Array(byKey.values)
            let result = buildOrderedStepResult(entries: remaining, pinnedKey: effPinnedKey, isEmptyTerminal: remaining.isEmpty)
            return (remaining, result)
        }

        let prev = byKey[targetKey]
        let nextPhase: LiveActivityPhase = {
            switch lower {
            case "approval": return .waitingApproval
            case "question": return .waitingQuestion
            default: return .running
            }
        }()
        let startedAt = (prev?.item.startedAtEpoch ?? 0) > 0 ? prev!.item.startedAtEpoch : nowEpoch

        let mergedDone: Int
        let mergedTotal: Int
        if encrypted {
            mergedDone = 0
            mergedTotal = 0
        } else if lower == "started" {
            mergedDone = 0
            mergedTotal = 0
        } else if let todoTotal {
            mergedTotal = max(0, todoTotal)
            let rawDone = todoDone ?? prev?.item.todoDone ?? 0
            mergedDone = mergedTotal > 0 ? max(0, min(rawDone, mergedTotal)) : 0
        } else if let todoDone {
            mergedDone = max(0, todoDone)
            mergedTotal = max(prev?.item.todoTotal ?? 0, mergedDone)
        } else {
            mergedDone = prev?.item.todoDone ?? 0
            mergedTotal = prev?.item.todoTotal ?? 0
        }

        let mergedTitle = encrypted
            ? E2EENotificationRedaction.liveActivityTitle
            : ((title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? title! : nil)
                ?? prev?.item.title
                ?? "正在处理对话")
        let mergedDetail: String? = encrypted
            ? nil
            : ((detail?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? detail! : nil)
                ?? (lower == "started" ? nil : prev?.item.detail))

        let nextItem = LiveActivitySessionItem(
            deviceID: deviceID,
            deviceName: deviceName.isEmpty ? (prev?.item.deviceName ?? "工作设备") : deviceName,
            deviceColor: deviceColor ?? prev?.item.deviceColor,
            sessionID: encrypted ? nil : sessionID,
            agentID: encrypted ? nil : (agentID ?? prev?.item.agentID),
            agentName: encrypted ? nil : (agentName ?? prev?.item.agentName),
            title: mergedTitle,
            detail: mergedDetail,
            phase: nextPhase,
            todoDone: mergedDone,
            todoTotal: mergedTotal,
            startedAtEpoch: startedAt,
            encrypted: encrypted
        )
        byKey[targetKey] = TrackedEntry(
            item: nextItem,
            updatedAtEpoch: nowEpoch,
            lastOpenedAtEpoch: prev?.lastOpenedAtEpoch
        )
        let allEntries = Array(byKey.values)
        let result = buildOrderedStepResult(entries: allEntries, pinnedKey: effPinnedKey, isEmptyTerminal: false)
        return (allEntries, result)
    }

    private static func buildOrderedStepResult(
        entries: [TrackedEntry],
        pinnedKey: String?,
        isEmptyTerminal: Bool
    ) -> LiveActivityMergeStepResult {
        if entries.isEmpty {
            return LiveActivityMergeStepResult(
                trackedSessions: [],
                visibleSessions: [],
                totalActiveCount: 0,
                overflowCount: 0,
                alertFocus: nil,
                apnsEvent: isEmptyTerminal ? "end" : "update",
                isTerminalEmpty: true
            )
        }
        let candidates = entries.map { entry in
            LiveActivityCandidate(
                deviceID: entry.item.deviceID,
                sessionID: entry.item.sessionID ?? "",
                phase: entry.item.phase,
                updatedAtEpoch: entry.updatedAtEpoch,
                isForegroundObserved: false,
                lastOpenedAtEpoch: entry.lastOpenedAtEpoch,
                encrypted: entry.item.encrypted
            )
        }
        let byCanonical = Dictionary(entries.map { ($0.item.id, $0.item) }, uniquingKeysWith: { first, _ in first })
        let selection = LiveActivityArbitrator.selectOrdered(
            from: candidates,
            pinnedKey: pinnedKey,
            maxCount: LiveActivityArbitrator.maxVisibleSessions
        )
        let trackedItems = selection.trackedOrdered.compactMap { byCanonical[$0.canonicalKey] }
        let visibleItems = selection.ordered.compactMap { byCanonical[$0.canonicalKey] }
        let alertFocus: LiveActivityAlertFocus? = selection.alertFocusCandidate.flatMap { cand in
            guard let item = byCanonical[cand.canonicalKey] else { return nil }
            let evType = item.phase == .waitingQuestion ? "question" : "approval"
            return LiveActivityAlertFocus(
                deviceID: item.deviceID,
                sessionID: item.sessionID,
                eventType: evType,
                title: item.title,
                detail: item.detail,
                encrypted: item.encrypted
            )
        }
        return LiveActivityMergeStepResult(
            trackedSessions: trackedItems,
            visibleSessions: visibleItems,
            totalActiveCount: selection.totalActiveCount,
            overflowCount: selection.overflowCount,
            alertFocus: alertFocus,
            apnsEvent: "update",
            isTerminalEmpty: false
        )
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
    case waitingQuestion = "waiting_question"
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
    public let eventID: String?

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
        targetEncrypted: Bool,
        eventID: String? = nil
    ) {
        self.reason = reason
        self.title = title
        self.body = body
        self.playsDefaultSound = playsDefaultSound
        self.targetDeviceID = targetDeviceID
        self.targetSessionID = targetEncrypted ? nil : targetSessionID
        self.targetEncrypted = targetEncrypted
        self.eventID = eventID
    }
}

public struct LiveActivityAlertPreferences: Equatable, Hashable, Sendable {
    public var notificationsEnabled: Bool
    public var expandOnProgress: Bool
    public var notifyOnApproval: Bool
    public var notifyOnQuestion: Bool
    public var notifyOnComplete: Bool
    public var notifyOnError: Bool
    public var soundEnabled: Bool
    public var questionSoundEnabled: Bool
    public var progressCooldownSeconds: TimeInterval

    public init(
        notificationsEnabled: Bool = true,
        expandOnProgress: Bool = false,
        notifyOnApproval: Bool = true,
        notifyOnQuestion: Bool = true,
        notifyOnComplete: Bool = true,
        notifyOnError: Bool = true,
        soundEnabled: Bool = true,
        questionSoundEnabled: Bool = false,
        progressCooldownSeconds: TimeInterval = 5.0
    ) {
        self.notificationsEnabled = notificationsEnabled
        self.expandOnProgress = expandOnProgress
        self.notifyOnApproval = notifyOnApproval
        self.notifyOnQuestion = notifyOnQuestion
        self.notifyOnComplete = notifyOnComplete
        self.notifyOnError = notifyOnError
        self.soundEnabled = soundEnabled
        self.questionSoundEnabled = questionSoundEnabled
        self.progressCooldownSeconds = max(0, progressCooldownSeconds)
    }

    public var expandOnAlertsAny: Bool {
        notificationsEnabled && (notifyOnApproval || notifyOnQuestion || notifyOnComplete || notifyOnError)
    }

    public var expandOnApprovalEffective: Bool {
        notificationsEnabled && notifyOnApproval
    }

    public var expandOnQuestionEffective: Bool {
        notificationsEnabled && notifyOnQuestion
    }

    public var expandOnCompleteEffective: Bool {
        notificationsEnabled && notifyOnComplete
    }

    public var expandOnErrorEffective: Bool {
        notificationsEnabled && notifyOnError
    }
}

/// Represents a session that just exited the active multi-session island (e.g. finished or errored)
/// while other active sessions remain on the island.
public struct LiveActivityExitedSession: Equatable, Hashable, Sendable {
    public let deviceID: String
    public let sessionID: String?
    public let deviceName: String
    public let title: String
    public let phase: LiveActivityPhase // `.completed` or `.error`
    public let encrypted: Bool
    public let manuallyInterrupted: Bool
    public let eventID: String?

    public init(
        deviceID: String,
        sessionID: String?,
        deviceName: String,
        title: String,
        phase: LiveActivityPhase,
        encrypted: Bool,
        manuallyInterrupted: Bool = false,
        eventID: String? = nil
    ) {
        self.deviceID = deviceID
        self.sessionID = encrypted ? nil : sessionID
        self.deviceName = deviceName
        self.title = encrypted ? E2EENotificationRedaction.liveActivityTitle : title
        self.phase = phase
        self.encrypted = encrypted
        self.manuallyInterrupted = manuallyInterrupted
        self.eventID = eventID
    }
}

/// Explicit brand-new interaction alert (e.g. consecutive blocking approval #2 with a distinct `interaction.id`
/// while the session was already in `.waitingApproval`, or a non-blocking question arriving while running).
public struct LiveActivityExplicitInteractionAlert: Equatable, Hashable, Sendable {
    public let deviceID: String
    public let sessionID: String?
    public let deviceName: String
    public let title: String
    public let detail: String?
    public let kind: SessionNotificationKind // `.approval` or `.question`
    public let encrypted: Bool
    public let eventID: String?

    public init(
        deviceID: String,
        sessionID: String?,
        deviceName: String,
        title: String,
        detail: String? = nil,
        kind: SessionNotificationKind,
        encrypted: Bool,
        eventID: String? = nil
    ) {
        self.deviceID = deviceID
        self.sessionID = encrypted ? nil : sessionID
        self.deviceName = deviceName
        self.title = encrypted ? E2EENotificationRedaction.liveActivityTitle : title
        self.detail = encrypted ? nil : detail
        self.kind = kind
        self.encrypted = encrypted
        self.eventID = eventID
    }
}

public enum LiveActivityAlertPlanner {
    /// Decides whether a Live Activity state transition should attach an `AlertConfiguration`
    /// so iOS automatically expands the Dynamic Island (and replaces duplicate local banners):
    ///
    /// 1. Explicit new interaction alerts (`approval` / `question`) with distinct `event_id` fire immediately
    ///    (handling consecutive back-to-back approvals without collapsing on state edge).
    /// 2. Top-level OR secondary-row OR exited-session `completed` / `error` transitions expand ONLY when
    ///    `notificationsEnabled && notifyOnComplete / notifyOnError` and NOT manually interrupted.
    /// 3. Any visible row (or `alertFocus`) newly entering `waiting_approval` or `waiting_question` expands
    ///    when enabled (`waiting_question` is silent by default via `questionSoundEnabled == false`).
    /// 4. Running Todo counter advances (`todoDone` / `todoTotal` change, ignoring pure detail text tweaks)
    ///    expand silently (`aa-silent.caf`) ONLY when `expandOnProgress` is enabled and cooldown elapsed.
    /// 5. Strict E2EE redline: encrypted devices never include session title, agent name, or todo counts.
    public static func evaluate(
        previousState: SessionActivityState?,
        nextState: SessionActivityState,
        fallbackContext: SessionActivityStaticContext,
        preferences: LiveActivityAlertPreferences,
        nowEpoch: Double,
        lastProgressAlertEpoch: Double?,
        exitedSessions: [LiveActivityExitedSession] = [],
        explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []
    ) -> LiveActivityAlertDecision? {
        let nextRows = nextState.resolvedSessions(fallback: fallbackContext)
        guard let primary = nextRows.first else { return nil }
        let prevRows = previousState?.resolvedSessions(fallback: fallbackContext) ?? []
        let prevByID = Dictionary(prevRows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })

        if preferences.notificationsEnabled {
            // 0. Explicit brand-new interaction alerts (consecutive blocking approvals / non-blocking questions)
            for explicit in explicitInteractionAlerts {
                if explicit.kind == .approval, preferences.notifyOnApproval {
                    return LiveActivityAlertDecision(
                        reason: .waitingApproval,
                        title: explicit.encrypted ? E2EENotificationRedaction.pushTitle : "等待审批",
                        body: explicit.encrypted
                            ? E2EENotificationRedaction.genericAlert(for: "approval")
                            : formatAlertBody(title: explicit.detail ?? explicit.title, deviceName: explicit.deviceName),
                        playsDefaultSound: preferences.soundEnabled,
                        targetDeviceID: explicit.deviceID,
                        targetSessionID: explicit.sessionID,
                        targetEncrypted: explicit.encrypted,
                        eventID: explicit.eventID
                    )
                }
                if explicit.kind == .question, preferences.notifyOnQuestion {
                    return LiveActivityAlertDecision(
                        reason: .waitingQuestion,
                        title: explicit.encrypted ? E2EENotificationRedaction.pushTitle : "Agent 提问",
                        body: explicit.encrypted
                            ? E2EENotificationRedaction.genericAlert(for: "question")
                            : formatAlertBody(title: explicit.detail ?? explicit.title, deviceName: explicit.deviceName),
                        playsDefaultSound: preferences.soundEnabled && preferences.questionSoundEnabled,
                        targetDeviceID: explicit.deviceID,
                        targetSessionID: explicit.sessionID,
                        targetEncrypted: explicit.encrypted,
                        eventID: explicit.eventID
                    )
                }
            }

            // 1. Terminal completion / error transitions (top-level)
            if nextState.phase == .completed, previousState?.phase != .completed {
                guard preferences.notifyOnComplete else { return nil }
                let encrypted = primary.encrypted || nextState.encrypted
                return LiveActivityAlertDecision(
                    reason: .completed,
                    title: encrypted ? E2EENotificationRedaction.pushTitle : "回复已完成",
                    body: encrypted
                        ? E2EENotificationRedaction.genericAlert(for: "activity")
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
                    title: encrypted ? E2EENotificationRedaction.pushTitle : "运行出错",
                    body: encrypted
                        ? E2EENotificationRedaction.genericAlert(for: "error")
                        : formatAlertBody(title: primary.title, deviceName: primary.deviceName),
                    playsDefaultSound: preferences.soundEnabled,
                    targetDeviceID: primary.deviceID,
                    targetSessionID: primary.sessionID,
                    targetEncrypted: encrypted
                )
            }

            // 2. Any visible row (or alertFocus) newly entering `.waitingApproval`
            if preferences.notifyOnApproval,
               let newlyWaiting = nextRows.first(where: { row in
                   row.phase == .waitingApproval && prevByID[row.id]?.phase != .waitingApproval
               })
            {
                return LiveActivityAlertDecision(
                    reason: .waitingApproval,
                    title: newlyWaiting.encrypted ? E2EENotificationRedaction.pushTitle : "等待审批",
                    body: newlyWaiting.encrypted
                        ? E2EENotificationRedaction.genericAlert(for: "approval")
                        : formatAlertBody(title: newlyWaiting.title, deviceName: newlyWaiting.deviceName),
                    playsDefaultSound: preferences.soundEnabled,
                    targetDeviceID: newlyWaiting.deviceID,
                    targetSessionID: newlyWaiting.sessionID,
                    targetEncrypted: newlyWaiting.encrypted,
                    eventID: nextState.alertFocus?.sessionKey == newlyWaiting.id ? nextState.alertFocus?.eventID : nil
                )
            }

            // 2b. Any visible row newly entering `.waitingQuestion` (silent by default!)
            if preferences.notifyOnQuestion,
               let newlyQuestion = nextRows.first(where: { row in
                   row.phase == .waitingQuestion && prevByID[row.id]?.phase != .waitingQuestion
               })
            {
                return LiveActivityAlertDecision(
                    reason: .waitingQuestion,
                    title: newlyQuestion.encrypted ? E2EENotificationRedaction.pushTitle : "Agent 提问",
                    body: newlyQuestion.encrypted
                        ? E2EENotificationRedaction.genericAlert(for: "question")
                        : formatAlertBody(title: newlyQuestion.title, deviceName: newlyQuestion.deviceName),
                    playsDefaultSound: preferences.soundEnabled && preferences.questionSoundEnabled,
                    targetDeviceID: newlyQuestion.deviceID,
                    targetSessionID: newlyQuestion.sessionID,
                    targetEncrypted: newlyQuestion.encrypted,
                    eventID: nextState.alertFocus?.sessionKey == newlyQuestion.id ? nextState.alertFocus?.eventID : nil
                )
            }

            // 2c. Secondary row transitioning to `.completed` or `.error` in-place
            if let secondaryError = nextRows.dropFirst().first(where: { row in
                row.phase == .error && prevByID[row.id]?.phase != .error
            }), preferences.notifyOnError {
                return LiveActivityAlertDecision(
                    reason: .error,
                    title: secondaryError.encrypted ? E2EENotificationRedaction.pushTitle : "运行出错",
                    body: secondaryError.encrypted
                        ? E2EENotificationRedaction.genericAlert(for: "error")
                        : formatAlertBody(title: secondaryError.title, deviceName: secondaryError.deviceName),
                    playsDefaultSound: preferences.soundEnabled,
                    targetDeviceID: secondaryError.deviceID,
                    targetSessionID: secondaryError.sessionID,
                    targetEncrypted: secondaryError.encrypted
                )
            }

            if let secondaryDone = nextRows.dropFirst().first(where: { row in
                row.phase == .completed && prevByID[row.id]?.phase != .completed
            }), preferences.notifyOnComplete {
                return LiveActivityAlertDecision(
                    reason: .completed,
                    title: secondaryDone.encrypted ? E2EENotificationRedaction.pushTitle : "回复已完成",
                    body: secondaryDone.encrypted
                        ? E2EENotificationRedaction.genericAlert(for: "activity")
                        : formatAlertBody(title: secondaryDone.title, deviceName: secondaryDone.deviceName),
                    playsDefaultSound: preferences.soundEnabled,
                    targetDeviceID: secondaryDone.deviceID,
                    targetSessionID: secondaryDone.sessionID,
                    targetEncrypted: secondaryDone.encrypted
                )
            }

            // 2d. Session that exited a multi-session island (finished or errored while other sessions remain active)
            for exited in exitedSessions where !exited.manuallyInterrupted {
                if exited.phase == .error, preferences.notifyOnError {
                    return LiveActivityAlertDecision(
                        reason: .error,
                        title: exited.encrypted ? E2EENotificationRedaction.pushTitle : "运行出错",
                        body: exited.encrypted
                            ? E2EENotificationRedaction.genericAlert(for: "error")
                            : formatAlertBody(title: exited.title, deviceName: exited.deviceName),
                        playsDefaultSound: preferences.soundEnabled,
                        targetDeviceID: exited.deviceID,
                        targetSessionID: exited.sessionID,
                        targetEncrypted: exited.encrypted,
                        eventID: exited.eventID
                    )
                }
                if exited.phase == .completed, preferences.notifyOnComplete {
                    return LiveActivityAlertDecision(
                        reason: .completed,
                        title: exited.encrypted ? E2EENotificationRedaction.pushTitle : "回复已完成",
                        body: exited.encrypted
                            ? E2EENotificationRedaction.genericAlert(for: "activity")
                            : formatAlertBody(title: exited.title, deviceName: exited.deviceName),
                        playsDefaultSound: preferences.soundEnabled,
                        targetDeviceID: exited.deviceID,
                        targetSessionID: exited.sessionID,
                        targetEncrypted: exited.encrypted,
                        eventID: exited.eventID
                    )
                }
            }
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

// MARK: - Server APNs Live Activity Registration Models (`PUT/DELETE /push/live-activity`, `/push/live-activity-start-token`)

/// One tracked session uploaded in `PutLiveActivityTokenRequest.sessions[]` (up to 12).
/// Matches `LiveActivityTrackedSessionModel` in `server-v3/aa_control/core/models.py` 1:1 and strictly
/// scrubs plaintext fields whenever `encrypted == true` before any bytes leave the device.
public struct LiveActivityTrackedSessionPayload: Encodable, Hashable, Sendable {
    public let deviceID: String
    public let sessionID: String?
    public let deviceName: String
    public let deviceColor: String?
    public let title: String?
    public let detail: String?
    public let agentID: String?
    public let agentName: String?
    public let phase: String
    public let todoDone: Int
    public let todoTotal: Int
    public let startedAtEpoch: Double
    public let updatedAtEpoch: Double
    public let encrypted: Bool
    public let lastOpenedAtEpoch: Double?

    enum CodingKeys: String, CodingKey {
        case deviceID = "device_id"
        case sessionID = "session_id"
        case deviceName = "device_name"
        case deviceColor = "device_color"
        case title
        case detail
        case agentID = "agent_id"
        case agentName = "agent_name"
        case phase
        case todoDone = "todo_done"
        case todoTotal = "todo_total"
        case startedAtEpoch = "started_at_epoch"
        case updatedAtEpoch = "updated_at_epoch"
        case encrypted
        case lastOpenedAtEpoch = "last_opened_at_epoch"
    }

    public init(
        deviceID: String,
        sessionID: String?,
        deviceName: String,
        deviceColor: String? = nil,
        title: String? = nil,
        detail: String? = nil,
        agentID: String? = nil,
        agentName: String? = nil,
        phase: LiveActivityPhase = .running,
        todoDone: Int = 0,
        todoTotal: Int = 0,
        startedAtEpoch: Double = 0,
        updatedAtEpoch: Double = 0,
        encrypted: Bool = false,
        lastOpenedAtEpoch: Double? = nil
    ) {
        self.deviceID = deviceID
        self.deviceName = LiveActivityPrivacy.truncate(deviceName, limit: 128)
        self.deviceColor = deviceColor
        self.phase = phase.rawValue
        self.startedAtEpoch = startedAtEpoch
        self.updatedAtEpoch = updatedAtEpoch
        self.encrypted = encrypted
        self.lastOpenedAtEpoch = lastOpenedAtEpoch
        if encrypted {
            self.sessionID = nil
            self.title = nil
            self.detail = nil
            self.agentID = nil
            self.agentName = nil
            self.todoDone = 0
            self.todoTotal = 0
        } else {
            self.sessionID = sessionID
            self.title = title.map { LiveActivityPrivacy.truncate($0, limit: 160) }
            self.detail = detail.map { LiveActivityPrivacy.truncate($0, limit: 160) }
            self.agentID = agentID
            self.agentName = agentName.map { LiveActivityPrivacy.truncate($0, limit: 64) }
            self.todoDone = max(0, todoDone)
            self.todoTotal = max(0, todoTotal)
        }
    }
}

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
    public let expandOnProgress: Bool?
    public let expandOnAlerts: Bool?
    public let expandOnApproval: Bool?
    public let expandOnQuestion: Bool?
    public let expandOnComplete: Bool?
    public let expandOnError: Bool?
    public let alertSoundEnabled: Bool?
    public let questionSoundEnabled: Bool?
    public let notificationsEnabled: Bool?
    public let pinnedDeviceID: String?
    public let pinnedSessionID: String?
    public let sessions: [LiveActivityTrackedSessionPayload]?
    public let totalActiveCount: Int?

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
        case expandOnApproval = "expand_on_approval"
        case expandOnQuestion = "expand_on_question"
        case expandOnComplete = "expand_on_complete"
        case expandOnError = "expand_on_error"
        case alertSoundEnabled = "alert_sound_enabled"
        case questionSoundEnabled = "question_sound_enabled"
        case notificationsEnabled = "notifications_enabled"
        case pinnedDeviceID = "pinned_device_id"
        case pinnedSessionID = "pinned_session_id"
        case sessions
        case totalActiveCount = "total_active_count"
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
        expandOnApproval: Bool? = nil,
        expandOnQuestion: Bool? = nil,
        expandOnComplete: Bool? = nil,
        expandOnError: Bool? = nil,
        alertSoundEnabled: Bool? = nil,
        questionSoundEnabled: Bool? = nil,
        notificationsEnabled: Bool? = nil,
        pinnedDeviceID: String? = nil,
        pinnedSessionID: String? = nil,
        pinnedDeviceEncrypted: Bool = false,
        sessions: [LiveActivityTrackedSessionPayload]? = nil,
        totalActiveCount: Int? = nil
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
        self.expandOnApproval = expandOnApproval
        self.expandOnQuestion = expandOnQuestion
        self.expandOnComplete = expandOnComplete
        self.expandOnError = expandOnError
        self.alertSoundEnabled = alertSoundEnabled
        self.questionSoundEnabled = questionSoundEnabled
        self.notificationsEnabled = notificationsEnabled
        self.pinnedDeviceID = pinnedDeviceID
        self.pinnedSessionID = (context.encrypted || pinnedDeviceEncrypted) ? nil : pinnedSessionID
        self.sessions = sessions.map { Array($0.prefix(LiveActivityArbitrator.maxTrackedSessions)) }
        self.totalActiveCount = totalActiveCount
    }

    public var hasExtendedFields: Bool {
        expandOnProgress != nil
            || expandOnAlerts != nil
            || expandOnApproval != nil
            || expandOnQuestion != nil
            || expandOnComplete != nil
            || expandOnError != nil
            || alertSoundEnabled != nil
            || questionSoundEnabled != nil
            || notificationsEnabled != nil
            || pinnedDeviceID != nil
            || pinnedSessionID != nil
            || sessions != nil
            || totalActiveCount != nil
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
            apnsEnvironment: apnsEnvironment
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
        apnsEnvironment: String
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
        self.expandOnProgress = nil
        self.expandOnAlerts = nil
        self.expandOnApproval = nil
        self.expandOnQuestion = nil
        self.expandOnComplete = nil
        self.expandOnError = nil
        self.alertSoundEnabled = nil
        self.questionSoundEnabled = nil
        self.notificationsEnabled = nil
        self.pinnedDeviceID = nil
        self.pinnedSessionID = nil
        self.sessions = nil
        self.totalActiveCount = nil
    }
}

/// Request payload for `PUT /push/live-activity-start-token` (iOS 17.2+ ActivityKit Push-to-Start).
/// Matches `PutLiveActivityStartTokenRequest` in `server-v3/aa_control/core/models.py` 1:1.
public struct PutLiveActivityStartTokenRequest: Encodable, Hashable, Sendable {
    public let clientID: String
    public let pushToStartToken: String
    public let apnsEnvironment: String
    public let enabled: Bool
    public let expandOnProgress: Bool
    public let expandOnAlerts: Bool
    public let expandOnApproval: Bool?
    public let expandOnQuestion: Bool?
    public let expandOnComplete: Bool?
    public let expandOnError: Bool?
    public let alertSoundEnabled: Bool
    public let questionSoundEnabled: Bool
    public let notificationsEnabled: Bool?

    enum CodingKeys: String, CodingKey {
        case clientID = "client_id"
        case pushToStartToken = "push_to_start_token"
        case apnsEnvironment = "apns_environment"
        case enabled
        case expandOnProgress = "expand_on_progress"
        case expandOnAlerts = "expand_on_alerts"
        case expandOnApproval = "expand_on_approval"
        case expandOnQuestion = "expand_on_question"
        case expandOnComplete = "expand_on_complete"
        case expandOnError = "expand_on_error"
        case alertSoundEnabled = "alert_sound_enabled"
        case questionSoundEnabled = "question_sound_enabled"
        case notificationsEnabled = "notifications_enabled"
    }

    public init(
        clientID: String,
        pushToStartToken: String,
        apnsEnvironment: String,
        enabled: Bool = true,
        expandOnProgress: Bool = false,
        expandOnAlerts: Bool = false,
        expandOnApproval: Bool? = nil,
        expandOnQuestion: Bool? = nil,
        expandOnComplete: Bool? = nil,
        expandOnError: Bool? = nil,
        alertSoundEnabled: Bool = true,
        questionSoundEnabled: Bool = false,
        notificationsEnabled: Bool? = nil
    ) {
        self.clientID = clientID
        self.pushToStartToken = pushToStartToken
        self.apnsEnvironment = apnsEnvironment
        self.enabled = enabled
        self.expandOnProgress = expandOnProgress
        self.expandOnAlerts = expandOnAlerts
        self.expandOnApproval = expandOnApproval
        self.expandOnQuestion = expandOnQuestion
        self.expandOnComplete = expandOnComplete
        self.expandOnError = expandOnError
        self.alertSoundEnabled = alertSoundEnabled
        self.questionSoundEnabled = questionSoundEnabled
        self.notificationsEnabled = notificationsEnabled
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
    public let removed: Bool?

    public init(ok: Bool, removed: Bool? = nil) {
        self.ok = ok
        self.removed = removed
    }
}
