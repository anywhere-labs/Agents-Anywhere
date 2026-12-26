// Pure immutable snapshot, event, and agent-display helpers for `NotificationPolicyEngine`
// (1:1 symmetric with Android `:core/push/NotificationPolicyEngine.kt`).

import Foundation

/// Authoritative immutable snapshot emitted by `NotificationPolicyEngine` via `ScopedSnapshotHub`.
public struct NotificationPolicySnapshot: Sendable, Equatable {
    public let pushEnabled: Bool
    public let liveActivitiesEnabled: Bool
    public let liveActivityPushToStartEnabled: Bool
    public let liveActivityExpandOnProgress: Bool
    public let notifyOnApproval: Bool
    public let notifyOnQuestion: Bool
    public let notifyOnComplete: Bool
    public let notifyOnError: Bool
    public let notifySound: Bool
    public let notifyQuestionSound: Bool
    public let onlyWhenBackground: Bool
    public let notifySharedActivity: Bool
    public let prefsSaving: Bool
    public let pushState: PushSyncState
    public let revision: UInt64

    public init(
        pushEnabled: Bool = true,
        liveActivitiesEnabled: Bool = true,
        liveActivityPushToStartEnabled: Bool = true,
        liveActivityExpandOnProgress: Bool = false,
        notifyOnApproval: Bool = true,
        notifyOnQuestion: Bool = true,
        notifyOnComplete: Bool = true,
        notifyOnError: Bool = true,
        notifySound: Bool = true,
        notifyQuestionSound: Bool = false,
        onlyWhenBackground: Bool = true,
        notifySharedActivity: Bool = false,
        prefsSaving: Bool = false,
        pushState: PushSyncState = PushSyncState(),
        revision: UInt64 = 0
    ) {
        self.pushEnabled = pushEnabled
        self.liveActivitiesEnabled = liveActivitiesEnabled
        self.liveActivityPushToStartEnabled = liveActivityPushToStartEnabled
        self.liveActivityExpandOnProgress = liveActivityExpandOnProgress
        self.notifyOnApproval = notifyOnApproval
        self.notifyOnQuestion = notifyOnQuestion
        self.notifyOnComplete = notifyOnComplete
        self.notifyOnError = notifyOnError
        self.notifySound = notifySound
        self.notifyQuestionSound = notifyQuestionSound
        self.onlyWhenBackground = onlyWhenBackground
        self.notifySharedActivity = notifySharedActivity
        self.prefsSaving = prefsSaving
        self.pushState = pushState
        self.revision = revision
    }

    internal func with(
        pushEnabled: Bool? = nil,
        liveActivitiesEnabled: Bool? = nil,
        liveActivityPushToStartEnabled: Bool? = nil,
        liveActivityExpandOnProgress: Bool? = nil,
        notifyOnApproval: Bool? = nil,
        notifyOnQuestion: Bool? = nil,
        notifyOnComplete: Bool? = nil,
        notifyOnError: Bool? = nil,
        notifySound: Bool? = nil,
        notifyQuestionSound: Bool? = nil,
        onlyWhenBackground: Bool? = nil,
        notifySharedActivity: Bool? = nil,
        prefsSaving: Bool? = nil,
        pushState: PushSyncState? = nil
    ) -> NotificationPolicySnapshot {
        NotificationPolicySnapshot(
            pushEnabled: pushEnabled ?? self.pushEnabled,
            liveActivitiesEnabled: liveActivitiesEnabled ?? self.liveActivitiesEnabled,
            liveActivityPushToStartEnabled: liveActivityPushToStartEnabled ?? self.liveActivityPushToStartEnabled,
            liveActivityExpandOnProgress: liveActivityExpandOnProgress ?? self.liveActivityExpandOnProgress,
            notifyOnApproval: notifyOnApproval ?? self.notifyOnApproval,
            notifyOnQuestion: notifyOnQuestion ?? self.notifyOnQuestion,
            notifyOnComplete: notifyOnComplete ?? self.notifyOnComplete,
            notifyOnError: notifyOnError ?? self.notifyOnError,
            notifySound: notifySound ?? self.notifySound,
            notifyQuestionSound: notifyQuestionSound ?? self.notifyQuestionSound,
            onlyWhenBackground: onlyWhenBackground ?? self.onlyWhenBackground,
            notifySharedActivity: notifySharedActivity ?? self.notifySharedActivity,
            prefsSaving: prefsSaving ?? self.prefsSaving,
            pushState: pushState ?? self.pushState,
            revision: self.revision
        )
    }

    internal func withRevision(_ rev: UInt64) -> NotificationPolicySnapshot {
        NotificationPolicySnapshot(
            pushEnabled: pushEnabled,
            liveActivitiesEnabled: liveActivitiesEnabled,
            liveActivityPushToStartEnabled: liveActivityPushToStartEnabled,
            liveActivityExpandOnProgress: liveActivityExpandOnProgress,
            notifyOnApproval: notifyOnApproval,
            notifyOnQuestion: notifyOnQuestion,
            notifyOnComplete: notifyOnComplete,
            notifyOnError: notifyOnError,
            notifySound: notifySound,
            notifyQuestionSound: notifyQuestionSound,
            onlyWhenBackground: onlyWhenBackground,
            notifySharedActivity: notifySharedActivity,
            prefsSaving: prefsSaving,
            pushState: pushState,
            revision: rev
        )
    }
}

/// Typed shell-facing side effects emitted by `NotificationPolicyEngine` (zero reverse Host protocol).
public enum NotificationPolicyEvent: Sendable {
    case toastMessage(message: String, tone: String)
    case ensurePushPermission(route: IosPushRoute)
    case ensureLocalPermission
    case syncPushToStart(
        force: Bool,
        isSignedIn: Bool,
        liveActivitiesEnabled: Bool,
        pushToStartEnabled: Bool,
        serverSupportsPushToStart: Bool,
        alertPreferences: LiveActivityAlertPreferences,
        accountID: String?
    )
    case featureUsed(feature: String)
    case clientError(module: String, errorCode: String)
}
