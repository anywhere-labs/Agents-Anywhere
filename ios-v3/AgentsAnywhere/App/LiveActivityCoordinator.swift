// Drives iOS 26 Dynamic Island & Lock Screen Live Activities (`SessionActivityAttributes`),
// combining zero-latency local ActivityKit updates with `server-v3` APNs `liveactivity` push token
// registration (`PUT/DELETE /push/live-activity`, gracefully ignoring HTTP 404 on older servers).
//
// Key lifecycle guarantees:
// 1. Terminal retention activities (`act.end(..., dismissalPolicy: .after(...))`) are tracked separately
//    from live `.active` activities (`retainedEndedActivityID`) so a subsequent turn ALWAYS requests a
//    fresh Activity instead of calling `act.update(...)` on an already-ended zombie.
// 2. Every live Activity observes `act.activityStateUpdates` AND reconciles against `Activity.activities`
//    on foreground wake / `sync()`, immediately clearing local + server state after remote APNs `event: "end"`
//    or manual swipe dismissal.
// 3. Replacement (`end` → `request`) is strictly serialized through a single coalesced transition loop so
//    rapid `sync()` bursts never cancel each other and leave the island stranded.

import AAClientCore
import ActivityKit
import Foundation
import Observation
import UIKit

@MainActor
@Observable
final class LiveActivityCoordinator {
    private struct PendingActivityRequest {
        let key: String
        let context: SessionActivityStaticContext
        let state: SessionActivityState
    }

    private struct CachedSessionProgress {
        var todoDone: Int
        var todoTotal: Int
        var activeDetail: String?
        var waitingDetail: String?
        var updatedAtEpoch: Double
    }

    private struct AlertSuppressionRecord {
        let reason: LiveActivityAlertReason
        let recordedAt: Date
    }

    private struct TrackedActiveSessionMeta {
        let deviceID: String
        let sessionID: String
        let deviceName: String
        let title: String
        let phase: LiveActivityPhase
        let encrypted: Bool
    }

    @ObservationIgnored private let auth: AuthSession
    @ObservationIgnored private let coordinatorScope: Scope?
    @ObservationIgnored private let pushToStart: LiveActivityPushToStartCoordinator
    @ObservationIgnored private let eventDedup: SharedNotificationEventDedup
    @ObservationIgnored private var activeActivityID: String?
    @ObservationIgnored private var activeContext: SessionActivityStaticContext?
    @ObservationIgnored private var activeState: SessionActivityState?
    @ObservationIgnored private var retainedEndedActivityID: String?
    @ObservationIgnored private var retainedEndedSessionKey: String?
    @ObservationIgnored private let activeTokenSlot = ScopedTaskSlot()
    @ObservationIgnored private let activeStateSlot = ScopedTaskSlot()
    @ObservationIgnored private let activityUpdatesSlot = ScopedTaskSlot()
    @ObservationIgnored private let pushToStartTokenSlot = ScopedTaskSlot()
    @ObservationIgnored private let pendingThrottledUpdateSlot = ScopedTaskSlot()
    @ObservationIgnored private let deferredEndSlot = ScopedTaskSlot()
    @ObservationIgnored private var deferredEndActivityID: String?
    @ObservationIgnored private let transitionSlot = ScopedTaskSlot()
    @ObservationIgnored private var pendingDesiredRequest: PendingActivityRequest?
    @ObservationIgnored private var pendingEndingIDs: [String] = []
    @ObservationIgnored private var registeredActivityID: String?
    @ObservationIgnored private var registeredPushToken: String?
    @ObservationIgnored private var lastServerPayloadSignature: String?
    @ObservationIgnored private var lastServerTrackedSessions: [LiveActivityTrackedSessionPayload] = []
    @ObservationIgnored private var lastServerTotalActiveCount: Int = 0
    @ObservationIgnored private var lastServerPrimaryIsLanOnly: Bool = false
    @ObservationIgnored private var lastIsSignedIn: Bool = false
    @ObservationIgnored private var pushToStartSyncSeq: UInt64 = 0
    @ObservationIgnored private var pushToStartSignOutEpoch: UInt64 = 0
    @ObservationIgnored private var isSigningOutPushToStart: Bool = false
    @ObservationIgnored private var lastPinnedDeviceEncrypted: Bool = false
    @ObservationIgnored private var previousTrackedByKey: [String: TrackedActiveSessionMeta] = [:]
    @ObservationIgnored private var lastUpdateSentAt: Date = .distantPast
    @ObservationIgnored private var lastProgressAlertEpoch: Double?
    @ObservationIgnored private var alertPreferences = LiveActivityAlertPreferences()
    @ObservationIgnored private var notifyOnlyWhenBackground: Bool = false
    @ObservationIgnored private var recentlyAlertedByKey: [String: AlertSuppressionRecord] = [:]
    @ObservationIgnored private var backgroundFlushTaskID: UIBackgroundTaskIdentifier = .invalid
    @ObservationIgnored private let backgroundFlushTimerSlot = ScopedTaskSlot()
    @ObservationIgnored var onActivityStarted: (() -> Void)?
    @ObservationIgnored private var turnStartEpochs: [String: Double] = [:]
    @ObservationIgnored private var lastOpenedEpochs: [String: Double] = [:]
    @ObservationIgnored private var cachedProgressByKey: [String: CachedSessionProgress] = [:]
    @ObservationIgnored private var isAppForeground: Bool = true

    private static let maxTrackedOpenedSessions = 64
    private static let alertSuppressionWindowSeconds: TimeInterval = 12.0
    private static let completionIslandExpandHoldSeconds: Double = 5.0

    private(set) var activeSessionKey: String?
    private(set) var pinnedSessionKey: String?
    private(set) var isDemoActivity: Bool = false

    var isSupportedBySystem: Bool {
        ActivityAuthorizationInfo().areActivitiesEnabled
    }

    var hasActiveActivity: Bool {
        activeSessionKey != nil
    }

    init(
        auth: AuthSession,
        appScope: Scope,
        eventDedup: SharedNotificationEventDedup
    ) {
        self.auth = auth
        let pushScope = try? appScope.fork("live-activity")
        self.coordinatorScope = pushScope
        self.eventDedup = eventDedup
        self.pushToStart = LiveActivityPushToStartCoordinator(
            ownerScope: pushScope ?? appScope,
            registrar: AuthSessionLiveActivityPushToStartRegistrar(auth: auth)
        )
        adoptExistingActivitiesIfNeeded()
        observeSystemActivityUpdates()
        observePushToStartTokens()
    }

    deinit {
        coordinatorScope?.disposeAsync()
    }

    func syncPushToStartRegistration(
        isSignedIn: Bool,
        liveActivitiesEnabled: Bool,
        pushToStartEnabled: Bool,
        serverSupportsPushToStart: Bool,
        alertPreferences: LiveActivityAlertPreferences,
        accountID: String? = nil,
        force: Bool = false
    ) async {
        if isSigningOutPushToStart && isSignedIn {
            return
        }
        if isSignedIn && !pushToStartTokenSlot.isActive {
            observePushToStartTokens()
        }
        let capturedSignOutEpoch = pushToStartSignOutEpoch
        pushToStartSyncSeq &+= 1
        let seq = pushToStartSyncSeq
        self.lastIsSignedIn = isSignedIn
        self.alertPreferences = alertPreferences
        let input = LiveActivityPushToStartSyncInput(
            isSignedIn: isSignedIn,
            liveActivitiesEnabled: liveActivitiesEnabled,
            pushToStartEnabled: pushToStartEnabled,
            serverSupportsPushToStart: serverSupportsPushToStart,
            apnsEnvironment: apnsEnvironment,
            alertPreferences: alertPreferences,
            accountID: accountID
        )
        _ = await pushToStart.sync(input: input, force: force, sequence: seq)
        // Also immediately re-sync any active registered Live Activity so updated category/sound prefs take effect right away.
        // Re-verify sign-in & sign-out epoch after suspension so a concurrent sign-out never triggers a stale PUT.
        if isSignedIn,
           self.lastIsSignedIn,
           !self.isSigningOutPushToStart,
           self.pushToStartSignOutEpoch == capturedSignOutEpoch,
           let activityID = activeActivityID,
           let context = activeContext,
           let state = activeState
        {
            syncServerTokenMetadataIfNeeded(activityID: activityID, context: context, state: state)
        }
    }

    func handleSignOut() async {
        isSigningOutPushToStart = true
        defer { isSigningOutPushToStart = false }
        pushToStartSignOutEpoch &+= 1
        pushToStartSyncSeq &+= 1
        let seq = pushToStartSyncSeq
        lastIsSignedIn = false
        pushToStartTokenSlot.clear()
        previousTrackedByKey.removeAll()
        lastServerTrackedSessions.removeAll()
        lastServerTotalActiveCount = 0
        await pushToStart.handleSignOut(sequence: seq)
        endAll()
    }

    func isPinned(deviceID: String, sessionID: String) -> Bool {
        pinnedSessionKey == "\(deviceID):\(sessionID)"
    }

    func setAppForeground(_ foreground: Bool, destination: MainDestination) {
        isAppForeground = foreground
        if foreground {
            endBackgroundFlushAssertion()
            reconcileWithSystemActivities()
            if case .conversation(let deviceID, let sessionID) = destination {
                let key = "\(deviceID):\(sessionID)"
                if lastOpenedEpochs[key] == nil {
                    recordOpened(deviceID: deviceID, sessionID: sessionID)
                }
                dismissIfViewingCompleted(deviceID: deviceID, sessionID: sessionID)
            }
            if pendingDesiredRequest != nil {
                drainLifecycleTransitions()
            }
        } else {
            beginBackgroundFlushAssertionIfNeeded()
        }
    }

    /// Returns `true` when this coordinator JUST expanded the Dynamic Island for the same session
    /// & notification kind (within 12s), allowing `NotificationPolicyEngine` to suppress duplicate local banners
    /// without dropping alerts for sessions not covered by an island expansion.
    func didAlertOnIslandRecently(
        deviceID: String,
        sessionID: String?,
        encrypted: Bool,
        kind: SessionNotificationKind
    ) -> Bool {
        pruneExpiredAlertSuppressions()
        let expectedReason: LiveActivityAlertReason
        switch kind {
        case .approval: expectedReason = .waitingApproval
        case .question: expectedReason = .waitingQuestion
        case .complete: expectedReason = .completed
        case .error: expectedReason = .error
        }
        let keys = alertSuppressionKeys(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted)
        return keys.contains { key in
            recentlyAlertedByKey[key]?.reason == expectedReason
        }
    }

    /// Returns `true` when this iPhone already covers `(deviceID, sessionID)` via an active or
    /// just-alerted Live Activity on the Dynamic Island (used by `AppDelegate.willPresent` to
    /// avoid double-displaying a regular push banner on top of the expanded island).
    func isCoveringSessionOnIsland(
        deviceID: String,
        sessionID: String?,
        encrypted: Bool
    ) -> Bool {
        guard !isDemoActivity else { return false }
        pruneExpiredAlertSuppressions()
        let keys = alertSuppressionKeys(deviceID: deviceID, sessionID: sessionID, encrypted: encrypted)
        if keys.contains(where: { recentlyAlertedByKey[$0] != nil }) {
            return true
        }
        guard let state = activeState, let context = activeContext, activeActivityID != nil else {
            return false
        }
        let rows = state.resolvedSessions(fallback: context)
        return rows.contains { row in
            guard row.deviceID == deviceID else { return false }
            if encrypted || row.encrypted {
                return true
            }
            guard let sessionID, !sessionID.isEmpty else { return false }
            return row.sessionID == sessionID
        }
    }

    private func alertSuppressionKeys(deviceID: String, sessionID: String?, encrypted: Bool) -> [String] {
        var keys = ["\(deviceID):*"]
        if !encrypted, let sessionID, !sessionID.isEmpty {
            keys.insert("\(deviceID):\(sessionID)", at: 0)
        }
        return keys
    }

    private func recordIslandAlertSuppression(_ decision: LiveActivityAlertDecision) {
        guard decision.reason != .progress else { return }
        let record = AlertSuppressionRecord(reason: decision.reason, recordedAt: Date())
        let key: String
        if decision.targetEncrypted {
            key = "\(decision.targetDeviceID):*"
        } else if let sid = decision.targetSessionID, !sid.isEmpty {
            key = "\(decision.targetDeviceID):\(sid)"
        } else {
            key = "\(decision.targetDeviceID):*"
        }
        recentlyAlertedByKey[key] = record
        pruneExpiredAlertSuppressions()
    }

    private func pruneExpiredAlertSuppressions() {
        let now = Date()
        for (key, record) in recentlyAlertedByKey {
            if now.timeIntervalSince(record.recordedAt) > Self.alertSuppressionWindowSeconds {
                recentlyAlertedByKey.removeValue(forKey: key)
            }
        }
    }

    private func cancelDeferredEndIfMatches(_ activityID: String?) {
        guard let activityID, deferredEndActivityID == activityID else { return }
        deferredEndSlot.clear()
        deferredEndActivityID = nil
    }

    private func beginBackgroundFlushAssertionIfNeeded() {
        let needsRegistrationFlush = (activeActivityID != nil && registeredActivityID != activeActivityID)
            || transitionSlot.isActive
            || deferredEndSlot.isActive
            || pendingThrottledUpdateSlot.isActive
        guard needsRegistrationFlush, backgroundFlushTaskID == .invalid else { return }

        guard let coordinatorScope, !coordinatorScope.isDisposed else { return }
        backgroundFlushTaskID = UIApplication.shared.beginBackgroundTask(withName: "AgentsAnywhereLiveActivityFlush") { [weak self] in
            Task { @MainActor [weak self] in
                self?.endBackgroundFlushAssertion()
            }
        }
        backgroundFlushTimerSlot.replace(under: coordinatorScope, name: "bg-flush-timer") { @MainActor [weak self] slotScope in
            try? await Task.sleep(for: .seconds(10))
            guard !Task.isCancelled, !slotScope.isDisposed else { return }
            self?.endBackgroundFlushAssertion()
        }
    }

    private func endBackgroundFlushAssertion() {
        backgroundFlushTimerSlot.clear()
        if backgroundFlushTaskID != .invalid {
            let taskID = backgroundFlushTaskID
            backgroundFlushTaskID = .invalid
            UIApplication.shared.endBackgroundTask(taskID)
        }
    }

    private func releaseBackgroundFlushIfIdle() {
        guard backgroundFlushTaskID != .invalid else { return }
        let stillBusy = (activeActivityID != nil && registeredActivityID != activeActivityID)
            || transitionSlot.isActive
            || deferredEndSlot.isActive
            || pendingThrottledUpdateSlot.isActive
        if !stillBusy {
            endBackgroundFlushAssertion()
        }
    }

    func handleEnteredDestination(_ destination: MainDestination) {
        if case .conversation(let deviceID, let sessionID) = destination {
            recordOpened(deviceID: deviceID, sessionID: sessionID)
            dismissIfViewingCompleted(deviceID: deviceID, sessionID: sessionID)
        }
    }

    private func recordOpened(deviceID: String, sessionID: String, at epoch: Double = Date().timeIntervalSince1970) {
        guard !deviceID.isEmpty, !sessionID.isEmpty else { return }
        let key = "\(deviceID):\(sessionID)"
        lastOpenedEpochs[key] = epoch
        if lastOpenedEpochs.count > Self.maxTrackedOpenedSessions {
            let overflow = lastOpenedEpochs.count - Self.maxTrackedOpenedSessions
            let oldestKeys = lastOpenedEpochs
                .sorted { $0.value < $1.value }
                .prefix(overflow)
                .map(\.key)
            for oldKey in oldestKeys {
                lastOpenedEpochs.removeValue(forKey: oldKey)
            }
        }
    }

    private func dismissIfViewingCompleted(deviceID: String, sessionID: String) {
        let key = "\(deviceID):\(sessionID)"
        guard !isDemoActivity else { return }

        if retainedEndedSessionKey == key, let retainedID = retainedEndedActivityID {
            cancelDeferredEndIfMatches(retainedID)
            retainedEndedActivityID = nil
            retainedEndedSessionKey = nil
            enqueueImmediateDismissal(ids: [retainedID])
        }

        if activeSessionKey == key,
           let state = activeState,
           state.phase.isTerminal
        {
            endActiveActivity(immediate: true)
        }
    }

    func togglePin(
        deviceID: String,
        sessionID: String,
        device: ListDevicesResponseDeviceRecord?,
        conversation: ConversationModel?,
        summary: MergedSessionItem?,
        enabled: Bool,
        isLanDirect: Bool = false
    ) {
        let key = "\(deviceID):\(sessionID)"
        if pinnedSessionKey == key {
            pinnedSessionKey = nil
            // If only this single session is on the island (e.g., manually pinned while idle),
            // dismiss immediately; if other active sessions exist, caller's `syncLiveActivity()`
            // will seamlessly re-rank and update in-place without tearing down the island.
            if activeSessionKey == key, (activeState?.sessions.count ?? 0) <= 1 {
                endActiveActivity(immediate: true)
            }
            return
        }
        guard enabled, isSupportedBySystem else { return }
        pinnedSessionKey = key
        recordOpened(deviceID: deviceID, sessionID: sessionID)
        isDemoActivity = false

        let phase = resolvePhase(conversation: conversation, summary: summary) ?? .running
        let now = Date().timeIntervalSince1970
        let startedAt = turnStartEpochs[key] ?? now
        turnStartEpochs[key] = startedAt
        let (context, state) = buildPayload(
            deviceID: deviceID,
            sessionID: sessionID,
            device: device,
            conversation: conversation,
            summary: summary,
            phase: phase,
            startedAt: startedAt,
            updatedAt: now,
            isLanDirect: isLanDirect
        )
        startOrUpdate(key: key, context: context, state: state, immediate: true)
    }

    /// Synchronizes Live Activity state from the currently active `ConversationModel` (rich tool/todo/approval data)
    /// together with background running/waiting sessions from `WorkspaceStore.mergedSessions`.
    func sync(
        enabled: Bool,
        isSignedIn: Bool = true,
        devices: [ListDevicesResponseDeviceRecord],
        mergedSessions: [MergedSessionItem],
        currentDestination: MainDestination,
        observedConversation: ConversationModel?,
        notifySharedActivity: Bool = false,
        currentUserID: String? = nil,
        alertPreferences: LiveActivityAlertPreferences = LiveActivityAlertPreferences(),
        notifyOnlyWhenBackground: Bool = false,
        isLanDirectDevice: ((String) -> Bool)? = nil,
        isSessionManuallyInterrupted: ((String, String) -> Bool)? = nil,
        explicitInteractionAlerts: [LiveActivityExplicitInteractionAlert] = []
    ) {
        self.alertPreferences = alertPreferences
        self.notifyOnlyWhenBackground = notifyOnlyWhenBackground
        self.lastIsSignedIn = isSignedIn

        guard enabled else {
            pinnedSessionKey = nil
            previousTrackedByKey.removeAll()
            lastServerTrackedSessions.removeAll()
            lastServerTotalActiveCount = 0
            if activeActivityID != nil || retainedEndedActivityID != nil || pendingDesiredRequest != nil {
                endActiveActivity(immediate: true)
            }
            return
        }
        guard isSupportedBySystem else { return }
        if isDemoActivity { return }

        reconcileWithSystemActivities()

        let now = Date().timeIntervalSince1970
        let devicesByID = Dictionary(devices.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let summariesByKey = Dictionary(
            mergedSessions.map { ("\($0.deviceID):\($0.sessionID)", $0) },
            uniquingKeysWith: { first, _ in first }
        )
        let sharedDeviceIDs = Set(devices.filter(\.isShared).map(\.id))
        var candidates: [LiveActivityCandidate] = []
        var seenKeys = Set<String>()

        func localEncrypted(for deviceID: String) -> Bool {
            let dev = devicesByID[deviceID]
            let lanDirect = isLanDirectDevice?(deviceID) ?? false
            return DeviceNotificationPrivacy.shouldRedactForLocalDisplay(
                modeHint: dev?.modeHint,
                isLanDirect: lanDirect
            )
        }

        if let conv = observedConversation {
            let key = "\(conv.deviceID):\(conv.sessionID)"
            seenKeys.insert(key)
            if lastOpenedEpochs[key] == nil {
                recordOpened(deviceID: conv.deviceID, sessionID: conv.sessionID, at: now)
            }
            let encrypted = localEncrypted(for: conv.deviceID)
            let summary = summariesByKey[key]
            if let phase = resolvePhase(conversation: conv, summary: summary) {
                if turnStartEpochs[key] == nil && !phase.isTerminal {
                    turnStartEpochs[key] = now
                }
                cacheObservedProgress(key: key, conversation: conv, phase: phase, encrypted: encrypted, now: now)
                candidates.append(LiveActivityCandidate(
                    deviceID: conv.deviceID,
                    sessionID: conv.sessionID,
                    phase: phase,
                    updatedAtEpoch: now,
                    isForegroundObserved: true,
                    lastOpenedAtEpoch: lastOpenedEpochs[key],
                    encrypted: encrypted
                ))
            } else {
                cachedProgressByKey.removeValue(forKey: key)
            }
        }

        for item in mergedSessions {
            let key = "\(item.deviceID):\(item.sessionID)"
            if seenKeys.contains(key) { continue }
            if !notifySharedActivity && pinnedSessionKey != key {
                let isShared = SessionNotificationPolicy.isSharedActivitySession(
                    isSharedDevice: sharedDeviceIDs.contains(item.deviceID),
                    lastActorRole: item.lastActorRole,
                    lastActorUserID: item.lastActorUserID,
                    currentUserID: currentUserID
                )
                if isShared { continue }
            }
            guard let phase = phaseFromSummary(item) else { continue }
            seenKeys.insert(key)
            let updatedAt = parseISOEpoch(item.updatedAt) ?? now
            let encrypted = localEncrypted(for: item.deviceID)
            if turnStartEpochs[key] == nil && !phase.isTerminal {
                turnStartEpochs[key] = updatedAt
            }
            candidates.append(LiveActivityCandidate(
                deviceID: item.deviceID,
                sessionID: item.sessionID,
                phase: phase,
                updatedAtEpoch: updatedAt,
                isForegroundObserved: false,
                lastOpenedAtEpoch: lastOpenedEpochs[key],
                encrypted: encrypted
            ))
        }

        let activeCandidateKeys = Set(candidates.map(\.key))
        // Prune stale per-turn caches for conversations that are no longer active.
        for key in Array(cachedProgressByKey.keys) where !activeCandidateKeys.contains(key) {
            cachedProgressByKey.removeValue(forKey: key)
        }
        if let pinnedKey = pinnedSessionKey, !activeCandidateKeys.contains(pinnedKey) {
            if let summary = summariesByKey[pinnedKey], phaseFromSummary(summary) == nil {
                pinnedSessionKey = nil
            }
        }

        // Detect sessions that just exited a multi-session island while other sessions remain active,
        // so secondary/exited session completions/errors still trigger alerts without ending the island.
        var exitedSessions: [LiveActivityExitedSession] = []
        if !candidates.isEmpty {
            for (prevKey, prevMeta) in previousTrackedByKey where !activeCandidateKeys.contains(prevKey) {
                let summary = summariesByKey[prevKey]
                let observedStatus: String? = (observedConversation?.deviceID == prevMeta.deviceID && observedConversation?.sessionID == prevMeta.sessionID)
                    ? observedConversation?.session?.status
                    : summary?.state
                let exitPhase: LiveActivityPhase = (observedStatus == "error") ? .error : .completed
                let locallyInterrupted = isSessionManuallyInterrupted?(prevMeta.deviceID, prevMeta.sessionID) ?? false
                let remoteInterrupted = !(summary?.lastInterruptedAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                turnStartEpochs.removeValue(forKey: prevKey)
                exitedSessions.append(LiveActivityExitedSession(
                    deviceID: prevMeta.deviceID,
                    sessionID: prevMeta.sessionID,
                    deviceName: prevMeta.deviceName,
                    title: prevMeta.title,
                    phase: exitPhase,
                    encrypted: prevMeta.encrypted,
                    manuallyInterrupted: locallyInterrupted || remoteInterrupted
                ))
            }
        }

        let selection = LiveActivityArbitrator.selectOrdered(
            from: candidates,
            pinnedKey: pinnedSessionKey,
            maxCount: LiveActivityArbitrator.maxVisibleSessions
        )

        if let primary = selection.primary {
            let items: [LiveActivitySessionItem] = selection.ordered.enumerated().map { idx, candidate in
                let dev = devicesByID[candidate.deviceID]
                let lanDirect = isLanDirectDevice?(candidate.deviceID) ?? false
                let conv: ConversationModel? = (
                    observedConversation?.deviceID == candidate.deviceID
                        && observedConversation?.sessionID == candidate.sessionID
                ) ? observedConversation : nil
                let summary = summariesByKey[candidate.key]
                let startedAt = turnStartEpochs[candidate.key] ?? now
                turnStartEpochs[candidate.key] = startedAt
                return buildSessionItem(
                    deviceID: candidate.deviceID,
                    sessionID: candidate.sessionID,
                    device: dev,
                    conversation: conv,
                    summary: summary,
                    phase: candidate.phase,
                    startedAt: startedAt,
                    includeDetail: idx == 0,
                    isLanDirect: lanDirect
                )
            }

            // Build optional `alertFocus` when slot 0 is pinned and another session awaits approval/question.
            let alertFocus: LiveActivityAlertFocus? = selection.alertFocusCandidate.map { focusCand in
                let dev = devicesByID[focusCand.deviceID]
                let lanDirect = isLanDirectDevice?(focusCand.deviceID) ?? false
                let conv: ConversationModel? = (
                    observedConversation?.deviceID == focusCand.deviceID
                        && observedConversation?.sessionID == focusCand.sessionID
                ) ? observedConversation : nil
                let summary = summariesByKey[focusCand.key]
                let startedAt = turnStartEpochs[focusCand.key] ?? now
                let focusItem = buildSessionItem(
                    deviceID: focusCand.deviceID,
                    sessionID: focusCand.sessionID,
                    device: dev,
                    conversation: conv,
                    summary: summary,
                    phase: focusCand.phase,
                    startedAt: startedAt,
                    includeDetail: true,
                    isLanDirect: lanDirect
                )
                let matchingExplicit = explicitInteractionAlerts.first(where: {
                    $0.deviceID == focusCand.deviceID && $0.sessionID == focusCand.sessionID
                })
                let evType = focusCand.phase == .waitingQuestion ? "question" : "approval"
                return LiveActivityAlertFocus(
                    deviceID: focusItem.deviceID,
                    sessionID: focusItem.sessionID,
                    eventType: evType,
                    title: focusItem.title,
                    detail: matchingExplicit?.detail ?? focusItem.detail,
                    eventID: matchingExplicit?.eventID,
                    encrypted: focusItem.encrypted
                )
            }

            // Update tracked active sessions map for next sync's exited-session detection AND server multi-session sync.
            var nextTrackedMap: [String: TrackedActiveSessionMeta] = [:]
            var serverPayloads: [LiveActivityTrackedSessionPayload] = []
            for cand in selection.trackedOrdered {
                let dev = devicesByID[cand.deviceID]
                let lanDirect = isLanDirectDevice?(cand.deviceID) ?? false
                let conv: ConversationModel? = (
                    observedConversation?.deviceID == cand.deviceID
                        && observedConversation?.sessionID == cand.sessionID
                ) ? observedConversation : nil
                let summary = summariesByKey[cand.key]
                let startedAt = turnStartEpochs[cand.key] ?? now
                turnStartEpochs[cand.key] = startedAt
                let built = buildSessionItem(
                    deviceID: cand.deviceID,
                    sessionID: cand.sessionID,
                    device: dev,
                    conversation: conv,
                    summary: summary,
                    phase: cand.phase,
                    startedAt: startedAt,
                    includeDetail: true,
                    isLanDirect: lanDirect
                )
                nextTrackedMap[cand.key] = TrackedActiveSessionMeta(
                    deviceID: built.deviceID,
                    sessionID: cand.sessionID,
                    deviceName: built.deviceName,
                    title: built.title,
                    phase: built.phase,
                    encrypted: built.encrypted
                )

                // Server registration ONLY includes cloud devices (never LAN-only direct devices)
                // and ALWAYS scrubs Cloud E2EE devices strictly.
                if isSignedIn && !lanDirect {
                    let serverEncrypted = DeviceNotificationPrivacy.shouldRedactForServer(
                        modeHint: dev?.modeHint,
                        isLanDirect: false
                    )
                    serverPayloads.append(LiveActivityTrackedSessionPayload(
                        deviceID: built.deviceID,
                        sessionID: serverEncrypted ? nil : cand.sessionID,
                        deviceName: built.deviceName,
                        deviceColor: built.deviceColor,
                        title: serverEncrypted ? nil : built.title,
                        detail: serverEncrypted ? nil : built.detail,
                        agentID: serverEncrypted ? nil : built.agentID,
                        agentName: serverEncrypted ? nil : built.agentName,
                        phase: built.phase,
                        todoDone: serverEncrypted ? 0 : built.todoDone,
                        todoTotal: serverEncrypted ? 0 : built.todoTotal,
                        startedAtEpoch: built.startedAtEpoch,
                        updatedAtEpoch: cand.updatedAtEpoch,
                        encrypted: serverEncrypted,
                        lastOpenedAtEpoch: cand.lastOpenedAtEpoch
                    ))
                }
            }
            previousTrackedByKey = nextTrackedMap
            lastServerTrackedSessions = serverPayloads
            lastServerTotalActiveCount = max(serverPayloads.count, isSignedIn ? selection.totalActiveCount : 0)
            lastServerPrimaryIsLanOnly = (isLanDirectDevice?(primary.deviceID) ?? false)
            if let pinnedKey = pinnedSessionKey,
               let pinnedDevID = pinnedKey.split(separator: ":", maxSplits: 1).first.map(String.init)
            {
                let pinnedLanDirect = isLanDirectDevice?(pinnedDevID) ?? false
                lastPinnedDeviceEncrypted = DeviceNotificationPrivacy.shouldRedactForServer(
                    modeHint: devicesByID[pinnedDevID]?.modeHint,
                    isLanDirect: pinnedLanDirect
                )
            } else {
                lastPinnedDeviceEncrypted = false
            }

            if let (context, state) = LiveActivityPrivacy.buildMultiSession(
                items: items,
                totalActiveCount: selection.totalActiveCount,
                updatedAtEpoch: now,
                alertFocus: alertFocus
            ) {
                let rowSetChanged = activeState?.sessions.map(\.id) != state.sessions.map(\.id)
                let rowPhasesChanged = activeState?.sessions.map(\.phase) != state.sessions.map(\.phase)
                let todoCountersChanged = activeState?.sessions.map { "\($0.todoDone)/\($0.todoTotal)" }
                    != state.sessions.map { "\($0.todoDone)/\($0.todoTotal)" }
                let overflowChanged = activeState?.totalActiveCount != state.totalActiveCount
                let focusChanged = activeState?.alertFocus != state.alertFocus

                let plannedAlert = LiveActivityAlertPlanner.evaluate(
                    previousState: activeState,
                    nextState: state,
                    fallbackContext: context,
                    preferences: alertPreferences,
                    nowEpoch: now,
                    lastProgressAlertEpoch: lastProgressAlertEpoch,
                    exitedSessions: exitedSessions,
                    explicitInteractionAlerts: explicitInteractionAlerts
                )
                let visibleAlert = filterAlertForCurrentVisibility(
                    plannedAlert,
                    currentDestination: currentDestination
                )
                let effectiveAlert = claimAlertWithDedup(visibleAlert)
                if let effectiveAlert {
                    if effectiveAlert.reason == .progress {
                        lastProgressAlertEpoch = now
                    } else {
                        recordIslandAlertSuppression(effectiveAlert)
                    }
                }

                let immediate = activeState?.phase != state.phase
                    || activeSessionKey != primary.key
                    || rowSetChanged
                    || rowPhasesChanged
                    || todoCountersChanged
                    || overflowChanged
                    || focusChanged
                    || effectiveAlert != nil
                startOrUpdate(
                    key: primary.key,
                    context: context,
                    state: state,
                    immediate: immediate,
                    alert: effectiveAlert
                )
            }
            return
        }

        // No active/waiting candidate remains. Cancel any queued start request that is now stale.
        pendingDesiredRequest = nil
        cachedProgressByKey.removeAll()
        previousTrackedByKey.removeAll()
        lastServerTrackedSessions.removeAll()
        lastServerTotalActiveCount = 0

        if case .conversation(let curDev, let curSess) = currentDestination, isAppForeground {
            dismissIfViewingCompleted(deviceID: curDev, sessionID: curSess)
        }

        // If we were tracking a running/waiting session, transition cleanly to completed/error
        // with 5-minute retention (or dismiss immediately if viewing it or manually interrupted).
        guard let trackedKey = activeSessionKey,
              let trackedContext = activeContext,
              let prevState = activeState
        else { return }

        if prevState.phase.isTerminal {
            if case .conversation(let devID, let sessID) = currentDestination,
               isAppForeground,
               "\(devID):\(sessID)" == trackedKey {
                endActiveActivity(immediate: true)
            }
            return
        }

        let parts = trackedKey.split(separator: ":", maxSplits: 1).map(String.init)
        guard parts.count == 2 else {
            endActiveActivity(immediate: true)
            return
        }
        let devID = parts[0]
        let sessID = parts[1]
        let isViewingNow: Bool = {
            if case .conversation(let curDev, let curSess) = currentDestination {
                return isAppForeground && curDev == devID && curSess == sessID
            }
            return false
        }()

        let summary = mergedSessions.first(where: { $0.deviceID == devID && $0.sessionID == sessID })
        let observedStatus: String? = (observedConversation?.deviceID == devID && observedConversation?.sessionID == sessID)
            ? observedConversation?.session?.status
            : summary?.state
        let terminalPhase: LiveActivityPhase = (observedStatus == "error") ? .error : .completed
        let locallyInterrupted = isSessionManuallyInterrupted?(devID, sessID) ?? false
        let lastInterruptedEpoch = summary?.lastInterruptedAt.flatMap(parseISOEpoch)

        turnStartEpochs.removeValue(forKey: trackedKey)
        if pinnedSessionKey == trackedKey {
            pinnedSessionKey = nil
        }

        let dismissImmediately = LiveActivityLifecyclePlanner.shouldDismissImmediatelyOnTurnEnd(
            isViewingNow: isViewingNow,
            isLocallyInterrupted: locallyInterrupted,
            lastInterruptedAtEpoch: lastInterruptedEpoch,
            turnStartedAtEpoch: trackedContext.startedAtEpoch
        )
        if dismissImmediately {
            endActiveActivity(immediate: true)
        } else {
            let dev = devices.first(where: { $0.id == devID })
            let lanDirect = isLanDirectDevice?(devID) ?? false
            let conv: ConversationModel? = (observedConversation?.deviceID == devID && observedConversation?.sessionID == sessID)
                ? observedConversation
                : nil
            let (terminalContext, terminalState) = buildPayload(
                deviceID: devID,
                sessionID: sessID,
                device: dev,
                conversation: conv,
                summary: summary,
                phase: terminalPhase,
                startedAt: trackedContext.startedAtEpoch,
                updatedAt: now,
                isLanDirect: lanDirect
            )
            let plannedTerminalAlert = LiveActivityAlertPlanner.evaluate(
                previousState: prevState,
                nextState: terminalState,
                fallbackContext: terminalContext,
                preferences: alertPreferences,
                nowEpoch: now,
                lastProgressAlertEpoch: lastProgressAlertEpoch
            )
            let visibleTerminalAlert = filterAlertForCurrentVisibility(
                plannedTerminalAlert,
                currentDestination: currentDestination
            )
            let effectiveTerminalAlert = claimAlertWithDedup(visibleTerminalAlert)
            if let effectiveTerminalAlert {
                recordIslandAlertSuppression(effectiveTerminalAlert)
            }
            finishActivityWithRetention(
                trackedKey: trackedKey,
                finalState: terminalState,
                alert: effectiveTerminalAlert
            )
        }
    }

    private func claimAlertWithDedup(_ decision: LiveActivityAlertDecision?) -> LiveActivityAlertDecision? {
        guard let decision else { return nil }
        if decision.reason == .progress {
            return decision
        }
        let eventType: String = {
            switch decision.reason {
            case .waitingApproval: return "approval"
            case .waitingQuestion: return "question"
            case .completed: return "activity"
            case .error: return "error"
            case .progress: return "progress"
            }
        }()
        let legacyKey = NotificationEventDedup.makeLegacyKey(
            deviceID: decision.targetDeviceID,
            sessionID: decision.targetSessionID,
            eventType: eventType,
            title: decision.title,
            body: decision.body
        )
        if !eventDedup.claim(eventID: decision.eventID, legacyKey: legacyKey) {
            return nil
        }
        if eventType == "activity" || eventType == "error" {
            _ = eventDedup.claimTurnCompletionBridge(
                deviceID: decision.targetDeviceID,
                sessionID: decision.targetSessionID,
                eventType: eventType
            )
        }
        return decision
    }

    private func filterAlertForCurrentVisibility(
        _ decision: LiveActivityAlertDecision?,
        currentDestination: MainDestination
    ) -> LiveActivityAlertDecision? {
        guard let decision else { return nil }
        if !isAppForeground {
            return decision
        }
        if notifyOnlyWhenBackground {
            return nil
        }
        if case .conversation(let curDev, let curSess) = currentDestination {
            if decision.targetEncrypted {
                if curDev == decision.targetDeviceID { return nil }
            } else if curDev == decision.targetDeviceID && curSess == decision.targetSessionID {
                return nil
            }
        }
        return decision
    }

    func endAll() {
        pinnedSessionKey = nil
        isDemoActivity = false
        pendingDesiredRequest = nil
        deferredEndSlot.clear()
        deferredEndActivityID = nil
        clearActiveTracking()
        retainedEndedActivityID = nil
        retainedEndedSessionKey = nil
        let ids = Activity<SessionActivityAttributes>.activities.map(\.id)
        if !ids.isEmpty {
            enqueueImmediateDismissal(ids: ids)
        }
    }

    /// Launches a local preview Live Activity (used by Settings → 通知 → 预览灵动岛 and DEBUG simulator checks).
    @discardableResult
    func startDemoPreview(mode: String = "running") -> Bool {
        guard isSupportedBySystem else { return false }
        let existingIDs = Activity<SessionActivityAttributes>.activities.map(\.id)
        clearActiveTracking()
        retainedEndedActivityID = nil
        retainedEndedSessionKey = nil
        pendingDesiredRequest = nil
        isDemoActivity = true

        let now = Date().timeIntervalSince1970
        let context: SessionActivityStaticContext
        let state: SessionActivityState

        switch mode {
        case "multi":
            let items: [LiveActivitySessionItem] = [
                LiveActivityPrivacy.buildSessionItem(
                    deviceID: "demo-mac-studio",
                    deviceName: "Mac Studio",
                    deviceColor: "crimson",
                    sessionID: "demo-session-1",
                    agentID: "antigravity",
                    agentName: "Antigravity",
                    encrypted: false,
                    phase: .running,
                    rawTitle: "重构 iOS 桥接性能优化",
                    rawDetail: nil,
                    todoDone: 3,
                    todoTotal: 5,
                    startedAtEpoch: now - 134,
                    includeDetail: false
                ),
                LiveActivityPrivacy.buildSessionItem(
                    deviceID: "demo-dev-server",
                    deviceName: "Dev Server",
                    deviceColor: "emerald",
                    sessionID: "demo-session-2",
                    agentID: "claude",
                    agentName: "Claude Code",
                    encrypted: false,
                    phase: .waitingApproval,
                    rawTitle: "修复生产数据库连接池泄漏",
                    rawDetail: nil,
                    todoDone: 0,
                    todoTotal: 0,
                    startedAtEpoch: now - 82,
                    includeDetail: false
                ),
                LiveActivityPrivacy.buildSessionItem(
                    deviceID: "demo-mbp",
                    deviceName: "MacBook Pro",
                    deviceColor: "blue",
                    sessionID: "demo-session-3",
                    agentID: "codex",
                    agentName: "Codex",
                    encrypted: false,
                    phase: .running,
                    rawTitle: "补齐协议测试并更新脚本",
                    rawDetail: nil,
                    todoDone: 1,
                    todoTotal: 4,
                    startedAtEpoch: now - 45,
                    includeDetail: false
                ),
            ]
            let built = LiveActivityPrivacy.buildMultiSession(items: items, totalActiveCount: 5, updatedAtEpoch: now)!
            context = built.context
            state = built.state

        case "multi_mixed":
            let items: [LiveActivitySessionItem] = [
                LiveActivityPrivacy.buildSessionItem(
                    deviceID: "demo-mac-studio",
                    deviceName: "Mac Studio",
                    deviceColor: "crimson",
                    sessionID: "demo-session-1",
                    agentID: "antigravity",
                    agentName: "Antigravity",
                    encrypted: false,
                    phase: .running,
                    rawTitle: "排查远程桌面编码延迟",
                    rawDetail: nil,
                    todoDone: 4,
                    todoTotal: 5,
                    startedAtEpoch: now - 150,
                    includeDetail: false
                ),
                LiveActivityPrivacy.buildSessionItem(
                    deviceID: "demo-dev-server",
                    deviceName: "Dev Server",
                    deviceColor: "emerald",
                    sessionID: "demo-session-2",
                    agentID: "claude",
                    agentName: "Claude Code",
                    encrypted: false,
                    phase: .running,
                    rawTitle: "分析服务端日志并定位超时",
                    rawDetail: nil,
                    todoDone: 0,
                    todoTotal: 0,
                    startedAtEpoch: now - 60,
                    includeDetail: false
                ),
                LiveActivityPrivacy.buildSessionItem(
                    deviceID: "demo-encrypted-mac",
                    deviceName: "Mac Studio",
                    deviceColor: "violet",
                    sessionID: "demo-session-3",
                    agentID: nil,
                    agentName: nil,
                    encrypted: true,
                    phase: .running,
                    rawTitle: nil,
                    rawDetail: nil,
                    todoDone: 0,
                    todoTotal: 0,
                    startedAtEpoch: now - 25,
                    includeDetail: false
                ),
            ]
            let built = LiveActivityPrivacy.buildMultiSession(items: items, totalActiveCount: 3, updatedAtEpoch: now)!
            context = built.context
            state = built.state

        default:
            let encrypted = (mode == "encrypted")
            let phase: LiveActivityPhase
            let title: String
            let detail: String?
            let done: Int
            let total: Int
            let agentID: String?
            let agentName: String?
            let deviceName: String
            let deviceColor: String

            switch mode {
            case "waiting":
                phase = .waitingApproval
                title = "修复生产数据库连接池泄漏"
                detail = "请求执行终端命令 · 轻点前往审批"
                done = 0
                total = 0
                agentID = "claude"
                agentName = "Claude Code"
                deviceName = "Dev Server"
                deviceColor = "emerald"
            case "completed":
                phase = .completed
                title = "重构 iOS 桥接性能优化与待办清单"
                detail = "全部 5 项步骤已完成 · 轻点查看回复"
                done = 5
                total = 5
                agentID = "antigravity"
                agentName = "Antigravity"
                deviceName = "Mac Studio"
                deviceColor = "blue"
            case "encrypted":
                phase = .running
                title = "已加密"
                detail = nil
                done = 0
                total = 0
                agentID = nil
                agentName = nil
                deviceName = "Mac Studio"
                deviceColor = "violet"
            case "timer":
                phase = .running
                title = "我们得做 ios app 了，现在应该是一些很简单的壳子"
                detail = nil
                done = 0
                total = 0
                agentID = "antigravity"
                agentName = "Antigravity"
                deviceName = "mac"
                deviceColor = "crimson"
            default:
                phase = .running
                title = "重构 iOS 桥接性能优化与待办清单"
                detail = "正在执行：联调灵动岛与服务端推送"
                done = 3
                total = 5
                agentID = "antigravity"
                agentName = "Antigravity"
                deviceName = "Mac Studio"
                deviceColor = "crimson"
            }

            let built = LiveActivityPrivacy.buildSanitized(
                deviceID: "demo-device",
                deviceName: deviceName,
                deviceColor: deviceColor,
                sessionID: "demo-session",
                agentID: agentID,
                agentName: agentName,
                encrypted: encrypted,
                phase: phase,
                rawTitle: title,
                rawDetail: detail,
                todoDone: done,
                todoTotal: total,
                startedAtEpoch: now - 134,
                updatedAtEpoch: now
            )
            context = built.context
            state = built.state
        }
        let attributes = SessionActivityAttributes(context: context)
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(600))

        Task { @MainActor [weak self] in
            for id in existingIDs {
                await self?.unregisterServerToken(activityID: id)
                await Self.endActivity(id: id, finalState: nil, dismissalPolicy: .immediate)
            }
            guard let self, self.isDemoActivity else { return }
            do {
                let activity = try Activity<SessionActivityAttributes>.request(
                    attributes: attributes,
                    content: content,
                    pushType: nil
                )
                self.activeActivityID = activity.id
                self.activeSessionKey = "demo:\(mode)"
                self.activeContext = context
                self.activeState = state
                self.observeActivityState(activityID: activity.id)
            } catch {
                self.isDemoActivity = false
            }
        }
        return true
    }

    // MARK: - ActivityKit Lifecycle, State Observation & Serialized Transitions

    private func adoptExistingActivitiesIfNeeded() {
        let existing = Activity<SessionActivityAttributes>.activities
        guard !existing.isEmpty else { return }
        // Adopt at most one genuinely `.active` non-terminal activity; clean up any ended/terminal orphans.
        var keptID: String?
        var keptState: SessionActivityState?
        var keptAttrs: SessionActivityAttributes?
        var staleIDs: [String] = []
        for act in existing {
            if keptID == nil && act.activityState == .active && !act.content.state.phase.isTerminal {
                keptID = act.id
                keptState = act.content.state
                keptAttrs = act.attributes
            } else {
                staleIDs.append(act.id)
            }
        }
        if !staleIDs.isEmpty {
            enqueueImmediateDismissal(ids: staleIDs)
        }
        if let keptID, let attrs = keptAttrs {
            activeActivityID = keptID
            activeState = keptState
            if let primary = keptState?.sessions.first {
                activeContext = SessionActivityStaticContext(
                    deviceID: primary.deviceID,
                    deviceName: primary.deviceName,
                    deviceColor: primary.deviceColor,
                    sessionID: primary.sessionID,
                    agentID: primary.agentID,
                    agentName: primary.agentName,
                    encrypted: primary.encrypted,
                    startedAtEpoch: primary.startedAtEpoch
                )
                activeSessionKey = primary.sessionID.map { "\(primary.deviceID):\($0)" } ?? "\(primary.deviceID):*"
            } else {
                activeContext = attrs.staticContext
                if let sid = attrs.sessionID {
                    activeSessionKey = "\(attrs.deviceID):\(sid)"
                } else {
                    activeSessionKey = "\(attrs.deviceID):*"
                }
            }
            observePushTokens(activityID: keptID)
            observeActivityState(activityID: keptID)
        }
    }

    /// Observes Activities spawned externally (e.g., iOS 17.2+ `server-v3` APNs Push-to-Start `event: "start"`)
    /// so we automatically adopt them, attach `pushTokenUpdates` / `activityStateUpdates`, prevent duplicate
    /// local `Activity.request` starts, and enforce single-Activity invariants.
    private func observeSystemActivityUpdates() {
        guard let coordinatorScope, !coordinatorScope.isDisposed else { return }
        activityUpdatesSlot.replace(under: coordinatorScope, name: "activity-updates") { @MainActor [weak self] slotScope in
            for await activity in Activity<SessionActivityAttributes>.activityUpdates {
                if Task.isCancelled || slotScope.isDisposed { break }
                let id = activity.id
                let attrs = activity.attributes
                let state = activity.content.state
                let activityState = activity.activityState
                let initialTokenHex = activity.pushToken.map { PushCoordinator.hexToken(from: $0) }
                self?.handleExternalActivityAppeared(
                    id: id,
                    attributes: attrs,
                    state: state,
                    activityState: activityState,
                    initialPushTokenHex: initialTokenHex
                )
            }
        }
    }

    /// Observes iOS 17.2+ ActivityKit `pushToStartTokenUpdates` so `server-v3` can remotely launch
    /// Dynamic Island Live Activities when a task starts on another device.
    private func observePushToStartTokens() {
        guard let coordinatorScope, !coordinatorScope.isDisposed else { return }
        pushToStartTokenSlot.replace(under: coordinatorScope, name: "push-to-start-tokens") { @MainActor [weak self] slotScope in
            for await tokenData in Activity<SessionActivityAttributes>.pushToStartTokenUpdates {
                if Task.isCancelled || slotScope.isDisposed { break }
                let hex = PushCoordinator.hexToken(from: tokenData)
                guard !hex.isEmpty else { continue }
                await self?.pushToStart.updateToken(hex)
            }
            if !Task.isCancelled && !slotScope.isDisposed {
                await self?.pushToStart.updateToken(nil)
            }
        }
    }

    private func handleExternalActivityAppeared(
        id: String,
        attributes: SessionActivityAttributes,
        state: SessionActivityState,
        activityState: ActivityState,
        initialPushTokenHex: String? = nil
    ) {
        guard !isDemoActivity,
              activityState == .active,
              !state.phase.isTerminal,
              activeActivityID != id,
              !pendingEndingIDs.contains(id)
        else { return }

        // Prevent duplicate local `Activity.request` once a Push-to-Start activity has arrived.
        pendingDesiredRequest = nil

        if let previousID = activeActivityID {
            clearActiveTracking()
            enqueueImmediateDismissal(ids: [previousID])
        }
        activeActivityID = id
        activeState = state
        if let primary = state.sessions.first {
            activeContext = SessionActivityStaticContext(
                deviceID: primary.deviceID,
                deviceName: primary.deviceName,
                deviceColor: primary.deviceColor,
                sessionID: primary.sessionID,
                agentID: primary.agentID,
                agentName: primary.agentName,
                encrypted: primary.encrypted,
                startedAtEpoch: primary.startedAtEpoch
            )
            activeSessionKey = primary.sessionID.map { "\(primary.deviceID):\($0)" } ?? "\(primary.deviceID):*"
        } else {
            activeContext = attributes.staticContext
            activeSessionKey = attributes.sessionID.map { "\(attributes.deviceID):\($0)" } ?? "\(attributes.deviceID):*"
        }
        if let initialPushTokenHex, !initialPushTokenHex.isEmpty {
            Task { [weak self] in
                await self?.registerServerToken(activityID: id, pushToken: initialPushTokenHex)
            }
        }
        observePushTokens(activityID: id)
        observeActivityState(activityID: id)
    }

    /// Reconciles local tracked IDs against ActivityKit's live list so activities ended while suspended
    /// (e.g. via APNs `event: "end"` after a cross-device interrupt or user swipe-dismiss) never linger as zombies,
    /// AND merges fresher APNs-pushed Todo progress back into local cache so foreground `sync()` never overwrites it.
    func reconcileWithSystemActivities() {
        let liveActivities = Activity<SessionActivityAttributes>.activities
        if let activeID = activeActivityID {
            let liveAct = liveActivities.first(where: { $0.id == activeID })
            if liveAct == nil || liveAct?.activityState != .active {
                let wasTerminal = activeState?.phase.isTerminal == true
                let wasDismissed = (liveAct?.activityState == .dismissed) || (liveAct == nil && !wasTerminal)
                handleActivityTerminatedExternally(activityID: activeID, dismissed: wasDismissed)
            } else if let liveAct {
                let sysState = liveAct.content.state
                if sysState.updatedAtEpoch > (activeState?.updatedAtEpoch ?? 0) {
                    activeState = sysState
                    let rows = sysState.resolvedSessions(fallback: liveAct.attributes.staticContext)
                    for row in rows where !row.encrypted && row.phase == .running && row.todoTotal > 0 {
                        guard let sid = row.sessionID, !sid.isEmpty else { continue }
                        let key = "\(row.deviceID):\(sid)"
                        if let existing = cachedProgressByKey[key], existing.updatedAtEpoch >= sysState.updatedAtEpoch {
                            continue
                        }
                        cachedProgressByKey[key] = CachedSessionProgress(
                            todoDone: row.todoDone,
                            todoTotal: row.todoTotal,
                            activeDetail: row.detail,
                            waitingDetail: nil,
                            updatedAtEpoch: sysState.updatedAtEpoch
                        )
                    }
                }
            }
        }
        if let retainedID = retainedEndedActivityID {
            let retainedAct = liveActivities.first(where: { $0.id == retainedID })
            if retainedAct == nil || retainedAct?.activityState == .dismissed {
                cancelDeferredEndIfMatches(retainedID)
                retainedEndedActivityID = nil
                retainedEndedSessionKey = nil
            }
        }
    }

    private func isSystemActivityActive(id: String) -> Bool {
        guard let act = Activity<SessionActivityAttributes>.activities.first(where: { $0.id == id }) else {
            return false
        }
        return act.activityState == .active
    }

    private func clearActiveTracking() {
        pendingThrottledUpdateSlot.clear()
        activeTokenSlot.clear()
        activeStateSlot.clear()
        activeActivityID = nil
        activeSessionKey = nil
        activeContext = nil
        activeState = nil
        registeredActivityID = nil
        registeredPushToken = nil
        lastServerPayloadSignature = nil
    }

    private func handleActivityTerminatedExternally(activityID: String, dismissed: Bool) {
        if activeActivityID == activityID {
            let endedDeviceID = activeContext?.deviceID
            let endedSessionID = activeContext?.sessionID
            let endedEncrypted = (activeContext?.encrypted == true) || (activeState?.encrypted == true)
            if let key = activeSessionKey {
                turnStartEpochs.removeValue(forKey: key)
                if pinnedSessionKey == key {
                    pinnedSessionKey = nil
                }
            }
            clearActiveTracking()
            Task { [weak self] in
                await self?.unregisterServerToken(
                    activityID: activityID,
                    dismissed: dismissed,
                    deviceID: endedDeviceID,
                    sessionID: endedSessionID,
                    encrypted: endedEncrypted
                )
            }
        }
        if retainedEndedActivityID == activityID && dismissed {
            retainedEndedActivityID = nil
            retainedEndedSessionKey = nil
        }
    }

    private func startOrUpdate(
        key: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState,
        immediate: Bool,
        alert: LiveActivityAlertDecision? = nil
    ) {
        reconcileWithSystemActivities()

        let tracked = LiveActivityTrackedSnapshot(
            activeActivityID: activeActivityID,
            activeSessionKey: activeSessionKey,
            activeContext: activeContext,
            activeState: activeState,
            retainedEndedActivityID: retainedEndedActivityID
        )
        let systemActive = activeActivityID.map { isSystemActivityActive(id: $0) } ?? false
        let plan = LiveActivityLifecyclePlanner.planStartOrUpdate(
            tracked: tracked,
            targetKey: key,
            targetContext: context,
            isSystemActivityActive: systemActive,
            isAppForeground: isAppForeground
        )

        switch plan {
        case .updateInPlace(let activityID):
            pendingDesiredRequest = nil
            scheduleStateUpdate(
                activityID: activityID,
                key: key,
                context: context,
                state: state,
                immediate: immediate,
                alert: alert
            )

        case .replaceAndRequest(let idsToEnd):
            if activeActivityID != nil {
                clearActiveTracking()
            }
            if let retID = retainedEndedActivityID, idsToEnd.contains(retID) {
                cancelDeferredEndIfMatches(retID)
                retainedEndedActivityID = nil
                retainedEndedSessionKey = nil
            }
            pendingDesiredRequest = PendingActivityRequest(key: key, context: context, state: state)
            appendPendingEndingIDs(idsToEnd)
            drainLifecycleTransitions()

        case .deferUntilForeground(let idsToEnd):
            if activeActivityID != nil {
                clearActiveTracking()
            }
            if let retID = retainedEndedActivityID, idsToEnd.contains(retID) {
                cancelDeferredEndIfMatches(retID)
                retainedEndedActivityID = nil
                retainedEndedSessionKey = nil
            }
            pendingDesiredRequest = PendingActivityRequest(key: key, context: context, state: state)
            if !idsToEnd.isEmpty {
                appendPendingEndingIDs(idsToEnd)
                drainLifecycleTransitions()
            }
        }
    }

    private func appendPendingEndingIDs(_ ids: [String]) {
        for id in ids where !pendingEndingIDs.contains(id) {
            pendingEndingIDs.append(id)
        }
    }

    private func enqueueImmediateDismissal(ids: [String]) {
        appendPendingEndingIDs(ids)
        drainLifecycleTransitions()
    }

    private func drainLifecycleTransitions() {
        guard !transitionSlot.isActive, let coordinatorScope, !coordinatorScope.isDisposed else { return }
        transitionSlot.replace(under: coordinatorScope, name: "lifecycle-transitions") { @MainActor [weak self] slotScope in
            defer {
                self?.transitionSlot.finish(slotScope)
                self?.releaseBackgroundFlushIfIdle()
            }
            while let self, !Task.isCancelled, !slotScope.isDisposed {
                if !self.pendingEndingIDs.isEmpty {
                    let batch = self.pendingEndingIDs
                    self.pendingEndingIDs.removeAll()
                    for id in batch {
                        self.cancelDeferredEndIfMatches(id)
                        await self.unregisterServerToken(activityID: id)
                        await Self.endActivity(id: id, finalState: nil, dismissalPolicy: .immediate)
                    }
                    continue
                }

                guard let desired = self.pendingDesiredRequest else { break }
                guard self.isAppForeground else { break }
                self.pendingDesiredRequest = nil

                // Dismiss any lingering system activities (e.g. ended retention cards or orphans) before requesting.
                let strayIDs = Activity<SessionActivityAttributes>.activities
                    .map(\.id)
                    .filter { $0 != self.activeActivityID }
                if !strayIDs.isEmpty {
                    for id in strayIDs {
                        await self.unregisterServerToken(activityID: id)
                        await Self.endActivity(id: id, finalState: nil, dismissalPolicy: .immediate)
                    }
                }

                // If a newer desired target or dismissal arrived while awaiting XPC, process it first.
                if self.pendingDesiredRequest != nil || !self.pendingEndingIDs.isEmpty {
                    continue
                }
                guard self.isAppForeground else {
                    self.pendingDesiredRequest = desired
                    break
                }

                let attributes = SessionActivityAttributes(context: desired.context)
                let content = ActivityContent(state: desired.state, staleDate: Date().addingTimeInterval(3600))
                do {
                    let activity = try Activity<SessionActivityAttributes>.request(
                        attributes: attributes,
                        content: content,
                        pushType: .token
                    )
                    let newID = activity.id
                    self.activeActivityID = newID
                    self.activeSessionKey = desired.key
                    self.activeContext = desired.context
                    self.activeState = desired.state
                    self.lastUpdateSentAt = Date()
                    self.registeredActivityID = nil
                    self.registeredPushToken = nil
                    self.lastServerPayloadSignature = nil
                    self.observePushTokens(activityID: newID)
                    self.observeActivityState(activityID: newID)
                    self.onActivityStarted?()
                } catch {
                    #if DEBUG
                    NSLog("[LiveActivity] request failed: %@", error.localizedDescription)
                    #endif
                }

                if self.pendingDesiredRequest == nil && self.pendingEndingIDs.isEmpty {
                    break
                }
            }
        }
    }

    private func scheduleStateUpdate(
        activityID: String,
        key: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState,
        immediate: Bool,
        alert: LiveActivityAlertDecision? = nil
    ) {
        if activeSessionKey == key,
           alert == nil,
           let activeState,
           activeState.hasSameVisibleContent(as: state)
        {
            // Even if visual state is unchanged, sync server metadata if preferences (e.g. expandOnProgress) toggled.
            syncServerTokenMetadataIfNeeded(activityID: activityID, context: context, state: state)
            return
        }
        activeSessionKey = key
        activeContext = context
        activeState = state

        guard let coordinatorScope, !coordinatorScope.isDisposed else { return }
        let now = Date()
        let elapsed = now.timeIntervalSince(lastUpdateSentAt)
        let needsImmediate = immediate || alert != nil || elapsed >= 1.5
        if needsImmediate {
            pendingThrottledUpdateSlot.clear()
            lastUpdateSentAt = now
            let staleDate = now.addingTimeInterval(3600)
            _ = try? coordinatorScope.launch {
                await Self.updateActivity(id: activityID, state: state, staleDate: staleDate, alert: alert)
            }
            syncServerTokenMetadataIfNeeded(activityID: activityID, context: context, state: state)
        } else if !pendingThrottledUpdateSlot.isActive {
            let remaining = max(0.2, 1.5 - elapsed)
            pendingThrottledUpdateSlot.replace(under: coordinatorScope, name: "throttled-update") { @MainActor [weak self] slotScope in
                defer {
                    self?.pendingThrottledUpdateSlot.finish(slotScope)
                }
                try? await Task.sleep(nanoseconds: UInt64(remaining * 1_000_000_000))
                guard !Task.isCancelled, !slotScope.isDisposed, let self,
                      let liveScope = self.coordinatorScope, !liveScope.isDisposed,
                      self.activeActivityID == activityID,
                      self.isSystemActivityActive(id: activityID),
                      let latestContext = self.activeContext,
                      let latestState = self.activeState
                else { return }
                self.pendingThrottledUpdateSlot.finish(slotScope)
                self.lastUpdateSentAt = Date()
                _ = try? liveScope.launch { @MainActor [weak self] in
                    await Self.updateActivity(id: activityID, state: latestState, staleDate: Date().addingTimeInterval(3600), alert: nil)
                    guard let self, let currentScope = self.coordinatorScope, !currentScope.isDisposed else { return }
                    self.syncServerTokenMetadataIfNeeded(activityID: activityID, context: latestContext, state: latestState)
                    self.releaseBackgroundFlushIfIdle()
                }
            }
        }
    }

    private func finishActivityWithRetention(
        trackedKey: String,
        finalState: SessionActivityState,
        alert: LiveActivityAlertDecision? = nil
    ) {
        guard let activityID = activeActivityID else { return }
        pendingDesiredRequest = nil
        // Immediately detach from active tracking: any brand-new turn started during the
        // 5s expanded-alert hold or 5m Lock Screen retention will cancel `deferredEndSlot`,
        // dismiss `retainedEndedActivityID`, and request a fresh Activity cleanly.
        clearActiveTracking()
        deferredEndSlot.clear()
        retainedEndedActivityID = activityID
        retainedEndedSessionKey = trackedKey

        let dismissalDate = Date().addingTimeInterval(LiveActivityPrivacy.postCompletionRetentionSeconds)
        guard let coordinatorScope, !coordinatorScope.isDisposed else { return }
        deferredEndActivityID = activityID
        deferredEndSlot.replace(under: coordinatorScope, name: "deferred-end:\(activityID)") { @MainActor [weak self] slotScope in
            let bgID = UIApplication.shared.beginBackgroundTask(withName: "AgentsAnywhereLiveActivityFinish")
            defer {
                if self?.deferredEndActivityID == activityID {
                    self?.deferredEndActivityID = nil
                }
                self?.deferredEndSlot.finish(slotScope)
                self?.releaseBackgroundFlushIfIdle()
                if bgID != .invalid {
                    UIApplication.shared.endBackgroundTask(bgID)
                }
            }
            await self?.unregisterServerToken(activityID: activityID)
            if let alert {
                // Two-step Dynamic Island completion expansion:
                // ActivityKit `end(...)` ignores alerts and immediately removes the island pill,
                // so first `update(..., alertConfiguration:)` expands the Dynamic Island briefly,
                // then after ~5 seconds `end(..., dismissalPolicy: .after(5m))` moves it to Lock Screen retention.
                await Self.updateActivity(id: activityID, state: finalState, staleDate: dismissalDate, alert: alert)
                try? await Task.sleep(for: .seconds(Self.completionIslandExpandHoldSeconds))
                guard !Task.isCancelled, !slotScope.isDisposed else { return }
            }
            await Self.endActivity(id: activityID, finalState: finalState, dismissalPolicy: .after(dismissalDate))
        }
    }

    private func endActiveActivity(immediate: Bool) {
        pendingDesiredRequest = nil
        var idsToDismiss: [String] = []
        let activeID = activeActivityID
        let prevState = activeState
        clearActiveTracking()

        if let retID = retainedEndedActivityID {
            cancelDeferredEndIfMatches(retID)
            retainedEndedActivityID = nil
            retainedEndedSessionKey = nil
            idsToDismiss.append(retID)
        }

        if let activeID {
            if immediate {
                idsToDismiss.append(activeID)
            } else if let prevState {
                let dismissAt = Date().addingTimeInterval(LiveActivityPrivacy.postCompletionRetentionSeconds)
                Task { [weak self] in
                    await self?.unregisterServerToken(activityID: activeID)
                    await Self.endActivity(id: activeID, finalState: prevState, dismissalPolicy: .after(dismissAt))
                }
            } else {
                idsToDismiss.append(activeID)
            }
        }

        if !idsToDismiss.isEmpty {
            enqueueImmediateDismissal(ids: idsToDismiss)
        }
    }

    private nonisolated static func updateActivity(
        id: String,
        state: SessionActivityState,
        staleDate: Date,
        alert: LiveActivityAlertDecision? = nil
    ) async {
        guard let act = Activity<SessionActivityAttributes>.activities.first(where: { $0.id == id }),
              act.activityState == .active
        else { return }
        let content = ActivityContent(state: state, staleDate: staleDate)
        if let alert {
            let sound: AlertConfiguration.AlertSound = alert.playsDefaultSound
                ? .default
                : .named(LiveActivityAlertSoundName.silent)
            let config = AlertConfiguration(
                title: LocalizedStringResource(stringLiteral: alert.title),
                body: LocalizedStringResource(stringLiteral: alert.body),
                sound: sound
            )
            await act.update(content, alertConfiguration: config)
        } else {
            await act.update(content)
        }
    }

    private nonisolated static func endActivity(
        id: String,
        finalState: SessionActivityState?,
        dismissalPolicy: ActivityUIDismissalPolicy
    ) async {
        guard let act = Activity<SessionActivityAttributes>.activities.first(where: { $0.id == id }) else { return }
        if let finalState {
            let staleDate = Date().addingTimeInterval(LiveActivityPrivacy.postCompletionRetentionSeconds)
            await act.end(ActivityContent(state: finalState, staleDate: staleDate), dismissalPolicy: dismissalPolicy)
        } else {
            await act.end(nil, dismissalPolicy: dismissalPolicy)
        }
    }

    private nonisolated static func streamPushTokens(
        activityID: String,
        onToken: @escaping @Sendable (String) async -> Void
    ) async {
        guard let act = Activity<SessionActivityAttributes>.activities.first(where: { $0.id == activityID }) else { return }
        for await tokenData in act.pushTokenUpdates {
            if Task.isCancelled { break }
            let hex = PushCoordinator.hexToken(from: tokenData)
            guard !hex.isEmpty else { continue }
            await onToken(hex)
        }
    }

    private nonisolated static func streamActivityStates(
        activityID: String,
        onState: @escaping @Sendable (ActivityState) async -> Void
    ) async {
        guard let act = Activity<SessionActivityAttributes>.activities.first(where: { $0.id == activityID }) else { return }
        for await activityState in act.activityStateUpdates {
            if Task.isCancelled { break }
            await onState(activityState)
            if activityState == .ended || activityState == .dismissed {
                break
            }
        }
    }

    // MARK: - Server APNs `liveactivity` Push Token Registration

    private var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    private func observePushTokens(activityID: String) {
        guard let coordinatorScope, !coordinatorScope.isDisposed else { return }
        activeTokenSlot.replace(under: coordinatorScope, name: "push-tokens:\(activityID)") { @MainActor [weak self] slotScope in
            await Self.streamPushTokens(activityID: activityID) { [weak self] hex in
                guard !Task.isCancelled, !slotScope.isDisposed else { return }
                await self?.registerServerToken(activityID: activityID, pushToken: hex)
            }
        }
    }

    private func observeActivityState(activityID: String) {
        guard let coordinatorScope, !coordinatorScope.isDisposed else { return }
        activeStateSlot.replace(under: coordinatorScope, name: "activity-state:\(activityID)") { @MainActor [weak self] slotScope in
            await Self.streamActivityStates(activityID: activityID) { [weak self] activityState in
                guard !Task.isCancelled, !slotScope.isDisposed else { return }
                guard activityState == .ended || activityState == .dismissed else { return }
                await MainActor.run {
                    self?.handleActivityTerminatedExternally(
                        activityID: activityID,
                        dismissed: activityState == .dismissed
                    )
                }
            }
        }
    }

    private func registerServerToken(activityID: String, pushToken: String) async {
        guard let context = activeContext,
              let state = activeState,
              activeActivityID == activityID
        else { return }
        registeredActivityID = activityID
        registeredPushToken = pushToken
        await uploadServerRegistration(activityID: activityID, pushToken: pushToken, context: context, state: state)
    }

    private func syncServerTokenMetadataIfNeeded(
        activityID: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState
    ) {
        guard registeredActivityID == activityID, let pushToken = registeredPushToken else { return }
        Task { [weak self] in
            await self?.uploadServerRegistration(
                activityID: activityID,
                pushToken: pushToken,
                context: context,
                state: state
            )
        }
    }

    private func uploadServerRegistration(
        activityID: String,
        pushToken: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState
    ) async {
        // LAN-only mode (signed out) or LAN-direct-only activities stay strictly local and never upload to server-v3.
        guard lastIsSignedIn else { return }
        if lastServerPrimaryIsLanOnly && lastServerTrackedSessions.isEmpty {
            return
        }

        let prefs = alertPreferences
        let expandOnProgress = prefs.expandOnProgress
        let expandOnAlerts = prefs.expandOnAlertsAny
        let expandOnApproval = prefs.expandOnApprovalEffective
        let expandOnQuestion = prefs.expandOnQuestionEffective
        let expandOnComplete = prefs.expandOnCompleteEffective
        let expandOnError = prefs.expandOnErrorEffective
        let soundEnabled = prefs.soundEnabled
        let questionSoundEnabled = prefs.questionSoundEnabled
        let notificationsEnabled = prefs.notificationsEnabled

        let pinnedParts = pinnedSessionKey?.split(separator: ":", maxSplits: 1).map(String.init)
        let pinnedDeviceID: String? = (pinnedParts?.count == 2) ? pinnedParts?[0] : nil
        let pinnedSessionID: String? = (pinnedParts?.count == 2 && !lastPinnedDeviceEncrypted && !context.encrypted)
            ? pinnedParts?[1]
            : nil
        let trackedSessions: [LiveActivityTrackedSessionPayload]? = lastServerTrackedSessions.isEmpty
            ? nil
            : lastServerTrackedSessions
        let totalActiveCount: Int? = trackedSessions != nil ? max(lastServerTotalActiveCount, trackedSessions!.count) : nil

        let sessionsSig = (trackedSessions ?? [])
            .map { "\($0.deviceID):\($0.sessionID ?? "*"):\($0.phase):\($0.todoDone)/\($0.todoTotal):\($0.encrypted)" }
            .joined(separator: ",")
        let signature = [
            activityID,
            pushToken,
            context.deviceID,
            context.sessionID ?? "",
            "\(context.encrypted)",
            context.deviceName,
            context.deviceColor ?? "",
            state.title,
            "\(state.todoDone)/\(state.todoTotal)",
            "\(state.sessions.count)/\(totalActiveCount ?? state.totalActiveCount)",
            "p:\(expandOnProgress)",
            "a:\(expandOnAlerts)",
            "ap:\(expandOnApproval)",
            "q:\(expandOnQuestion)",
            "c:\(expandOnComplete)",
            "e:\(expandOnError)",
            "s:\(soundEnabled)",
            "qs:\(questionSoundEnabled)",
            "n:\(notificationsEnabled)",
            "pin:\(pinnedDeviceID ?? ""):\(pinnedSessionID ?? "")",
            "sess:\(sessionsSig)",
        ].joined(separator: "|")
        if lastServerPayloadSignature == signature { return }

        let bgID = UIApplication.shared.beginBackgroundTask(withName: "AgentsAnywhereLiveActivityRegister")
        defer {
            if bgID != .invalid {
                UIApplication.shared.endBackgroundTask(bgID)
            }
            releaseBackgroundFlushIfIdle()
        }

        do {
            let clientID = try await auth.clientID()
            let accessToken = try await auth.validAccessToken()
            let http = try await auth.httpClient()
            let payload = PutLiveActivityTokenRequest(
                clientID: clientID,
                activityID: activityID,
                pushToken: pushToken,
                context: context,
                state: state,
                apnsEnvironment: apnsEnvironment,
                expandOnProgress: expandOnProgress,
                expandOnAlerts: expandOnAlerts,
                expandOnApproval: expandOnApproval,
                expandOnQuestion: expandOnQuestion,
                expandOnComplete: expandOnComplete,
                expandOnError: expandOnError,
                alertSoundEnabled: soundEnabled,
                questionSoundEnabled: questionSoundEnabled,
                notificationsEnabled: notificationsEnabled,
                pinnedDeviceID: pinnedDeviceID,
                pinnedSessionID: pinnedSessionID,
                pinnedDeviceEncrypted: lastPinnedDeviceEncrypted,
                sessions: trackedSessions,
                totalActiveCount: totalActiveCount
            )
            _ = try await http.putLiveActivityToken(accessToken: accessToken, payload: payload)
            lastServerPayloadSignature = signature
        } catch ControlHTTPError.notFound {
            // Older server-v3 without `/push/live-activity`: keep local ActivityKit updates running silently.
            lastServerPayloadSignature = signature
        } catch ControlHTTPError.serverError(let status, _, _) where status == 405 {
            lastServerPayloadSignature = signature
        } catch {
            #if DEBUG
            NSLog("[LiveActivity] PUT /push/live-activity skipped: %@", error.localizedDescription)
            #endif
        }
    }

    private func unregisterServerToken(
        activityID: String,
        dismissed: Bool = false,
        deviceID: String? = nil,
        sessionID: String? = nil,
        encrypted: Bool = false
    ) async {
        guard lastIsSignedIn else { return }
        await pushToStart.reportActivityEnded(
            activityID: activityID,
            dismissed: dismissed,
            deviceID: deviceID,
            sessionID: sessionID,
            encrypted: encrypted
        )
    }

    // MARK: - Mapping Helpers

    private func resolvePhase(
        conversation: ConversationModel?,
        summary: MergedSessionItem?
    ) -> LiveActivityPhase? {
        if let conv = conversation {
            if conv.isWaitingInteraction { return .waitingApproval }
            if conv.interactions.contains(where: { !$0.blocking && $0.role.lowercased() == "question" }) {
                return .waitingQuestion
            }
            if conv.isStreaming { return .running }
            return nil
        }
        if let summary {
            return phaseFromSummary(summary)
        }
        return nil
    }

    private func phaseFromSummary(_ summary: MergedSessionItem) -> LiveActivityPhase? {
        if summary.hasBlockingPendingInteraction {
            return .waitingApproval
        }
        if let fromState = phaseFromSummaryState(summary.state) {
            if fromState == .running && summary.hasPendingNonBlockingQuestion {
                return .waitingQuestion
            }
            return fromState
        }
        if summary.hasPendingNonBlockingQuestion {
            return .waitingQuestion
        }
        return nil
    }

    private func phaseFromSummaryState(_ raw: String) -> LiveActivityPhase? {
        switch raw.lowercased() {
        case "waiting", "waiting_interaction", "waiting_approval":
            return .waitingApproval
        case "waiting_question":
            return .waitingQuestion
        case "running", "streaming", "working":
            return .running
        default:
            return nil
        }
    }

    private func cacheObservedProgress(
        key: String,
        conversation: ConversationModel,
        phase: LiveActivityPhase,
        encrypted: Bool,
        now: Double
    ) {
        guard !encrypted else {
            cachedProgressByKey.removeValue(forKey: key)
            return
        }
        let progress = conversation.checklistProgress
        let rawDone = progress?.done ?? 0
        let rawTotal = progress?.total ?? 0
        let hasActiveTodos = (phase == .running && rawTotal > 0 && rawDone < rawTotal)
        let activeDetail: String? = hasActiveTodos ? extractRunningTodoDetail(from: conversation, progress: progress) : nil
        let waitingDetail: String? = {
            guard phase == .waitingApproval, let interaction = conversation.primaryBlockingInteraction else { return nil }
            let raw = interaction.title.trimmingCharacters(in: .whitespacesAndNewlines)
            return raw.isEmpty ? nil : "\(raw) · 轻点前往审批"
        }()

        if hasActiveTodos || waitingDetail != nil {
            cachedProgressByKey[key] = CachedSessionProgress(
                todoDone: hasActiveTodos ? rawDone : 0,
                todoTotal: hasActiveTodos ? rawTotal : 0,
                activeDetail: activeDetail,
                waitingDetail: waitingDetail,
                updatedAtEpoch: now
            )
        } else if phase == .running {
            // Clear stale todo counts once all todos finish (`done >= total`) or no checklist is active.
            cachedProgressByKey.removeValue(forKey: key)
        }
    }

    private func extractRunningTodoDetail(
        from conversation: ConversationModel,
        progress: AAPChecklistProgress?
    ) -> String? {
        if let entries = conversation.todoEntries,
           let current = entries.first(where: { $0.status == "in_progress" }) ?? entries.first(where: { $0.status == "pending" })
        {
            return "正在执行：\(current.text)"
        }
        if let active = progress?.activeText, !active.isEmpty {
            return "正在执行：\(active)"
        }
        if let summaryText = conversation.primaryChecklistSlot?.summary?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !summaryText.isEmpty,
           !Self.isBareFractionSummary(summaryText)
        {
            return summaryText
        }
        return "正在执行任务…"
    }

    private func buildSessionItem(
        deviceID: String,
        sessionID: String,
        device: ListDevicesResponseDeviceRecord?,
        conversation: ConversationModel?,
        summary: MergedSessionItem?,
        phase: LiveActivityPhase,
        startedAt: Double,
        includeDetail: Bool,
        isLanDirect: Bool = false
    ) -> LiveActivitySessionItem {
        let encrypted = DeviceNotificationPrivacy.shouldRedactForLocalDisplay(
            modeHint: device?.modeHint,
            isLanDirect: isLanDirect
        )
        let deviceName = device?.name ?? "工作设备"
        let deviceColor = device?.color
        let agentID = conversation?.session?.agent.id ?? summary?.agent
        let agentName = agentID.map { SessionAgentIcon.displayName(for: $0, fallback: conversation?.session?.agent.title) }
        let title = conversation?.session?.title ?? summary?.title
        let key = "\(deviceID):\(sessionID)"
        let cached = encrypted ? nil : cachedProgressByKey[key]

        // Prefer live observed conversation -> forward-compatible summary ext todo overlay -> cached turn progress.
        let (rawDone, rawTotal): (Int, Int) = {
            if encrypted { return (0, 0) }
            if let progress = conversation?.checklistProgress {
                return (progress.done, progress.total ?? 0)
            }
            if let summaryTotal = summary?.todoTotal, summaryTotal > 0 {
                return (summary?.todoDone ?? 0, summaryTotal)
            }
            if let cached, cached.todoTotal > 0 {
                return (cached.todoDone, cached.todoTotal)
            }
            return (0, 0)
        }()

        let hasActiveTodos = (phase == .running && rawTotal > 0 && rawDone < rawTotal)
        let todoDone = hasActiveTodos ? rawDone : 0
        let todoTotal = hasActiveTodos ? rawTotal : 0

        let detail: String? = {
            guard includeDetail, !encrypted else { return nil }
            if phase == .waitingApproval {
                if let interaction = conversation?.primaryBlockingInteraction {
                    let raw = interaction.title.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !raw.isEmpty {
                        return "\(raw) · 轻点前往审批"
                    }
                    return "Agent 等待你的确认 · 轻点前往审批"
                }
                if let pendingTitle = summary?.primaryPendingApproval?.title.trimmingCharacters(in: .whitespacesAndNewlines),
                   !pendingTitle.isEmpty
                {
                    return "\(pendingTitle) · 轻点前往审批"
                }
                if let cachedWaiting = cached?.waitingDetail {
                    return cachedWaiting
                }
                return "Agent 等待你的确认 · 轻点前往审批"
            }
            if phase == .waitingQuestion {
                if let interaction = conversation?.primaryNonBlockingInteraction,
                   interaction.role.lowercased() == "question"
                {
                    let raw = interaction.title.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !raw.isEmpty {
                        return raw
                    }
                }
                if let pendingTitle = summary?.primaryPendingQuestion?.title.trimmingCharacters(in: .whitespacesAndNewlines),
                   !pendingTitle.isEmpty
                {
                    return pendingTitle
                }
                return "Agent 有个问题 · 轻点查看并回复"
            }
            if phase == .running {
                if !hasActiveTodos { return nil }
                if let conv = conversation {
                    return extractRunningTodoDetail(from: conv, progress: conv.checklistProgress)
                }
                if let summaryDetail = summary?.todoDetail?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !summaryDetail.isEmpty
                {
                    return summaryDetail
                }
                if let cachedDetail = cached?.activeDetail {
                    return cachedDetail
                }
                return "正在执行任务…"
            }
            return nil
        }()

        return LiveActivityPrivacy.buildSessionItem(
            deviceID: deviceID,
            deviceName: deviceName,
            deviceColor: deviceColor,
            sessionID: sessionID,
            agentID: agentID,
            agentName: agentName,
            encrypted: encrypted,
            phase: phase,
            rawTitle: title,
            rawDetail: detail,
            todoDone: todoDone,
            todoTotal: todoTotal,
            startedAtEpoch: startedAt,
            includeDetail: includeDetail
        )
    }

    private func buildPayload(
        deviceID: String,
        sessionID: String,
        device: ListDevicesResponseDeviceRecord?,
        conversation: ConversationModel?,
        summary: MergedSessionItem?,
        phase: LiveActivityPhase,
        startedAt: Double,
        updatedAt: Double,
        isLanDirect: Bool = false
    ) -> (context: SessionActivityStaticContext, state: SessionActivityState) {
        let item = buildSessionItem(
            deviceID: deviceID,
            sessionID: sessionID,
            device: device,
            conversation: conversation,
            summary: summary,
            phase: phase,
            startedAt: startedAt,
            includeDetail: true,
            isLanDirect: isLanDirect
        )
        return LiveActivityPrivacy.buildMultiSession(items: [item], totalActiveCount: 1, updatedAtEpoch: updatedAt)!
    }

    private static func isBareFractionSummary(_ text: String) -> Bool {
        let parts = text.split(separator: "/")
        guard parts.count == 2 else { return false }
        return parts.allSatisfy { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
    }

    private static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoBasic: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    private func parseISOEpoch(_ raw: String?) -> Double? {
        guard let raw, !raw.isEmpty else { return nil }
        if let d = Self.isoWithFractional.date(from: raw) { return d.timeIntervalSince1970 }
        return Self.isoBasic.date(from: raw)?.timeIntervalSince1970
    }
}
