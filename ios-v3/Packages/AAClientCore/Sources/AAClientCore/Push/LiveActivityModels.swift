// Shared Live Activity (Dynamic Island + Lock Screen) models, E2EE redaction policy,
// priority arbitration, and deep-link routing shared across `AgentsAnywhere` and
// `AgentsAnywhereLiveActivity` (WidgetKit extension), aligned 1:1 with `server-v3`'s
// APNs `apns-push-type: liveactivity` `aps.content-state` JSON schema.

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

/// Dynamic `ContentState` updated locally via ActivityKit and remotely via APNs `liveactivity`.
/// Uses snake_case JSON keys matching `server-v3/aa_control/infra/push/payload.py` 1:1.
public struct SessionActivityState: Codable, Hashable, Sendable {
    public var phase: LiveActivityPhase
    public var title: String
    public var detail: String?
    public var todoDone: Int
    public var todoTotal: Int
    public var startedAtEpoch: Double
    public var updatedAtEpoch: Double
    public var encrypted: Bool

    enum CodingKeys: String, CodingKey {
        case phase
        case title
        case detail
        case todoDone = "todo_done"
        case todoTotal = "todo_total"
        case startedAtEpoch = "started_at_epoch"
        case updatedAtEpoch = "updated_at_epoch"
        case encrypted
    }

    public init(
        phase: LiveActivityPhase,
        title: String,
        detail: String? = nil,
        todoDone: Int = 0,
        todoTotal: Int = 0,
        startedAtEpoch: Double = 0,
        updatedAtEpoch: Double = 0,
        encrypted: Bool = false
    ) {
        self.phase = phase
        self.title = title
        self.detail = detail
        self.todoDone = max(0, todoDone)
        self.todoTotal = max(0, todoTotal)
        self.startedAtEpoch = startedAtEpoch
        self.updatedAtEpoch = updatedAtEpoch
        self.encrypted = encrypted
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

    public var deepLinkURL: URL? {
        LiveActivityDeepLink.url(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted)
    }
}
#endif

// MARK: - Privacy Redaction & Payload Normalization

public enum LiveActivityPrivacy {
    public static let maxTitleLength = 80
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

    /// Builds a strictly sanitized `(context, state)` pair that enforces the E2EE redline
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
        let safeDeviceName = truncate(deviceName.isEmpty ? "工作设备" : deviceName, limit: 40)
        let context = SessionActivityStaticContext(
            deviceID: deviceID,
            deviceName: safeDeviceName,
            deviceColor: deviceColor,
            sessionID: sessionID,
            agentID: agentID,
            agentName: agentName,
            encrypted: encrypted,
            startedAtEpoch: startedAtEpoch
        )

        if encrypted {
            // Minimal, quiet encrypted display: strictly "已加密" with no verbose privacy slogans or empty placeholders.
            let state = SessionActivityState(
                phase: phase,
                title: "已加密",
                detail: nil,
                todoDone: 0,
                todoTotal: 0,
                startedAtEpoch: startedAtEpoch,
                updatedAtEpoch: updatedAtEpoch,
                encrypted: true
            )
            return (context, state)
        }

        let trimmedTitle = (rawTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let displayTitle = truncate(trimmedTitle.isEmpty ? "正在处理对话" : trimmedTitle, limit: maxTitleLength)
        let keepActiveTodos = (phase == .running && todoTotal > 0 && todoDone < todoTotal)
        let detailValue: String? = {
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

        let state = SessionActivityState(
            phase: phase,
            title: displayTitle,
            detail: detailValue,
            todoDone: keepActiveTodos ? max(0, todoDone) : 0,
            todoTotal: keepActiveTodos ? max(0, todoTotal) : 0,
            startedAtEpoch: startedAtEpoch,
            updatedAtEpoch: updatedAtEpoch,
            encrypted: false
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

// MARK: - Priority Arbitration (Max 1 Island: Manual Pin > Waiting Approval > Active Running)

public struct LiveActivityCandidate: Hashable, Sendable {
    public let deviceID: String
    public let sessionID: String
    public let phase: LiveActivityPhase
    public let updatedAtEpoch: Double
    public let isForegroundObserved: Bool

    public init(
        deviceID: String,
        sessionID: String,
        phase: LiveActivityPhase,
        updatedAtEpoch: Double,
        isForegroundObserved: Bool = false
    ) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.phase = phase
        self.updatedAtEpoch = updatedAtEpoch
        self.isForegroundObserved = isForegroundObserved
    }

    public var key: String { "\(deviceID):\(sessionID)" }
}

public enum LiveActivityArbitrator {
    /// Selects the single highest-priority candidate for the main Dynamic Island:
    /// 1. User-pinned conversation (if still active/waiting or in post-completion window)
    /// 2. Any `waiting_approval` conversation (most recent first)
    /// 3. Currently observed running conversation (`isForegroundObserved == true`)
    /// 4. Most recently updated running conversation
    public static func selectPrimary(
        from candidates: [LiveActivityCandidate],
        pinnedKey: String?
    ) -> LiveActivityCandidate? {
        if let pinnedKey,
           let pinned = candidates.first(where: { $0.key == pinnedKey }) {
            return pinned
        }
        let active = candidates.filter { !$0.phase.isTerminal }
        guard !active.isEmpty else { return nil }
        return active.max { lhs, rhs in
            let lScore = priorityRank(lhs)
            let rScore = priorityRank(rhs)
            if lScore != rScore { return lScore < rScore }
            return lhs.updatedAtEpoch < rhs.updatedAtEpoch
        }
    }

    private static func priorityRank(_ candidate: LiveActivityCandidate) -> Int {
        switch candidate.phase {
        case .waitingApproval:
            return 300 + (candidate.isForegroundObserved ? 10 : 0)
        case .running:
            return 200 + (candidate.isForegroundObserved ? 10 : 0)
        case .completed, .error:
            return 100
        }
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
    /// Update the existing live `.active` Activity in-place.
    case updateInPlace(activityID: String)
    /// Dismiss any dead/retained/mismatched Activity IDs and request a fresh foreground Activity.
    case replaceAndRequest(idsToEnd: [String])
    /// Replacement or new request is required, but app is backgrounded (`Activity.request` is foreground-only).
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
    /// 3. Always includes any lingering `retainedEndedActivityID` in `idsToEnd` when starting a new turn.
    public static func planStartOrUpdate(
        tracked: LiveActivityTrackedSnapshot,
        targetKey: String,
        targetContext: SessionActivityStaticContext,
        isSystemActivityActive: Bool,
        isAppForeground: Bool
    ) -> LiveActivityStartOrUpdatePlan {
        if let currentID = tracked.activeActivityID,
           let currentCtx = tracked.activeContext,
           isSystemActivityActive,
           tracked.activeState?.phase.isTerminal != true
        {
            let staticMatches =
                tracked.activeSessionKey == targetKey &&
                currentCtx.deviceID == targetContext.deviceID &&
                currentCtx.deviceName == targetContext.deviceName &&
                currentCtx.deviceColor == targetContext.deviceColor &&
                currentCtx.sessionID == targetContext.sessionID &&
                currentCtx.encrypted == targetContext.encrypted &&
                currentCtx.agentID == targetContext.agentID
            if staticMatches {
                return .updateInPlace(activityID: currentID)
            }

            let appearanceOnlyChange =
                tracked.activeSessionKey == targetKey &&
                currentCtx.deviceID == targetContext.deviceID &&
                currentCtx.sessionID == targetContext.sessionID &&
                currentCtx.encrypted == targetContext.encrypted &&
                currentCtx.agentID == targetContext.agentID
            if appearanceOnlyChange && !isAppForeground {
                return .updateInPlace(activityID: currentID)
            }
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
    }

    public init(
        clientID: String,
        activityID: String,
        pushToken: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState,
        apnsEnvironment: String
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
