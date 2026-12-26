// Canonical notification event ID formatting, bounded cross-channel event_id deduplication,
// per-session interaction tracking (`ext["aa/pending_interactions"]`), foreground/background
// channel policy, and Cloud E2EE vs Local LAN redaction separation.
// Aligned 1:1 with `contracts/aa-v3/notifications-and-live-activity.json`.

import CryptoKit
import Foundation

// MARK: - Canonical Event Types & Event ID Rules

public enum NotificationEventType: String, Codable, Hashable, Sendable, CaseIterable {
    case started
    case progress
    case approval
    case question
    case activity
    case error
    case interrupted

    public var isLiveActivityOnly: Bool {
        self == .started || self == .progress || self == .interrupted
    }

    public var triggersPushToStart: Bool {
        self == .started || self == .progress || self == .approval || self == .question
    }

    public var liveActivityPhase: LiveActivityPhase {
        switch self {
        case .started, .progress: return .running
        case .approval: return .waitingApproval
        case .question: return .waitingQuestion
        case .activity, .interrupted: return .completed
        case .error: return .error
        }
    }
}

public enum NotificationEventID {
    public static let maxWireLength = 128

    /// `"int:<device_id>:<session_id>:<interaction_id>"` (compacted to `"int:h:<sha256_32>"` if > 128 chars).
    public static func interaction(deviceID: String, sessionID: String, interactionID: String) -> String {
        compactIfNeeded(prefix: "int", raw: "int:\(deviceID):\(sessionID):\(interactionID)")
    }

    /// `"turn:<device_id>:<session_id>:<turn_key>:<event_type>"` (compacted to `"turn:h:<sha256_32>"` if > 128 chars).
    public static func turn(
        deviceID: String,
        sessionID: String,
        turnKey: String,
        eventType: String
    ) -> String {
        compactIfNeeded(prefix: "turn", raw: "turn:\(deviceID):\(sessionID):\(turnKey):\(eventType)")
    }

    /// `"enc:<sha256_24>"` of `"<device_salt>:<raw_event_id>"`.
    public static func encrypted(deviceSalt: String, rawEventID: String) -> String {
        "enc:\(sha256Hex("\(deviceSalt):\(rawEventID)").prefix(24))"
    }

    public static func sha256Hex(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private static func compactIfNeeded(prefix: String, raw: String) -> String {
        guard raw.count > maxWireLength else { return raw }
        return "\(prefix):h:\(sha256Hex(raw).prefix(32))"
    }
}

// MARK: - Bounded Cross-Channel Event Deduplication (`event_id` TTL + Legacy Window Fallback)

/// Bounded deduplication cache shared across local `UNUserNotificationCenter`, remote APNs `willPresent`,
/// and Live Activity alert expansion.
///
/// Invariants (aligned 1:1 with `contracts/aa-v3/notifications-and-live-activity.json`):
/// 1. When `eventID` is present, dedup strictly by `eventID` for `eventTTLSeconds` (default 15 min / 900s).
///    Two distinct `eventID`s for the same session 2 seconds apart BOTH return `true` (never collapsed).
/// 2. Retransmitting the same `eventID` 5x within TTL returns `true` ONLY on the first call.
/// 3. Legacy payloads omitting `eventID` fall back to `legacyWindowSeconds` (default 5s) keyed by content/target.
/// Opaque rollback token returned by `claimWithToken` / `claimTurnCompletionBridgeWithToken`
/// recording only the `(key, timestamp)` entries newly inserted by that claim so a failed delivery
/// can release its own reservation without ever deleting an earlier committed or newer claim.
public struct NotificationDedupClaimToken: Sendable, Equatable {
    fileprivate let eventEntry: (key: String, timestamp: Date)?
    fileprivate let legacyEntry: (key: String, timestamp: Date)?
    fileprivate let turnBridgeEntry: (key: String, timestamp: Date)?

    fileprivate init(
        eventEntry: (String, Date)? = nil,
        legacyEntry: (String, Date)? = nil,
        turnBridgeEntry: (String, Date)? = nil
    ) {
        self.eventEntry = eventEntry
        self.legacyEntry = legacyEntry
        self.turnBridgeEntry = turnBridgeEntry
    }

    public static func == (lhs: NotificationDedupClaimToken, rhs: NotificationDedupClaimToken) -> Bool {
        lhs.eventEntry?.key == rhs.eventEntry?.key &&
            lhs.eventEntry?.timestamp == rhs.eventEntry?.timestamp &&
            lhs.legacyEntry?.key == rhs.legacyEntry?.key &&
            lhs.legacyEntry?.timestamp == rhs.legacyEntry?.timestamp &&
            lhs.turnBridgeEntry?.key == rhs.turnBridgeEntry?.key &&
            lhs.turnBridgeEntry?.timestamp == rhs.turnBridgeEntry?.timestamp
    }
}

public struct NotificationEventDedup: Sendable {
    public static let defaultEventTTLSeconds: TimeInterval = 900 // 15 minutes (contract: 5–15 min)
    public static let defaultLegacyWindowSeconds: TimeInterval = 5
    public static let defaultMaxEntries: Int = 512

    public let eventTTLSeconds: TimeInterval
    public let legacyWindowSeconds: TimeInterval
    public let maxEntries: Int

    private var eventEntries: [String: Date] = [:]
    private var legacyEntries: [String: Date] = [:]
    private var turnChannelEntries: [String: Date] = [:]

    public init(
        eventTTLSeconds: TimeInterval = defaultEventTTLSeconds,
        legacyWindowSeconds: TimeInterval = defaultLegacyWindowSeconds,
        maxEntries: Int = defaultMaxEntries
    ) {
        self.eventTTLSeconds = max(0, eventTTLSeconds)
        self.legacyWindowSeconds = max(0, legacyWindowSeconds)
        self.maxEntries = max(1, maxEntries)
    }

    /// Claims an event for delivery. Returns `true` if newly seen (deliver), `false` if duplicate (suppress).
    @discardableResult
    public mutating func claim(
        eventID: String?,
        legacyKey: String? = nil,
        now: Date
    ) -> Bool {
        claimWithToken(eventID: eventID, legacyKey: legacyKey, now: now) != nil
    }

    /// Claims an event for delivery and returns a rollback token if newly seen, or `nil` if
    /// duplicate. On delivery failure, pass the token to `release(_:)` so retries can succeed.
    public mutating func claimWithToken(
        eventID: String?,
        legacyKey: String? = nil,
        now: Date
    ) -> NotificationDedupClaimToken? {
        let cleanedEventID = eventID?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let cleanedEventID, !cleanedEventID.isEmpty {
            guard eventTTLSeconds > 0 else { return NotificationDedupClaimToken() }
            if let existing = eventEntries[cleanedEventID] {
                let elapsed = now.timeIntervalSince(existing)
                if elapsed >= 0 && elapsed < eventTTLSeconds {
                    return nil
                }
            }
            eventEntries[cleanedEventID] = now
            pruneIfNeeded(&eventEntries, ttl: eventTTLSeconds, now: now)
            return NotificationDedupClaimToken(eventEntry: (cleanedEventID, now))
        }

        let cleanedLegacy = legacyKey?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let cleanedLegacy, !cleanedLegacy.isEmpty, legacyWindowSeconds > 0 {
            if let existing = legacyEntries[cleanedLegacy] {
                let elapsed = now.timeIntervalSince(existing)
                if elapsed >= 0 && elapsed < legacyWindowSeconds {
                    return nil
                }
            }
            legacyEntries[cleanedLegacy] = now
            pruneIfNeeded(&legacyEntries, ttl: legacyWindowSeconds, now: now)
            return NotificationDedupClaimToken(legacyEntry: (cleanedLegacy, now))
        }
        return NotificationDedupClaimToken()
    }

    /// Non-consuming check for whether `eventID` was already claimed within its TTL.
    public func hasSeen(eventID: String, now: Date) -> Bool {
        let cleaned = eventID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, let ts = eventEntries[cleaned] else { return false }
        let elapsed = now.timeIntervalSince(ts)
        return elapsed >= 0 && elapsed < eventTTLSeconds
    }

    /// Cross-channel bridge for turn-level terminal events (`activity` / `error`) where local watch
    /// lacks the connector's internal `turnSeq` while APNs carries `turn:<dev>:<sess>:<seq>:<type>`.
    /// Never applied to interaction events (`approval` / `question`), so consecutive approvals 2s apart
    /// are NEVER collapsed.
    @discardableResult
    public mutating func claimTurnCompletionBridge(
        deviceID: String,
        sessionID: String?,
        eventType: String,
        now: Date
    ) -> Bool {
        claimTurnCompletionBridgeWithToken(
            deviceID: deviceID,
            sessionID: sessionID,
            eventType: eventType,
            now: now
        ) != nil
    }

    public mutating func claimTurnCompletionBridgeWithToken(
        deviceID: String,
        sessionID: String?,
        eventType: String,
        now: Date
    ) -> NotificationDedupClaimToken? {
        let lower = eventType.lowercased()
        guard lower == "activity" || lower == "error", legacyWindowSeconds > 0 else {
            return NotificationDedupClaimToken()
        }
        let key = "\(deviceID):\(sessionID ?? "*"):\(lower)"
        if let existing = turnChannelEntries[key] {
            let elapsed = now.timeIntervalSince(existing)
            if elapsed >= 0 && elapsed < legacyWindowSeconds {
                return nil
            }
        }
        turnChannelEntries[key] = now
        pruneIfNeeded(&turnChannelEntries, ttl: legacyWindowSeconds, now: now)
        return NotificationDedupClaimToken(turnBridgeEntry: (key, now))
    }

    /// Releases only entries written by `token` whose stored timestamp still matches the token,
    /// never removing a previously committed or subsequently overwritten entry.
    public mutating func release(_ token: NotificationDedupClaimToken) {
        if let entry = token.eventEntry, eventEntries[entry.key] == entry.timestamp {
            eventEntries.removeValue(forKey: entry.key)
        }
        if let entry = token.legacyEntry, legacyEntries[entry.key] == entry.timestamp {
            legacyEntries.removeValue(forKey: entry.key)
        }
        if let entry = token.turnBridgeEntry, turnChannelEntries[entry.key] == entry.timestamp {
            turnChannelEntries.removeValue(forKey: entry.key)
        }
    }

    /// Records a legacy fallback key helper formatted consistently across local watch and APNs.
    public static func makeLegacyKey(
        deviceID: String,
        sessionID: String?,
        eventType: String,
        title: String,
        body: String?
    ) -> String {
        "\(deviceID):\(sessionID ?? ""):\(eventType.lowercased()):\(title):\(body ?? "")"
    }

    public mutating func removeAll() {
        eventEntries.removeAll()
        legacyEntries.removeAll()
        turnChannelEntries.removeAll()
    }

    private func pruneIfNeeded(_ map: inout [String: Date], ttl: TimeInterval, now: Date) {
        guard map.count > maxEntries else { return }
        map = map.filter { _, ts in
            let elapsed = now.timeIntervalSince(ts)
            return elapsed >= 0 && elapsed < ttl
        }
        if map.count > maxEntries {
            let overflow = map.count - maxEntries
            let oldestKeys = map.sorted { $0.value < $1.value }.prefix(overflow).map(\.key)
            for key in oldestKeys {
                map.removeValue(forKey: key)
            }
        }
    }
}

/// Thread-safe reference wrapper around `NotificationEventDedup` shared jointly across
/// `NotificationPolicyEngine`, `LiveActivityCoordinator`, and `AppDelegate.willPresent`.
public final class SharedNotificationEventDedup: @unchecked Sendable {
    private let lock = NSLock()
    private let clock: any ClockService
    private var dedup: NotificationEventDedup

    public init(
        clock: any ClockService,
        eventTTLSeconds: TimeInterval = NotificationEventDedup.defaultEventTTLSeconds,
        legacyWindowSeconds: TimeInterval = NotificationEventDedup.defaultLegacyWindowSeconds,
        maxEntries: Int = NotificationEventDedup.defaultMaxEntries
    ) {
        self.clock = clock
        self.dedup = NotificationEventDedup(
            eventTTLSeconds: eventTTLSeconds,
            legacyWindowSeconds: legacyWindowSeconds,
            maxEntries: maxEntries
        )
    }

    @discardableResult
    public func claim(
        eventID: String?,
        legacyKey: String? = nil,
        now: Date? = nil
    ) -> Bool {
        claimWithToken(eventID: eventID, legacyKey: legacyKey, now: now) != nil
    }

    public func claimWithToken(
        eventID: String?,
        legacyKey: String? = nil,
        now: Date? = nil
    ) -> NotificationDedupClaimToken? {
        let resolvedNow = now ?? clock.nowDate()
        return lock.withLock {
            dedup.claimWithToken(eventID: eventID, legacyKey: legacyKey, now: resolvedNow)
        }
    }

    public func hasSeen(eventID: String, now: Date? = nil) -> Bool {
        let resolvedNow = now ?? clock.nowDate()
        return lock.withLock {
            dedup.hasSeen(eventID: eventID, now: resolvedNow)
        }
    }

    @discardableResult
    public func claimTurnCompletionBridge(
        deviceID: String,
        sessionID: String?,
        eventType: String,
        now: Date? = nil
    ) -> Bool {
        claimTurnCompletionBridgeWithToken(
            deviceID: deviceID,
            sessionID: sessionID,
            eventType: eventType,
            now: now
        ) != nil
    }

    public func claimTurnCompletionBridgeWithToken(
        deviceID: String,
        sessionID: String?,
        eventType: String,
        now: Date? = nil
    ) -> NotificationDedupClaimToken? {
        let resolvedNow = now ?? clock.nowDate()
        return lock.withLock {
            dedup.claimTurnCompletionBridgeWithToken(
                deviceID: deviceID,
                sessionID: sessionID,
                eventType: eventType,
                now: resolvedNow
            )
        }
    }

    public func release(_ token: NotificationDedupClaimToken) {
        lock.withLock {
            dedup.release(token)
        }
    }

    public func removeAll() {
        lock.withLock {
            dedup.removeAll()
        }
    }
}

// MARK: - Per-Session Interaction & Transition Tracker (`ext["aa/pending_interactions"]`)

public struct SessionTransitionAlert: Sendable, Equatable, Hashable {
    public let deviceID: String
    public let sessionID: String
    public let kind: SessionNotificationKind
    public let eventID: String?
    public let interactionID: String?
    public let interactionRole: String?
    public let blocking: Bool?
    public let interactionTitle: String?

    public init(
        deviceID: String,
        sessionID: String,
        kind: SessionNotificationKind,
        eventID: String? = nil,
        interactionID: String? = nil,
        interactionRole: String? = nil,
        blocking: Bool? = nil,
        interactionTitle: String? = nil
    ) {
        self.deviceID = deviceID
        self.sessionID = sessionID
        self.kind = kind
        self.eventID = eventID
        self.interactionID = interactionID
        self.interactionRole = interactionRole
        self.blocking = blocking
        self.interactionTitle = interactionTitle
    }
}

/// Tracks per-session observed states and `seenInteractionIDs` so:
/// 1. Initial `sessions_snapshot` hydration seeds both state and pending interaction IDs silently (0 alerts).
/// 2. Reconnects, history replays, and forked sessions inheriting parent interactions emit 0 alerts.
/// 3. Non-blocking questions (`blocking == false && role == "question"`) emit `.question` while running.
/// 4. Back-to-back blocking approvals with distinct `interaction.id` BOTH emit `.approval` immediately
///    even when session status stays `"waiting"`.
/// 5. Older connectors without `ext["aa/pending_interactions"]` fall back cleanly to state-edge transitions.
public struct SessionInteractionNotificationTracker: Sendable {
    public static let maxTrackedSessions = 500
    public static let maxSeenIDsPerSession = 500

    private var observedStates: [String: String] = [:]
    private var seenInteractionIDs: [String: [String]] = [:]
    private var sessionInsertionOrder: [String] = []

    public init() {}

    /// Silently seeds all sessions from a `sessions_snapshot` (or initial cache/control hydration).
    public mutating func seedSnapshot(deviceID: String, sessions: [MergedSessionItem]) {
        for session in sessions {
            seedSession(session, deviceIDOverride: deviceID)
        }
    }

    /// Silently seeds a single session (e.g., on `prependSession` / `forkSession` / initial cache).
    /// Also optionally copies `inheritedSeenIDs` from a forked parent session.
    public mutating func seedSession(
        _ session: MergedSessionItem,
        deviceIDOverride: String? = nil,
        inheritedSeenIDs: [String] = []
    ) {
        let devID = deviceIDOverride ?? session.deviceID
        let key = Self.key(deviceID: devID, sessionID: session.id)
        observedStates[key] = session.state
        touchSessionOrder(key)
        if seenInteractionIDs[key] == nil {
            seenInteractionIDs[key] = []
        }
        for id in inheritedSeenIDs {
            rememberSeenID(id, for: key)
        }
        for interaction in session.pendingInteractions {
            rememberSeenID(interaction.id, for: key)
        }
    }

    /// Copies the known seen interaction IDs from a parent session (useful when forking).
    public func seenIDs(deviceID: String, sessionID: String) -> [String] {
        seenInteractionIDs[Self.key(deviceID: deviceID, sessionID: sessionID)] ?? []
    }

    public mutating func removeSession(deviceID: String, sessionID: String) {
        let key = Self.key(deviceID: deviceID, sessionID: sessionID)
        observedStates.removeValue(forKey: key)
        seenInteractionIDs.removeValue(forKey: key)
        sessionInsertionOrder.removeAll { $0 == key }
    }

    public mutating func removeDevice(_ deviceID: String) {
        let prefix = "\(deviceID):"
        observedStates = observedStates.filter { !$0.key.hasPrefix(prefix) }
        seenInteractionIDs = seenInteractionIDs.filter { !$0.key.hasPrefix(prefix) }
        sessionInsertionOrder.removeAll { $0.hasPrefix(prefix) }
    }

    public mutating func removeAll() {
        observedStates.removeAll()
        seenInteractionIDs.removeAll()
        sessionInsertionOrder.removeAll()
    }

    /// Evaluates a live `session_upsert` and returns 0 or more user-notifiable transitions/interactions.
    /// First-ever observation of a session (`previousState == nil`) seeds silently without alerting,
    /// protecting reconnect replays and forked sessions inheriting parent interactions.
    public mutating func evaluateUpsert(
        deviceID: String,
        session: MergedSessionItem
    ) -> [SessionTransitionAlert] {
        let key = Self.key(deviceID: deviceID, sessionID: session.id)
        guard let previousState = observedStates[key] else {
            // Never seen before (initial appearance / fork / replay): seed silently, emit 0 alerts.
            seedSession(session, deviceIDOverride: deviceID)
            return []
        }

        observedStates[key] = session.state
        touchSessionOrder(key)
        var alerts: [SessionTransitionAlert] = []
        var emittedInteractionApproval = false

        // 1. Structured `ext["aa/pending_interactions"]` alerts (distinct IDs, non-blocking questions, back-to-back approvals)
        for interaction in session.pendingInteractions {
            guard !hasSeenID(interaction.id, for: key) else { continue }
            rememberSeenID(interaction.id, for: key)
            guard let kind = interaction.notificationKind else { continue }
            let eventID = NotificationEventID.interaction(
                deviceID: deviceID,
                sessionID: session.id,
                interactionID: interaction.id
            )
            let cleanedTitle = interaction.title.trimmingCharacters(in: .whitespacesAndNewlines)
            alerts.append(SessionTransitionAlert(
                deviceID: deviceID,
                sessionID: session.id,
                kind: kind,
                eventID: eventID,
                interactionID: interaction.id,
                interactionRole: interaction.role,
                blocking: interaction.blocking,
                interactionTitle: cleanedTitle.isEmpty ? nil : cleanedTitle
            ))
            if kind == .approval {
                emittedInteractionApproval = true
            }
        }

        // 2. State-edge transitions:
        //    - Legacy Connectors without `aa/pending_interactions` fall back to state-edge `.approval`.
        //    - Completion (`.complete`) and runtime errors (`.error`) always use state-edge transitions.
        if let stateKind = SessionNotificationPolicy.detectTransition(
            previousState: previousState,
            nextState: session.state
        ) {
            switch stateKind {
            case .approval:
                if !emittedInteractionApproval && session.pendingInteractions.isEmpty {
                    alerts.append(SessionTransitionAlert(
                        deviceID: deviceID,
                        sessionID: session.id,
                        kind: .approval,
                        eventID: nil,
                        blocking: true
                    ))
                }
            case .complete, .error:
                alerts.append(SessionTransitionAlert(
                    deviceID: deviceID,
                    sessionID: session.id,
                    kind: stateKind,
                    eventID: nil
                ))
            case .question:
                break
            }
        }

        return alerts
    }

    private func hasSeenID(_ id: String, for key: String) -> Bool {
        seenInteractionIDs[key]?.contains(id) == true
    }

    private mutating func rememberSeenID(_ id: String, for key: String) {
        var list = seenInteractionIDs[key] ?? []
        if list.contains(id) { return }
        list.append(id)
        if list.count > Self.maxSeenIDsPerSession {
            list.removeFirst(list.count - Self.maxSeenIDsPerSession)
        }
        seenInteractionIDs[key] = list
    }

    private mutating func touchSessionOrder(_ key: String) {
        if let idx = sessionInsertionOrder.firstIndex(of: key) {
            sessionInsertionOrder.remove(at: idx)
        }
        sessionInsertionOrder.append(key)
        while sessionInsertionOrder.count > Self.maxTrackedSessions {
            let evicted = sessionInsertionOrder.removeFirst()
            observedStates.removeValue(forKey: evicted)
            seenInteractionIDs.removeValue(forKey: evicted)
        }
    }

    private static func key(deviceID: String, sessionID: String) -> String {
        "\(deviceID):\(sessionID)"
    }
}

// MARK: - Foreground / Background Channel Policy & E2EE / LAN Privacy Redaction

public struct ChannelPolicyInput: Sendable, Equatable {
    public var eventType: String
    public var appInForeground: Bool
    public var viewingTargetSession: Bool
    public var onlyWhenBackground: Bool
    public var notificationsEnabled: Bool
    public var categoryEnabled: Bool
    public var soundEnabled: Bool
    public var questionSoundEnabled: Bool
    public var hasActiveLiveActivity: Bool
    public var liveActivityExpandEnabled: Bool

    public init(
        eventType: String,
        appInForeground: Bool,
        viewingTargetSession: Bool,
        onlyWhenBackground: Bool,
        notificationsEnabled: Bool,
        categoryEnabled: Bool,
        soundEnabled: Bool,
        questionSoundEnabled: Bool = false,
        hasActiveLiveActivity: Bool = false,
        liveActivityExpandEnabled: Bool = false
    ) {
        self.eventType = eventType
        self.appInForeground = appInForeground
        self.viewingTargetSession = viewingTargetSession
        self.onlyWhenBackground = onlyWhenBackground
        self.notificationsEnabled = notificationsEnabled
        self.categoryEnabled = categoryEnabled
        self.soundEnabled = soundEnabled
        self.questionSoundEnabled = questionSoundEnabled
        self.hasActiveLiveActivity = hasActiveLiveActivity
        self.liveActivityExpandEnabled = liveActivityExpandEnabled
    }
}

public struct ChannelPolicyDecision: Sendable, Equatable {
    public let showBanner: Bool
    public let playSound: Bool
    public let expandLiveActivity: Bool
    public let allowSilentStatusUpdate: Bool
    public let fallbackNormalPush: Bool

    public init(
        showBanner: Bool,
        playSound: Bool,
        expandLiveActivity: Bool,
        allowSilentStatusUpdate: Bool,
        fallbackNormalPush: Bool = false
    ) {
        self.showBanner = showBanner
        self.playSound = playSound
        self.expandLiveActivity = expandLiveActivity
        self.allowSilentStatusUpdate = allowSilentStatusUpdate
        self.fallbackNormalPush = fallbackNormalPush
    }
}

/// Pure foreground/background channel routing decision aligned 1:1 with
/// `contracts/aa-v3/notifications-and-live-activity.json` and `server-v3/aa_control/core/live_activity_merge.py`.
public enum NotificationChannelPolicy {
    public static func evaluate(_ input: ChannelPolicyInput) -> ChannelPolicyDecision {
        let lower = input.eventType.lowercased()
        if let parsed = NotificationEventType(rawValue: lower), parsed.isLiveActivityOnly {
            return ChannelPolicyDecision(
                showBanner: false,
                playSound: false,
                expandLiveActivity: false,
                allowSilentStatusUpdate: true,
                fallbackNormalPush: false
            )
        }

        if !input.notificationsEnabled || !input.categoryEnabled {
            return ChannelPolicyDecision(
                showBanner: false,
                playSound: false,
                expandLiveActivity: false,
                allowSilentStatusUpdate: true,
                fallbackNormalPush: false
            )
        }

        if input.appInForeground && input.viewingTargetSession {
            return ChannelPolicyDecision(
                showBanner: false,
                playSound: false,
                expandLiveActivity: false,
                allowSilentStatusUpdate: true,
                fallbackNormalPush: false
            )
        }

        if input.appInForeground && input.onlyWhenBackground {
            return ChannelPolicyDecision(
                showBanner: false,
                playSound: false,
                expandLiveActivity: false,
                allowSilentStatusUpdate: true,
                fallbackNormalPush: false
            )
        }

        let wantSound = (lower == "question")
            ? (input.questionSoundEnabled && input.soundEnabled)
            : input.soundEnabled

        if input.hasActiveLiveActivity && input.liveActivityExpandEnabled {
            return ChannelPolicyDecision(
                showBanner: false,
                playSound: wantSound,
                expandLiveActivity: true,
                allowSilentStatusUpdate: true,
                fallbackNormalPush: true
            )
        }

        return ChannelPolicyDecision(
            showBanner: true,
            playSound: wantSound,
            expandLiveActivity: false,
            allowSilentStatusUpdate: true,
            fallbackNormalPush: false
        )
    }

    public static func shouldFallbackOnLiveActivityFailure(
        notificationsEnabled: Bool,
        categoryEnabled: Bool,
        laDeliveryFailed: Bool
    ) -> Bool {
        laDeliveryFailed && notificationsEnabled && categoryEnabled
    }

    public static func isCollaboratorEventAllowed(
        actorRole: String?,
        notifySharedActivity: Bool
    ) -> Bool {
        if actorRole == "collaborator" {
            return notifySharedActivity
        }
        return true
    }
}

/// Canonical Cloud E2EE redaction constants matching `contracts/aa-v3/notifications-and-live-activity.json`.
public enum E2EENotificationRedaction {
    public static let pushTitle = "Agents Anywhere"
    public static let liveActivityTitle = "已加密"

    public static func genericAlert(for eventType: String) -> String {
        switch eventType.lowercased() {
        case "approval":
            return "您有一条待处理的审批请求，请打开客户端查看。"
        case "question":
            return "您有一条待查看的 Agent 提问，请打开客户端查看。"
        case "error":
            return "加密设备有状态提醒，请打开客户端查看。"
        default:
            return "加密设备有新动态，请打开客户端查看。"
        }
    }
}

/// Separates *Cloud E2EE server redaction* (`isCloudEncrypted`) from *Local LAN direct* (`isLanDirect`).
///
/// - Cloud E2EE devices (`modeHint == "encrypted"` && `!isLanDirect`) are ALWAYS redacted both on server
///   uploads AND in local notifications / Live Activities (never leaking plaintext titles/details/session_id).
/// - Local LAN direct devices (`isLanDirect == true`, e.g., LAN-only workbench) NEVER upload to `server-v3`,
///   and local-only `UNUserNotificationCenter` alerts & local-only Live Activities display real titles,
///   details, agent icons, and session deep links instead of falsely redacting them as `"已加密"`.
public enum DeviceNotificationPrivacy {
    public static func isCloudEncrypted(modeHint: String?, isLanDirect: Bool) -> Bool {
        modeHint == "encrypted" && !isLanDirect
    }

    public static func shouldRedactForServer(modeHint: String?, isLanDirect: Bool) -> Bool {
        // Any encrypted device MUST be redacted before leaving the device.
        modeHint == "encrypted"
    }

    public static func shouldRedactForLocalDisplay(modeHint: String?, isLanDirect: Bool) -> Bool {
        isCloudEncrypted(modeHint: modeHint, isLanDirect: isLanDirect)
    }
}
