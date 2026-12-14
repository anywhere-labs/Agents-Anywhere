// Drives iOS 26 Dynamic Island & Lock Screen Live Activities (`SessionActivityAttributes`),
// combining zero-latency local ActivityKit updates with `server-v3` APNs `liveactivity` push token
// registration (`PUT/DELETE /push/live-activity`, gracefully ignoring HTTP 404 on older servers).

import AAClientCore
import ActivityKit
import Foundation
import Observation

@MainActor
@Observable
final class LiveActivityCoordinator {
    @ObservationIgnored private let auth: AuthSession
    @ObservationIgnored private var activeActivityID: String?
    @ObservationIgnored private var activeContext: SessionActivityStaticContext?
    @ObservationIgnored private var activeState: SessionActivityState?
    @ObservationIgnored private var activeTokenTask: Task<Void, Never>?
    @ObservationIgnored private var pendingThrottledUpdate: Task<Void, Never>?
    @ObservationIgnored private var registeredActivityID: String?
    @ObservationIgnored private var registeredPushToken: String?
    @ObservationIgnored private var lastServerPayloadSignature: String?
    @ObservationIgnored private var lastUpdateSentAt: Date = .distantPast
    @ObservationIgnored private var turnStartEpochs: [String: Double] = [:]
    @ObservationIgnored private var isAppForeground: Bool = true
    @ObservationIgnored private var lifecycleGeneration: UInt64 = 0

    private(set) var activeSessionKey: String?
    private(set) var pinnedSessionKey: String?
    private(set) var isDemoActivity: Bool = false

    var isSupportedBySystem: Bool {
        ActivityAuthorizationInfo().areActivitiesEnabled
    }

    var hasActiveActivity: Bool {
        activeSessionKey != nil
    }

    init(auth: AuthSession) {
        self.auth = auth
        adoptExistingActivitiesIfNeeded()
    }

    func isPinned(deviceID: String, sessionID: String) -> Bool {
        pinnedSessionKey == "\(deviceID):\(sessionID)"
    }

    func setAppForeground(_ foreground: Bool, destination: MainDestination) {
        isAppForeground = foreground
        if foreground, case .conversation(let deviceID, let sessionID) = destination {
            dismissIfViewingCompleted(deviceID: deviceID, sessionID: sessionID)
        }
    }

    func handleEnteredDestination(_ destination: MainDestination) {
        if case .conversation(let deviceID, let sessionID) = destination {
            dismissIfViewingCompleted(deviceID: deviceID, sessionID: sessionID)
        }
    }

    private func dismissIfViewingCompleted(deviceID: String, sessionID: String) {
        let key = "\(deviceID):\(sessionID)"
        guard activeSessionKey == key,
              let state = activeState,
              state.phase.isTerminal,
              !isDemoActivity
        else { return }
        endActiveActivity(immediate: true)
    }

    func togglePin(
        deviceID: String,
        sessionID: String,
        device: ListDevicesResponseDeviceRecord?,
        conversation: ConversationModel?,
        summary: MergedSessionItem?,
        enabled: Bool
    ) {
        let key = "\(deviceID):\(sessionID)"
        if pinnedSessionKey == key {
            pinnedSessionKey = nil
            if activeSessionKey == key {
                endActiveActivity(immediate: true)
            }
            return
        }
        guard enabled, isSupportedBySystem else { return }
        pinnedSessionKey = key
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
            updatedAt: now
        )
        startOrUpdate(key: key, context: context, state: state, immediate: true)
    }

    /// Synchronizes Live Activity state from the currently active `ConversationModel` (rich tool/todo/approval data)
    /// together with background running/waiting sessions from `AppModel.mergedSessions`.
    func sync(
        enabled: Bool,
        devices: [ListDevicesResponseDeviceRecord],
        mergedSessions: [MergedSessionItem],
        currentDestination: MainDestination,
        observedConversation: ConversationModel?,
        notifySharedActivity: Bool = false,
        currentUserID: String? = nil
    ) {
        guard enabled else {
            pinnedSessionKey = nil
            if activeActivityID != nil {
                endActiveActivity(immediate: true)
            }
            return
        }
        guard isSupportedBySystem else { return }
        if isDemoActivity { return }

        let now = Date().timeIntervalSince1970
        let sharedDeviceIDs = Set(devices.filter(\.isShared).map(\.id))
        var candidates: [LiveActivityCandidate] = []
        var seenKeys = Set<String>()

        if let conv = observedConversation {
            let key = "\(conv.deviceID):\(conv.sessionID)"
            seenKeys.insert(key)
            if let phase = resolvePhase(conversation: conv, summary: nil) {
                if turnStartEpochs[key] == nil && !phase.isTerminal {
                    turnStartEpochs[key] = now
                }
                candidates.append(LiveActivityCandidate(
                    deviceID: conv.deviceID,
                    sessionID: conv.sessionID,
                    phase: phase,
                    updatedAtEpoch: now,
                    isForegroundObserved: true
                ))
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
            guard let phase = phaseFromSummaryState(item.state) else { continue }
            seenKeys.insert(key)
            let updatedAt = parseISOEpoch(item.updatedAt) ?? now
            if turnStartEpochs[key] == nil && !phase.isTerminal {
                turnStartEpochs[key] = updatedAt
            }
            candidates.append(LiveActivityCandidate(
                deviceID: item.deviceID,
                sessionID: item.sessionID,
                phase: phase,
                updatedAtEpoch: updatedAt,
                isForegroundObserved: false
            ))
        }

        if let primary = LiveActivityArbitrator.selectPrimary(from: candidates, pinnedKey: pinnedSessionKey) {
            let dev = devices.first(where: { $0.id == primary.deviceID })
            let conv: ConversationModel? = (observedConversation?.deviceID == primary.deviceID && observedConversation?.sessionID == primary.sessionID)
                ? observedConversation
                : nil
            let summary = mergedSessions.first(where: { $0.deviceID == primary.deviceID && $0.sessionID == primary.sessionID })
            let startedAt = turnStartEpochs[primary.key] ?? now
            turnStartEpochs[primary.key] = startedAt

            let (context, state) = buildPayload(
                deviceID: primary.deviceID,
                sessionID: primary.sessionID,
                device: dev,
                conversation: conv,
                summary: summary,
                phase: primary.phase,
                startedAt: startedAt,
                updatedAt: now
            )
            let phaseChanged = activeState?.phase != state.phase || activeSessionKey != primary.key
            startOrUpdate(key: primary.key, context: context, state: state, immediate: phaseChanged)
            return
        }

        // No active/waiting candidate remains: if we were tracking a running/waiting session,
        // transition cleanly to completed/error with 5-minute retention (or dismiss immediately if viewing it).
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

        let observedStatus: String? = (observedConversation?.deviceID == devID && observedConversation?.sessionID == sessID)
            ? observedConversation?.session?.status
            : mergedSessions.first(where: { $0.deviceID == devID && $0.sessionID == sessID })?.state
        let terminalPhase: LiveActivityPhase = (observedStatus == "error") ? .error : .completed
        turnStartEpochs.removeValue(forKey: trackedKey)
        if pinnedSessionKey == trackedKey {
            pinnedSessionKey = nil
        }

        if isViewingNow {
            endActiveActivity(immediate: true)
        } else {
            let dev = devices.first(where: { $0.id == devID })
            let conv: ConversationModel? = (observedConversation?.deviceID == devID && observedConversation?.sessionID == sessID)
                ? observedConversation
                : nil
            let summary = mergedSessions.first(where: { $0.deviceID == devID && $0.sessionID == sessID })
            let (_, terminalState) = buildPayload(
                deviceID: devID,
                sessionID: sessID,
                device: dev,
                conversation: conv,
                summary: summary,
                phase: terminalPhase,
                startedAt: trackedContext.startedAtEpoch,
                updatedAt: now
            )
            finishActivityWithRetention(finalState: terminalState)
        }
    }

    func endAll() {
        pinnedSessionKey = nil
        isDemoActivity = false
        endActiveActivity(immediate: true)
        let ids = Activity<SessionActivityAttributes>.activities.map(\.id)
        Task {
            for id in ids {
                await unregisterServerToken(activityID: id)
                await Self.endActivity(id: id, finalState: nil, dismissalPolicy: .immediate)
            }
        }
    }

    /// Launches a local preview Live Activity (used by Settings → 通知 → 预览灵动岛 and DEBUG simulator checks).
    @discardableResult
    func startDemoPreview(mode: String = "running") -> Bool {
        guard isSupportedBySystem else { return false }
        let existingIDs = Activity<SessionActivityAttributes>.activities.map(\.id)
        endActiveActivity(immediate: true)
        isDemoActivity = true

        let now = Date().timeIntervalSince1970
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
            phase = .waitingApproval
            title = "加密设备 · Mac Studio"
            detail = "有待处理的确认请求，轻点打开查看"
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

        let (context, state) = LiveActivityPrivacy.buildSanitized(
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
        let attributes = SessionActivityAttributes(context: context)
        let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(600))
        let gen = nextLifecycleGeneration()
        let startDemoNow = { [weak self] in
            guard let self, self.lifecycleGeneration == gen else { return }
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
            } catch {
                self.isDemoActivity = false
            }
        }

        if existingIDs.isEmpty {
            startDemoNow()
        } else {
            // Wait for previous activities to finish dismissing so SpringBoard doesn't queue a swap.
            Task { @MainActor [weak self] in
                for id in existingIDs {
                    await self?.unregisterServerToken(activityID: id)
                    await Self.endActivity(id: id, finalState: nil, dismissalPolicy: .immediate)
                }
                startDemoNow()
            }
        }
        return true
    }

    // MARK: - ActivityKit Lifecycle & Throttled Updates

    private func adoptExistingActivitiesIfNeeded() {
        let existing = Activity<SessionActivityAttributes>.activities
        guard !existing.isEmpty else { return }
        // Keep at most one non-terminal activity; clean up any extra orphans.
        var keptID: String?
        var keptState: SessionActivityState?
        var keptAttrs: SessionActivityAttributes?
        var staleIDs: [String] = []
        for act in existing {
            if keptID == nil && !act.content.state.phase.isTerminal {
                keptID = act.id
                keptState = act.content.state
                keptAttrs = act.attributes
            } else {
                staleIDs.append(act.id)
            }
        }
        if !staleIDs.isEmpty {
            Task {
                for id in staleIDs {
                    await self.unregisterServerToken(activityID: id)
                    await Self.endActivity(id: id, finalState: nil, dismissalPolicy: .immediate)
                }
            }
        }
        if let keptID, let attrs = keptAttrs {
            activeActivityID = keptID
            activeState = keptState
            activeContext = SessionActivityStaticContext(
                deviceID: attrs.deviceID,
                deviceName: attrs.deviceName,
                deviceColor: attrs.deviceColor,
                sessionID: attrs.sessionID,
                agentID: attrs.agentID,
                agentName: attrs.agentName,
                encrypted: attrs.encrypted,
                startedAtEpoch: attrs.startedAtEpoch
            )
            if let sid = attrs.sessionID {
                activeSessionKey = "\(attrs.deviceID):\(sid)"
            } else {
                activeSessionKey = "\(attrs.deviceID):*"
            }
            observePushTokens(activityID: keptID)
        }
    }

    private func nextLifecycleGeneration() -> UInt64 {
        lifecycleGeneration &+= 1
        return lifecycleGeneration
    }

    private func startOrUpdate(
        key: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState,
        immediate: Bool
    ) {
        // Replace existing activity if tracking a different conversation or static metadata changed.
        var replacingID: String?
        if let currentID = activeActivityID, let currentCtx = activeContext {
            let staticMatches =
                activeSessionKey == key &&
                currentCtx.deviceID == context.deviceID &&
                currentCtx.deviceName == context.deviceName &&
                currentCtx.deviceColor == context.deviceColor &&
                currentCtx.sessionID == context.sessionID &&
                currentCtx.encrypted == context.encrypted &&
                currentCtx.agentID == context.agentID

            if staticMatches {
                scheduleStateUpdate(activityID: currentID, context: context, state: state, immediate: immediate)
                return
            }
            // If only device name/color changed while backgrounded, keep the running activity alive
            // (Activity.request is foreground-only) and update dynamic state + server metadata.
            let appearanceOnlyChange =
                activeSessionKey == key &&
                currentCtx.deviceID == context.deviceID &&
                currentCtx.sessionID == context.sessionID &&
                currentCtx.encrypted == context.encrypted &&
                currentCtx.agentID == context.agentID
            if appearanceOnlyChange && !isAppForeground {
                scheduleStateUpdate(activityID: currentID, context: context, state: state, immediate: immediate)
                return
            }
            replacingID = currentID
            endActiveActivity(immediate: true)
        }

        // `Activity.request` requires foreground visibility on iOS.
        guard isAppForeground else { return }

        let gen = nextLifecycleGeneration()
        let requestNow = { [weak self] in
            guard let self, self.lifecycleGeneration == gen, self.isAppForeground else { return }
            let attributes = SessionActivityAttributes(context: context)
            let content = ActivityContent(state: state, staleDate: Date().addingTimeInterval(3600))
            do {
                let activity = try Activity<SessionActivityAttributes>.request(
                    attributes: attributes,
                    content: content,
                    pushType: .token
                )
                let newID = activity.id
                self.activeActivityID = newID
                self.activeSessionKey = key
                self.activeContext = context
                self.activeState = state
                self.lastUpdateSentAt = Date()
                self.observePushTokens(activityID: newID)
            } catch {
                #if DEBUG
                NSLog("[LiveActivity] request failed: %@", error.localizedDescription)
                #endif
            }
        }

        if let replacingID {
            Task { @MainActor in
                await Self.endActivity(id: replacingID, finalState: nil, dismissalPolicy: .immediate)
                requestNow()
            }
        } else {
            requestNow()
        }
    }

    private func scheduleStateUpdate(
        activityID: String,
        context: SessionActivityStaticContext,
        state: SessionActivityState,
        immediate: Bool
    ) {
        if let activeState, activeState.hasSameVisibleContent(as: state) { return }
        activeContext = context
        activeState = state

        let now = Date()
        let elapsed = now.timeIntervalSince(lastUpdateSentAt)
        let needsImmediate = immediate || elapsed >= 1.5
        if needsImmediate {
            pendingThrottledUpdate?.cancel()
            pendingThrottledUpdate = nil
            lastUpdateSentAt = now
            let staleDate = now.addingTimeInterval(3600)
            Task {
                await Self.updateActivity(id: activityID, state: state, staleDate: staleDate)
            }
            syncServerTokenMetadataIfNeeded(activityID: activityID, context: context, state: state)
        } else if pendingThrottledUpdate == nil {
            let remaining = max(0.2, 1.5 - elapsed)
            pendingThrottledUpdate = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(remaining * 1_000_000_000))
                guard !Task.isCancelled, let self,
                      self.activeActivityID == activityID,
                      let latestContext = self.activeContext,
                      let latestState = self.activeState
                else { return }
                self.pendingThrottledUpdate = nil
                self.lastUpdateSentAt = Date()
                await Self.updateActivity(id: activityID, state: latestState, staleDate: Date().addingTimeInterval(3600))
                self.syncServerTokenMetadataIfNeeded(activityID: activityID, context: latestContext, state: latestState)
            }
        }
    }

    private func finishActivityWithRetention(finalState: SessionActivityState) {
        guard let activityID = activeActivityID else { return }
        pendingThrottledUpdate?.cancel()
        pendingThrottledUpdate = nil
        activeTokenTask?.cancel()
        activeTokenTask = nil
        activeState = finalState

        let dismissalDate = Date().addingTimeInterval(LiveActivityPrivacy.postCompletionRetentionSeconds)
        Task {
            await self.unregisterServerToken(activityID: activityID)
            await Self.endActivity(id: activityID, finalState: finalState, dismissalPolicy: .after(dismissalDate))
        }
    }

    private func endActiveActivity(immediate: Bool) {
        _ = nextLifecycleGeneration()
        pendingThrottledUpdate?.cancel()
        pendingThrottledUpdate = nil
        activeTokenTask?.cancel()
        activeTokenTask = nil

        guard let activityID = activeActivityID else {
            activeSessionKey = nil
            activeContext = nil
            activeState = nil
            return
        }
        let state = activeState
        activeActivityID = nil
        activeSessionKey = nil
        activeContext = nil
        activeState = nil
        registeredActivityID = nil
        registeredPushToken = nil
        lastServerPayloadSignature = nil

        Task {
            await self.unregisterServerToken(activityID: activityID)
            if immediate {
                await Self.endActivity(id: activityID, finalState: nil, dismissalPolicy: .immediate)
            } else if let state {
                let dismissAt = Date().addingTimeInterval(LiveActivityPrivacy.postCompletionRetentionSeconds)
                await Self.endActivity(id: activityID, finalState: state, dismissalPolicy: .after(dismissAt))
            } else {
                await Self.endActivity(id: activityID, finalState: nil, dismissalPolicy: .immediate)
            }
        }
    }

    private nonisolated static func updateActivity(
        id: String,
        state: SessionActivityState,
        staleDate: Date
    ) async {
        guard let act = Activity<SessionActivityAttributes>.activities.first(where: { $0.id == id }) else { return }
        await act.update(ActivityContent(state: state, staleDate: staleDate))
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

    // MARK: - Server APNs `liveactivity` Push Token Registration

    private var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    private func observePushTokens(activityID: String) {
        activeTokenTask?.cancel()
        activeTokenTask = Task { [weak self] in
            await Self.streamPushTokens(activityID: activityID) { [weak self] hex in
                await self?.registerServerToken(activityID: activityID, pushToken: hex)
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
        let signature = "\(activityID)|\(pushToken)|\(context.deviceName)|\(context.deviceColor ?? "")|\(state.title)|\(state.todoDone)/\(state.todoTotal)"
        if lastServerPayloadSignature == signature { return }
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
                apnsEnvironment: apnsEnvironment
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

    private func unregisterServerToken(activityID: String) async {
        do {
            let accessToken = try await auth.validAccessToken()
            let http = try await auth.httpClient()
            _ = try await http.deleteLiveActivityToken(accessToken: accessToken, activityID: activityID)
        } catch {
            // Best-effort cleanup; Redis TTL (8h) guarantees expiration regardless.
        }
    }

    // MARK: - Mapping Helpers

    private func resolvePhase(
        conversation: ConversationModel?,
        summary: MergedSessionItem?
    ) -> LiveActivityPhase? {
        if let conv = conversation {
            if conv.isWaitingInteraction { return .waitingApproval }
            if conv.isStreaming { return .running }
            return nil
        }
        if let summary {
            return phaseFromSummaryState(summary.state)
        }
        return nil
    }

    private func phaseFromSummaryState(_ raw: String) -> LiveActivityPhase? {
        switch raw.lowercased() {
        case "waiting", "waiting_interaction", "waiting_approval":
            return .waitingApproval
        case "running", "streaming", "working":
            return .running
        default:
            return nil
        }
    }

    private func buildPayload(
        deviceID: String,
        sessionID: String,
        device: ListDevicesResponseDeviceRecord?,
        conversation: ConversationModel?,
        summary: MergedSessionItem?,
        phase: LiveActivityPhase,
        startedAt: Double,
        updatedAt: Double
    ) -> (context: SessionActivityStaticContext, state: SessionActivityState) {
        let encrypted = (device?.modeHint == "encrypted")
        let deviceName = device?.name ?? "工作设备"
        let deviceColor = device?.color
        let agentID = conversation?.session?.agent.id ?? summary?.agent
        let agentName = agentID.map { SessionAgentIcon.displayName(for: $0, fallback: conversation?.session?.agent.title) }
        let title = conversation?.session?.title ?? summary?.title

        let progress = conversation?.checklistProgress
        let rawDone = progress?.done ?? 0
        let rawTotal = progress?.total ?? 0
        let hasActiveTodos = (phase == .running && rawTotal > 0 && rawDone < rawTotal)
        let todoDone = hasActiveTodos ? rawDone : 0
        let todoTotal = hasActiveTodos ? rawTotal : 0

        let detail: String? = {
            if phase == .waitingApproval, let interaction = conversation?.primaryBlockingInteraction {
                let raw = interaction.title.trimmingCharacters(in: .whitespacesAndNewlines)
                if !raw.isEmpty {
                    return "\(raw) · 轻点前往审批"
                }
                return "Agent 等待你的确认 · 轻点前往审批"
            }
            if phase == .running {
                if !hasActiveTodos {
                    return nil
                }
                if let entries = conversation?.todoEntries,
                   let current = entries.first(where: { $0.status == "in_progress" }) ?? entries.first(where: { $0.status == "pending" }) {
                    return "正在执行：\(current.text)"
                }
                if let active = progress?.activeText, !active.isEmpty {
                    return "正在执行：\(active)"
                }
                if let summaryText = conversation?.primaryChecklistSlot?.summary?
                    .trimmingCharacters(in: .whitespacesAndNewlines),
                   !summaryText.isEmpty,
                   !Self.isBareFractionSummary(summaryText) {
                    return summaryText
                }
                return "正在执行任务…"
            }
            return nil
        }()

        return LiveActivityPrivacy.buildSanitized(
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
            updatedAtEpoch: updatedAt
        )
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
