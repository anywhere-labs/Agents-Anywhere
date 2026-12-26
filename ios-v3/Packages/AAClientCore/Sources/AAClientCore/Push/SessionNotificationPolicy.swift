// Pure client-side notification policy, shared/collaborator activity classification,
// unread badge filtering, and 15-second manual-interrupt suppression.
// 1:1 aligned with `web-v3/lib/notifications/dispatcher.ts` and `notification-monitor.tsx`.

import Foundation

public enum SessionNotificationKind: String, Sendable, Equatable, Hashable {
    case approval
    case question
    case complete
    case error

    public var pushEventType: String {
        switch self {
        case .approval: return "approval"
        case .question: return "question"
        case .complete: return "activity"
        case .error: return "error"
        }
    }

    public init?(pushEventType: String) {
        switch pushEventType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "approval": self = .approval
        case "question": self = .question
        case "activity", "complete": self = .complete
        case "error": self = .error
        default: return nil
        }
    }
}

public struct SessionNotificationPreferences: Sendable, Equatable {
    public var enabled: Bool
    public var onApproval: Bool
    public var onQuestion: Bool
    public var onComplete: Bool
    public var onError: Bool
    public var soundEnabled: Bool
    public var questionSoundEnabled: Bool
    public var notifySharedActivity: Bool
    public var onlyWhenBackground: Bool

    public init(
        enabled: Bool = true,
        onApproval: Bool = true,
        onQuestion: Bool = true,
        onComplete: Bool = true,
        onError: Bool = true,
        soundEnabled: Bool = true,
        questionSoundEnabled: Bool = false,
        notifySharedActivity: Bool = false,
        onlyWhenBackground: Bool = true
    ) {
        self.enabled = enabled
        self.onApproval = onApproval
        self.onQuestion = onQuestion
        self.onComplete = onComplete
        self.onError = onError
        self.soundEnabled = soundEnabled
        self.questionSoundEnabled = questionSoundEnabled
        self.notifySharedActivity = notifySharedActivity
        self.onlyWhenBackground = onlyWhenBackground
    }
}

/// Remembers manual Stop/Interrupt clicks on sessions for 15 seconds so the resulting
/// `running/waiting -> idle/error` transition does not trigger a spurious notification.
public struct SessionInterruptTracker: Sendable {
    public static let suppressWindowSeconds: TimeInterval = 15.0

    private let clock: any ClockService
    private var markedAtByKey: [String: Date] = [:]

    public init(clock: any ClockService) {
        self.clock = clock
    }

    public mutating func markInterrupted(
        deviceID: String,
        sessionID: String,
        now: Date? = nil
    ) {
        let resolvedNow = now ?? clock.nowDate()
        markedAtByKey[Self.key(deviceID: deviceID, sessionID: sessionID)] = resolvedNow
        pruneIfNeeded(now: resolvedNow)
    }

    public mutating func clear(deviceID: String, sessionID: String) {
        markedAtByKey.removeValue(forKey: Self.key(deviceID: deviceID, sessionID: sessionID))
    }

    /// Non-consuming check for whether the session was manually interrupted within the last 15 seconds.
    public func isRecentlyInterrupted(
        deviceID: String,
        sessionID: String,
        now: Date? = nil
    ) -> Bool {
        let resolvedNow = now ?? clock.nowDate()
        let k = Self.key(deviceID: deviceID, sessionID: sessionID)
        guard let ts = markedAtByKey[k] else { return false }
        let elapsed = resolvedNow.timeIntervalSince(ts)
        return elapsed >= 0 && elapsed < Self.suppressWindowSeconds
    }

    /// Consumes and returns `true` when the session was manually interrupted within the last 15 seconds.
    @discardableResult
    public mutating func consumeIfRecent(
        deviceID: String,
        sessionID: String,
        now: Date? = nil
    ) -> Bool {
        let resolvedNow = now ?? clock.nowDate()
        let k = Self.key(deviceID: deviceID, sessionID: sessionID)
        guard let ts = markedAtByKey.removeValue(forKey: k) else {
            return false
        }
        let elapsed = resolvedNow.timeIntervalSince(ts)
        return elapsed >= 0 && elapsed < Self.suppressWindowSeconds
    }

    public mutating func removeAll() {
        markedAtByKey.removeAll()
    }

    private mutating func pruneIfNeeded(now: Date) {
        guard markedAtByKey.count > 100 else { return }
        markedAtByKey = markedAtByKey.filter { _, ts in
            let elapsed = now.timeIntervalSince(ts)
            return elapsed >= 0 && elapsed < Self.suppressWindowSeconds
        }
    }

    private static func key(deviceID: String, sessionID: String) -> String {
        "\(deviceID)::\(sessionID)"
    }
}

public enum SessionNotificationPolicy {
    /// Returns `true` when a session belongs to shared or collaborator activity:
    /// - The session lives on a device shared with the current user (`isSharedDevice`).
    /// - A collaborator triggered the latest turn on one of the user's own devices
    ///   (`lastActorRole == "collaborator"`, or a non-empty `lastActorUserID != currentUserID`).
    ///
    /// Backward compatibility: older Connectors (<= beta.7) omit both `aa/last_actor_role` and
    /// `aa/last_actor_user_id`; on owned devices this returns `false` so existing alerts continue working.
    public static func isSharedActivitySession(
        isSharedDevice: Bool,
        lastActorRole: String?,
        lastActorUserID: String?,
        currentUserID: String?
    ) -> Bool {
        if isSharedDevice { return true }
        if lastActorRole == "collaborator" { return true }
        let actorID = lastActorUserID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let myID = currentUserID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !actorID.isEmpty && !myID.isEmpty && actorID != myID {
            return true
        }
        return false
    }

    /// Detects a user-notifiable live transition between two observed states of the same session.
    /// Initial snapshots (`previousState == nil`) never trigger notifications.
    public static func detectTransition(
        previousState: String?,
        nextState: String
    ) -> SessionNotificationKind? {
        guard let prev = previousState, prev != nextState else { return nil }
        if nextState == "waiting" || nextState == "waiting_interaction" {
            return .approval
        }
        if nextState == "error" {
            return .error
        }
        let wasActive = prev == "running" || prev == "waiting" || prev == "waiting_interaction"
        if wasActive && nextState == "idle" {
            return .complete
        }
        return nil
    }

    /// Evaluates whether a completion/error transition should be suppressed due to manual Stop/Interrupt.
    public static func shouldSuppressManualInterrupt(
        kind: SessionNotificationKind,
        locallyInterrupted: Bool,
        lastInterruptedAt: String?
    ) -> Bool {
        guard kind == .complete || kind == .error else { return false }
        if locallyInterrupted { return true }
        let remoteMarker = lastInterruptedAt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return !remoteMarker.isEmpty
    }

    /// Evaluates whether a client-side local notification should be delivered for a live transition.
    public static func shouldDeliver(
        kind: SessionNotificationKind,
        prefs: SessionNotificationPreferences,
        isSharedActivity: Bool,
        isAppForeground: Bool,
        isViewingTarget: Bool
    ) -> Bool {
        guard prefs.enabled else { return false }
        if isSharedActivity && !prefs.notifySharedActivity { return false }
        switch kind {
        case .approval where !prefs.onApproval:
            return false
        case .question where !prefs.onQuestion:
            return false
        case .complete where !prefs.onComplete:
            return false
        case .error where !prefs.onError:
            return false
        default:
            break
        }
        if isAppForeground && isViewingTarget { return false }
        if prefs.onlyWhenBackground && isAppForeground { return false }
        return true
    }

    /// Determines whether a delivered notification of `kind` should play an audible sound.
    /// Non-blocking questions are silent by default (`questionSoundEnabled == false`).
    public static func shouldPlaySound(
        kind: SessionNotificationKind,
        prefs: SessionNotificationPreferences
    ) -> Bool {
        guard prefs.soundEnabled else { return false }
        if kind == .question {
            return prefs.questionSoundEnabled
        }
        return true
    }

    /// Computes the app icon unread badge count across visible sessions, filtering out
    /// shared/collaborator activity whenever `notifySharedActivity` is disabled.
    public static func computeUnreadBadgeCount(
        sessions: [MergedSessionItem],
        sharedDeviceIDs: Set<String>,
        currentUserID: String?,
        notifyEnabled: Bool,
        notifySharedActivity: Bool
    ) -> Int {
        guard notifyEnabled else { return 0 }
        var count = 0
        for session in sessions {
            if session.isHiddenByMeta { continue }
            let needsAttention = session.state == "waiting"
                || session.state == "waiting_interaction"
                || session.unread
            guard needsAttention else { continue }
            if !notifySharedActivity {
                let isShared = isSharedActivitySession(
                    isSharedDevice: sharedDeviceIDs.contains(session.deviceID),
                    lastActorRole: session.lastActorRole,
                    lastActorUserID: session.lastActorUserID,
                    currentUserID: currentUserID
                )
                if isShared { continue }
            }
            count += 1
        }
        return count
    }
}
