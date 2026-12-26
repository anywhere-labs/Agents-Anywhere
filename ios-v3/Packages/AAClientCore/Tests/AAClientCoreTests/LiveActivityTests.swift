import Foundation
import Testing
@testable import AAClientCore

@Suite("LiveActivityModels & Server APNs Payload Parity")
struct LiveActivityTests {
    @Test("Decodes server-v3 APNs liveactivity content-state JSON 1:1")
    func decodesServerAPNsContentState() throws {
        let json = """
        {
          "phase": "waiting_approval",
          "title": "修复生产数据库连接池泄漏",
          "detail": "请求执行终端命令 · 轻点前往审批",
          "todo_done": 3,
          "todo_total": 5,
          "started_at_epoch": 1797029800.0,
          "updated_at_epoch": 1797030000.0,
          "encrypted": false
        }
        """
        let decoded = try JSONDecoder().decode(SessionActivityState.self, from: Data(json.utf8))
        #expect(decoded.phase == .waitingApproval)
        #expect(decoded.title == "修复生产数据库连接池泄漏")
        #expect(decoded.detail == "请求执行终端命令 · 轻点前往审批")
        #expect(decoded.todoDone == 3)
        #expect(decoded.todoTotal == 5)
        // Waiting approval displays the amber approval banner rather than the running todo ring.
        #expect(decoded.hasTodoProgress == false)
        #expect(abs(decoded.todoFraction - 0.6) < 0.001)
        #expect(decoded.encrypted == false)
    }

    @Test("Tolerates partial APNs content-state with safe defaults")
    func decodesPartialPayloadSafely() throws {
        let json = """
        { "phase": "completed", "title": "已完成" }
        """
        let decoded = try JSONDecoder().decode(SessionActivityState.self, from: Data(json.utf8))
        #expect(decoded.phase == .completed)
        #expect(decoded.title == "已完成")
        #expect(decoded.todoDone == 0)
        #expect(decoded.todoTotal == 0)
        #expect(decoded.encrypted == false)
    }

    @Test("Enforces strict E2EE redline across both static context, state, and registration request")
    func enforcesE2EERedline() throws {
        let (ctx, state) = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev_enc",
            deviceName: "Mac Studio",
            deviceColor: "violet",
            sessionID: "secret-session-id",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: true,
            phase: .waitingApproval,
            rawTitle: "TOP SECRET CODEBASE",
            rawDetail: "rm -rf /secret",
            todoDone: 4,
            todoTotal: 7,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1100
        )

        #expect(ctx.encrypted == true)
        #expect(ctx.sessionID == nil)
        #expect(ctx.agentID == nil)
        #expect(ctx.agentName == nil)
        #expect(state.encrypted == true)
        #expect(state.title == "已加密")
        #expect(state.detail == nil)
        #expect(state.todoDone == 0)
        #expect(state.todoTotal == 0)
        #expect(state.hasTodoProgress == false)

        let req = PutLiveActivityTokenRequest(
            clientID: "ios-c1",
            activityID: "act-1",
            pushToken: "deadbeef",
            context: ctx,
            state: state,
            apnsEnvironment: "sandbox"
        )
        let data = try JSONEncoder().encode(req)
        let text = String(decoding: data, as: UTF8.self)
        #expect(!text.contains("secret-session-id"))
        #expect(!text.contains("TOP SECRET"))
        #expect(!text.contains("Claude Code"))
    }

    @Test("Builds and parses deep-link URLs for normal sessions and encrypted devices")
    func deepLinkRoundTrip() {
        let normalURL = LiveActivityDeepLink.url(deviceID: "dev-1", sessionID: "claude:abc/123", encrypted: false)
        #expect(normalURL != nil)
        #expect(normalURL?.scheme == "agents-anywhere")
        #expect(LiveActivityDeepLink.parse(normalURL!) == .session(deviceID: "dev-1", sessionID: "claude:abc/123"))

        let encURL = LiveActivityDeepLink.url(deviceID: "dev-enc", sessionID: "must-ignore", encrypted: true)
        #expect(encURL != nil)
        #expect(encURL?.absoluteString.contains("must-ignore") == false)
        #expect(LiveActivityDeepLink.parse(encURL!) == .device(deviceID: "dev-enc"))
    }

    @Test("Arbitrator prioritizes pinned > waiting approval > waiting question > recently opened > running")
    func arbitratorPriorityOrder() {
        let bgRunning = LiveActivityCandidate(deviceID: "d1", sessionID: "s1", phase: .running, updatedAtEpoch: 500, isForegroundObserved: false)
        let fgRunning = LiveActivityCandidate(deviceID: "d1", sessionID: "s2", phase: .running, updatedAtEpoch: 400, isForegroundObserved: true, lastOpenedAtEpoch: 450)
        let bgQuestion = LiveActivityCandidate(deviceID: "d2", sessionID: "s4", phase: .waitingQuestion, updatedAtEpoch: 350, isForegroundObserved: false)
        let bgWaiting = LiveActivityCandidate(deviceID: "d2", sessionID: "s3", phase: .waitingApproval, updatedAtEpoch: 300, isForegroundObserved: false)

        // Canonical 5-tier priority (#1263): waiting_approval > waiting_question > recently opened > running.
        let unpinned = LiveActivityArbitrator.selectOrdered(from: [bgRunning, fgRunning, bgQuestion, bgWaiting], pinnedKey: nil)
        #expect(unpinned.ordered.map(\.key) == ["d2:s3", "d2:s4", "d1:s2"])
        #expect(unpinned.totalActiveCount == 4)
        #expect(unpinned.overflowCount == 1)
        #expect(unpinned.alertFocusCandidate == nil)

        // When no recently opened session is active, waiting_approval outranks running.
        let fallbackNoOpened = LiveActivityArbitrator.selectOrdered(from: [bgRunning, bgWaiting], pinnedKey: nil)
        #expect(fallbackNoOpened.ordered.map(\.key) == ["d2:s3", "d1:s1"])

        // Manual pin stays in slot 0; waiting_approval is promoted to slot 1 and becomes alertFocusCandidate.
        let pinned = LiveActivityArbitrator.selectOrdered(from: [bgRunning, fgRunning, bgWaiting], pinnedKey: "d1:s1")
        #expect(pinned.ordered.map(\.key) == ["d1:s1", "d2:s3", "d1:s2"])
        #expect(pinned.alertFocusCandidate?.key == "d2:s3")

        // Between two recently opened active running sessions, the more recently opened wins Compact primary
        // even if the earlier-opened one was updated more recently.
        let olderOpened = LiveActivityCandidate(deviceID: "d1", sessionID: "s-old", phase: .running, updatedAtEpoch: 900, lastOpenedAtEpoch: 100)
        let newerOpened = LiveActivityCandidate(deviceID: "d2", sessionID: "s-new", phase: .running, updatedAtEpoch: 700, lastOpenedAtEpoch: 200)
        let openedTie = LiveActivityArbitrator.selectOrdered(from: [olderOpened, newerOpened], pinnedKey: nil)
        #expect(openedTie.ordered.map(\.key) == ["d2:s-new", "d1:s-old"])
    }

    @Test("Arbitrator caps visible rows to 3, reports totalActiveCount, and deduplicates encrypted devices")
    func arbitratorCapsRowsAndDeduplicatesEncryptedDevices() {
        let candidates = [
            LiveActivityCandidate(deviceID: "d1", sessionID: "s1", phase: .running, updatedAtEpoch: 100, lastOpenedAtEpoch: 500),
            LiveActivityCandidate(deviceID: "d2", sessionID: "s2", phase: .waitingApproval, updatedAtEpoch: 90),
            LiveActivityCandidate(deviceID: "d3", sessionID: "s3", phase: .running, updatedAtEpoch: 300),
            LiveActivityCandidate(deviceID: "d4", sessionID: "s4", phase: .running, updatedAtEpoch: 250),
            LiveActivityCandidate(deviceID: "d5", sessionID: "s5", phase: .running, updatedAtEpoch: 200),
        ]
        let selection = LiveActivityArbitrator.selectOrdered(from: candidates, pinnedKey: nil)
        #expect(selection.ordered.map(\.key) == ["d2:s2", "d1:s1", "d3:s3"])
        #expect(selection.totalActiveCount == 5)
        #expect(selection.overflowCount == 2)

        // Multiple active sessions on the SAME encrypted device collapse into 1 row so encrypted session count is never leaked.
        let encryptedCandidates = [
            LiveActivityCandidate(deviceID: "enc-mac", sessionID: "e1", phase: .running, updatedAtEpoch: 300, encrypted: true),
            LiveActivityCandidate(deviceID: "enc-mac", sessionID: "e2", phase: .waitingApproval, updatedAtEpoch: 200, encrypted: true),
            LiveActivityCandidate(deviceID: "enc-mac", sessionID: "e3", phase: .running, updatedAtEpoch: 400, encrypted: true),
            LiveActivityCandidate(deviceID: "plain-mac", sessionID: "p1", phase: .running, updatedAtEpoch: 100, lastOpenedAtEpoch: 450, encrypted: false),
        ]
        let deduped = LiveActivityArbitrator.selectOrdered(from: encryptedCandidates, pinnedKey: nil)
        #expect(deduped.ordered.count == 2)
        #expect(deduped.totalActiveCount == 2)
        // Waiting approval on enc-mac outranks plain running last_opened session.
        #expect(deduped.ordered[0].deviceID == "enc-mac")
        #expect(deduped.ordered[0].phase == .waitingApproval)
        #expect(deduped.ordered[1].key == "plain-mac:p1")
    }

    @Test("Hides todo progress once all todos are completed during running")
    func hidesCompletedTodosWhileRunning() {
        let (_, unfinished) = LiveActivityPrivacy.buildSanitized(
            deviceID: "d1",
            deviceName: "mac",
            deviceColor: "crimson",
            sessionID: "s1",
            agentID: "antigravity",
            agentName: "Antigravity",
            encrypted: false,
            phase: .running,
            rawTitle: "Build iOS app",
            rawDetail: "正在执行：编译",
            todoDone: 3,
            todoTotal: 6,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1100
        )
        #expect(unfinished.hasTodoProgress == true)
        #expect(unfinished.todoDone == 3)
        #expect(unfinished.todoTotal == 6)

        let (_, allDone) = LiveActivityPrivacy.buildSanitized(
            deviceID: "d1",
            deviceName: "mac",
            deviceColor: "crimson",
            sessionID: "s1",
            agentID: "antigravity",
            agentName: "Antigravity",
            encrypted: false,
            phase: .running,
            rawTitle: "Build iOS app",
            rawDetail: nil,
            todoDone: 6,
            todoTotal: 6,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1100
        )
        #expect(allDone.hasTodoProgress == false)
        #expect(allDone.todoDone == 0)
        #expect(allDone.todoTotal == 0)
        #expect(allDone.detail == nil)

        // Redundant generic running text is also stripped so the expanded pill isn't duplicated.
        let (_, redundantRunning) = LiveActivityPrivacy.buildSanitized(
            deviceID: "d1",
            deviceName: "mac",
            deviceColor: "crimson",
            sessionID: "s1",
            agentID: "antigravity",
            agentName: "Antigravity",
            encrypted: false,
            phase: .running,
            rawTitle: "Build iOS app",
            rawDetail: "正在运行…",
            todoDone: 0,
            todoTotal: 0,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1100
        )
        #expect(redundantRunning.detail == nil)
    }

    @Test("Visible content comparison ignores updatedAtEpoch to avoid 1.5s Activity.update storms")
    func visibleContentComparisonIgnoresUpdatedAtEpoch() {
        let a = SessionActivityState(
            phase: .running,
            title: "Build iOS app",
            detail: "正在执行：优化发热",
            todoDone: 2,
            todoTotal: 5,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1100,
            encrypted: false
        )
        var b = a
        b.updatedAtEpoch = 1105.75
        #expect(a != b)
        #expect(a.hasSameVisibleContent(as: b))

        var c = a
        c.todoDone = 3
        #expect(!a.hasSameVisibleContent(as: c))

        var d = a
        d.detail = "正在执行：验收"
        #expect(!a.hasSameVisibleContent(as: d))

        var e = a
        e.phase = .waitingApproval
        #expect(!a.hasSameVisibleContent(as: e))
    }

    @Test("Decodes server-v3 running todo progress APNs payload and handles null detail safely")
    func decodesRunningTodoProgressAndNullDetail() throws {
        let todoJSON = """
        {
          "phase": "running",
          "title": "联调推送与灵动岛",
          "detail": "正在执行：验证 Todo 后台推送",
          "todo_done": 2,
          "todo_total": 5,
          "started_at_epoch": 1797029800.0,
          "updated_at_epoch": 1797030050.0,
          "encrypted": false
        }
        """
        let decoded = try JSONDecoder().decode(SessionActivityState.self, from: Data(todoJSON.utf8))
        #expect(decoded.phase == .running)
        #expect(decoded.hasTodoProgress == true)
        #expect(decoded.todoDone == 2)
        #expect(decoded.todoTotal == 5)
        #expect(decoded.detail == "正在执行：验证 Todo 后台推送")

        let nullDetailJSON = """
        {
          "phase": "running",
          "title": "已加密",
          "detail": null,
          "todo_done": 0,
          "todo_total": 0,
          "started_at_epoch": 1797029800.0,
          "updated_at_epoch": 1797030050.0,
          "encrypted": true
        }
        """
        let encryptedDecoded = try JSONDecoder().decode(SessionActivityState.self, from: Data(nullDetailJSON.utf8))
        #expect(encryptedDecoded.encrypted == true)
        #expect(encryptedDecoded.title == "已加密")
        #expect(encryptedDecoded.detail == nil)
        #expect(encryptedDecoded.hasTodoProgress == false)
    }

    @Test("LiveActivityLifecyclePlanner never updates ended/retained/zombie activities and handles cross-device interrupts")
    func lifecyclePlannerPreventsDeadlocksAndHandlesInterrupts() {
        let ctx = SessionActivityStaticContext(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "blue",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            startedAtEpoch: 1000
        )
        let runningState = SessionActivityState(
            phase: .running,
            title: "Task",
            detail: nil,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1010,
            encrypted: false
        )
        let completedState = SessionActivityState(
            phase: .completed,
            title: "Task",
            detail: "回复已完成",
            startedAtEpoch: 1000,
            updatedAtEpoch: 1050,
            encrypted: false
        )

        // 1. Live active activity with matching static context updates in place.
        let inPlace = LiveActivityLifecyclePlanner.planStartOrUpdate(
            tracked: LiveActivityTrackedSnapshot(
                activeActivityID: "act-1",
                activeSessionKey: "dev-1:s-1",
                activeContext: ctx,
                activeState: runningState
            ),
            targetKey: "dev-1:s-1",
            targetContext: ctx,
            isSystemActivityActive: true,
            isAppForeground: true
        )
        #expect(inPlace == .updateInPlace(activityID: "act-1"))

        // 2. After finishActivityWithRetention, activeActivityID is nil and retainedEndedActivityID holds act-1:
        //    starting a new turn on the SAME session MUST dismiss retained act-1 and request a brand-new activity.
        let afterRetention = LiveActivityLifecyclePlanner.planStartOrUpdate(
            tracked: LiveActivityTrackedSnapshot(
                activeActivityID: nil,
                activeSessionKey: nil,
                activeContext: nil,
                activeState: nil,
                retainedEndedActivityID: "act-1"
            ),
            targetKey: "dev-1:s-1",
            targetContext: ctx,
            isSystemActivityActive: false,
            isAppForeground: true
        )
        #expect(afterRetention == .replaceAndRequest(idsToEnd: ["act-1"]))

        // 3. Zombie guard: if APNs event="end" terminated act-1 in background (`isSystemActivityActive == false`),
        //    NEVER reuse act-1 even if local state still had it; replace & request fresh instead.
        let zombieEnded = LiveActivityLifecyclePlanner.planStartOrUpdate(
            tracked: LiveActivityTrackedSnapshot(
                activeActivityID: "act-1",
                activeSessionKey: "dev-1:s-1",
                activeContext: ctx,
                activeState: runningState
            ),
            targetKey: "dev-1:s-1",
            targetContext: ctx,
            isSystemActivityActive: false,
            isAppForeground: true
        )
        #expect(zombieEnded == .replaceAndRequest(idsToEnd: ["act-1"]))

        // 4. Terminal state guard: even if activeState were somehow terminal, never update in-place.
        let terminalState = LiveActivityLifecyclePlanner.planStartOrUpdate(
            tracked: LiveActivityTrackedSnapshot(
                activeActivityID: "act-1",
                activeSessionKey: "dev-1:s-1",
                activeContext: ctx,
                activeState: completedState
            ),
            targetKey: "dev-1:s-1",
            targetContext: ctx,
            isSystemActivityActive: true,
            isAppForeground: true
        )
        #expect(terminalState == .replaceAndRequest(idsToEnd: ["act-1"]))

        // 5a. Multi-session in-place update: switching primary or changing visible rows on a live `.active`
        //     non-terminal Activity updates in-place in BOTH foreground and background without tearing down the island.
        let s2Context = SessionActivityStaticContext(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "blue",
            sessionID: "s-2",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            startedAtEpoch: 1200
        )
        let bgInPlace = LiveActivityLifecyclePlanner.planStartOrUpdate(
            tracked: LiveActivityTrackedSnapshot(
                activeActivityID: "act-1",
                activeSessionKey: "dev-1:s-1",
                activeContext: ctx,
                activeState: runningState
            ),
            targetKey: "dev-1:s-2",
            targetContext: s2Context,
            isSystemActivityActive: true,
            isAppForeground: false
        )
        #expect(bgInPlace == .updateInPlace(activityID: "act-1"))

        // 5b. Background replacement defers Activity.request until foreground when no live `.active`
        //     Activity exists (e.g., previously retained/ended), while still cleaning old IDs.
        let bgDefer = LiveActivityLifecyclePlanner.planStartOrUpdate(
            tracked: LiveActivityTrackedSnapshot(
                activeActivityID: nil,
                activeSessionKey: nil,
                activeContext: nil,
                activeState: nil,
                retainedEndedActivityID: "act-1"
            ),
            targetKey: "dev-1:s-2",
            targetContext: s2Context,
            isSystemActivityActive: false,
            isAppForeground: false
        )
        #expect(bgDefer == .deferUntilForeground(idsToEnd: ["act-1"]))

        // 6. Manual interrupt (local or cross-device on/after turn start) dismisses immediately without "已完成".
        #expect(LiveActivityLifecyclePlanner.shouldDismissImmediatelyOnTurnEnd(
            isViewingNow: false,
            isLocallyInterrupted: true,
            lastInterruptedAtEpoch: nil,
            turnStartedAtEpoch: 1000
        ) == true)
        #expect(LiveActivityLifecyclePlanner.shouldDismissImmediatelyOnTurnEnd(
            isViewingNow: false,
            isLocallyInterrupted: false,
            lastInterruptedAtEpoch: 1045,
            turnStartedAtEpoch: 1000
        ) == true)
        // Stale interrupt from an earlier turn does not suppress completion retention of a newer turn.
        #expect(LiveActivityLifecyclePlanner.shouldDismissImmediatelyOnTurnEnd(
            isViewingNow: false,
            isLocallyInterrupted: false,
            lastInterruptedAtEpoch: 950,
            turnStartedAtEpoch: 1000
        ) == false)
    }

    @Test("Multi-session state round-trips JSON, falls back for legacy single-session payloads, and drives amber keyline")
    func multiSessionStateAndLegacyFallback() throws {
        // Legacy single-session server-v3 payload (no `sessions` or `total_active_count` keys)
        let legacyJSON = """
        {
          "phase": "running",
          "title": "旧版服务端推送",
          "detail": "正在执行：编译",
          "todo_done": 2,
          "todo_total": 4,
          "started_at_epoch": 1797029800.0,
          "updated_at_epoch": 1797030000.0,
          "encrypted": false
        }
        """
        let legacyState = try JSONDecoder().decode(SessionActivityState.self, from: Data(legacyJSON.utf8))
        #expect(legacyState.sessions.isEmpty)
        #expect(legacyState.totalActiveCount == 0)

        let fallback = SessionActivityStaticContext(
            deviceID: "dev-legacy",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "sess-legacy",
            agentID: "antigravity",
            agentName: "Antigravity",
            encrypted: false,
            startedAtEpoch: 1797029800.0
        )
        let resolvedLegacy = legacyState.resolvedSessions(fallback: fallback)
        #expect(resolvedLegacy.count == 1)
        #expect(resolvedLegacy[0].deviceID == "dev-legacy")
        #expect(resolvedLegacy[0].sessionID == "sess-legacy")
        #expect(resolvedLegacy[0].title == "旧版服务端推送")
        #expect(resolvedLegacy[0].todoDone == 2)
        #expect(resolvedLegacy[0].todoTotal == 4)
        #expect(resolvedLegacy[0].hasTodoProgress == true)
        #expect(legacyState.overflowSessionCount(fallback: fallback) == 0)
        #expect(legacyState.effectiveKeylinePhase(fallback: fallback) == .running)

        // Multi-session state with row 2 in waitingApproval and 2 overflow sessions
        let row1 = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d1",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "s1",
            agentID: "antigravity",
            agentName: "Antigravity",
            encrypted: false,
            phase: .running,
            rawTitle: "重构 iOS 桥接性能优化",
            rawDetail: "正在执行：联调",
            todoDone: 3,
            todoTotal: 5,
            startedAtEpoch: 1000,
            includeDetail: true
        )
        let row2 = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d2",
            deviceName: "Dev Server",
            deviceColor: "emerald",
            sessionID: "s2",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .waitingApproval,
            rawTitle: "修复生产数据库连接池泄漏",
            rawDetail: "请求执行命令",
            todoDone: 0,
            todoTotal: 0,
            startedAtEpoch: 1010,
            includeDetail: true
        )
        let row3 = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d3",
            deviceName: "Mac Studio",
            deviceColor: "violet",
            sessionID: "secret-s3",
            agentID: "codex",
            agentName: "Codex",
            encrypted: true,
            phase: .running,
            rawTitle: "机密项目",
            rawDetail: "不应该泄露",
            todoDone: 2,
            todoTotal: 4,
            startedAtEpoch: 1020,
            includeDetail: true
        )

        let singleBuilt = try #require(
            LiveActivityPrivacy.buildMultiSession(items: [row1], totalActiveCount: 1, updatedAtEpoch: 1050)
        )
        #expect(singleBuilt.state.sessions.count == 1)
        #expect(singleBuilt.state.sessions[0].detail == "正在执行：联调")

        let built = try #require(
            LiveActivityPrivacy.buildMultiSession(items: [row1, row2, row3], totalActiveCount: 5, updatedAtEpoch: 1050)
        )
        // Multi-row mode strips unused `detail` strings automatically to keep APNs payloads lean.
        #expect(built.state.sessions.count == 3)
        #expect(built.state.sessions[0].detail == nil)
        #expect(built.state.sessions[1].detail == nil)
        #expect(built.state.sessions[2].encrypted == true)
        #expect(built.state.sessions[2].title == "已加密")
        #expect(built.state.sessions[2].sessionID == nil)
        #expect(built.state.sessions[2].agentID == nil)
        #expect(built.state.sessions[2].todoTotal == 0)

        let encoded = try JSONEncoder().encode(built.state)
        let decoded = try JSONDecoder().decode(SessionActivityState.self, from: encoded)
        #expect(decoded == built.state)
        #expect(decoded.primarySession(fallback: built.context).id == "d1:s1")
        #expect(decoded.overflowSessionCount(fallback: built.context) == 2)
        // Even though primary (row 1) is `.running`, row 2 is `.waitingApproval`, so keyline glows amber!
        #expect(decoded.effectiveKeylinePhase(fallback: built.context) == .waitingApproval)
        #expect(decoded.sessions[0].deepLinkURL?.absoluteString == "agents-anywhere://session?device_id=d1&session_id=s1")
        #expect(decoded.sessions[1].deepLinkURL?.absoluteString == "agents-anywhere://session?device_id=d2&session_id=s2")
        #expect(decoded.sessions[2].deepLinkURL?.absoluteString == "agents-anywhere://device?device_id=d3")

        // Visible content comparison detects secondary row & overflow changes while ignoring updatedAtEpoch.
        var sameVisible = built.state
        sameVisible.updatedAtEpoch = 1099
        #expect(built.state.hasSameVisibleContent(as: sameVisible))

        var overflowChanged = built.state
        overflowChanged.totalActiveCount = 6
        #expect(!built.state.hasSameVisibleContent(as: overflowChanged))

        var row2Changed = built.state
        row2Changed.sessions[1].phase = .running
        #expect(!built.state.hasSameVisibleContent(as: row2Changed))
    }

    @Test("LiveActivitySessionItem enforces strict E2EE redline even when decoding hostile JSON")
    func encryptedSessionItemRedactsHostileJSON() throws {
        let hostileJSON = """
        {
          "device_id": "dev-secret",
          "device_name": "Mac Studio",
          "device_color": "violet",
          "session_id": "leaked-session-123",
          "agent_id": "claude",
          "agent_name": "Claude Code",
          "title": "TOP SECRET TITLE",
          "detail": "LEAKED DETAIL",
          "phase": "running",
          "todo_done": 3,
          "todo_total": 5,
          "started_at_epoch": 1000,
          "encrypted": true
        }
        """
        let item = try JSONDecoder().decode(LiveActivitySessionItem.self, from: Data(hostileJSON.utf8))
        #expect(item.encrypted == true)
        #expect(item.sessionID == nil)
        #expect(item.agentID == nil)
        #expect(item.agentName == nil)
        #expect(item.title == "已加密")
        #expect(item.detail == nil)
        #expect(item.todoDone == 0)
        #expect(item.todoTotal == 0)
        #expect(item.hasTodoProgress == false)
        #expect(item.subtitleText == "Mac Studio")
        #expect(item.deepLinkURL?.absoluteString == "agents-anywhere://device?device_id=dev-secret")
    }

    @Test("Worst-case 3-session Chinese payload stays safely under Apple 4096-byte APNs limit")
    func multiSessionPayloadStaysWellUnder4KB() throws {
        let longTitle = String(repeating: "重构跨端协议并验证多会话灵动岛渲染性能", count: 8)
        let longDetail = String(repeating: "正在执行：验证服务端后台多会话聚合推送与防截断", count: 6)
        let items = (1...3).map { idx in
            LiveActivityPrivacy.buildSessionItem(
                deviceID: "device-uuid-00000000-0000-0000-0000-00000000000\(idx)",
                deviceName: "工作电脑 MacBook Pro M4 Max \(idx)",
                deviceColor: "crimson",
                sessionID: "claude:session-uuid-00000000-0000-0000-0000-00000000000\(idx)",
                agentID: "antigravity",
                agentName: "Antigravity Agent",
                encrypted: false,
                phase: .running,
                rawTitle: longTitle,
                rawDetail: longDetail,
                todoDone: 3,
                todoTotal: 5,
                startedAtEpoch: 1797029800,
                includeDetail: idx == 1
            )
        }
        let built = try #require(
            LiveActivityPrivacy.buildMultiSession(items: items, totalActiveCount: 8, updatedAtEpoch: 1797030000)
        )
        let data = try JSONEncoder().encode(built.state)
        // Leave >1.5 KB headroom for APNs `aps` envelope headers on top of `content-state`.
        #expect(data.count < 2500)
    }

    @Test("AAPSession and MergedSessionItem decode optional forward-compatible todo progress ext fields")
    func decodesOptionalTodoOverlayFromSessionExt() throws {
        let sessionJSON = """
        {
          "id": "s-todo",
          "agent": { "id": "codex", "title": "Codex" },
          "title": "升级多会话灵动岛",
          "status": "running",
          "updated_at": "2026-12-18T00:00:00Z",
          "ext": {
            "aa/todo_done": 3,
            "aa/todo_total": 5,
            "aa/todo_detail": "正在执行：联调 Widget Extension"
          }
        }
        """
        let session = try JSONDecoder().decode(AAPSession.self, from: Data(sessionJSON.utf8))
        #expect(session.todoDone == 3)
        #expect(session.todoTotal == 5)
        #expect(session.todoDetail == "正在执行：联调 Widget Extension")

        let merged = MergedSessionItem(aapSession: session, deviceID: "dev-1")
        #expect(merged.id == "s-todo")
        #expect(merged.todoDone == 3)
        #expect(merged.todoTotal == 5)
        #expect(merged.todoDetail == "正在执行：联调 Widget Extension")

        // Legacy connector without ext todo keys decodes cleanly with nil.
        let legacyJSON = """
        {
          "id": "s-legacy",
          "agent": { "id": "codex" },
          "status": "running"
        }
        """
        let legacySession = try JSONDecoder().decode(AAPSession.self, from: Data(legacyJSON.utf8))
        #expect(legacySession.todoDone == nil)
        #expect(legacySession.todoTotal == nil)
        #expect(legacySession.todoDetail == nil)
        let legacyMerged = MergedSessionItem(aapSession: legacySession, deviceID: "dev-1")
        #expect(legacyMerged.todoDone == nil)
        #expect(legacyMerged.todoTotal == nil)
        #expect(legacyMerged.todoDetail == nil)
    }

    @Test("LiveActivityAlertPlanner expands on completion, error, approval (incl. row 2), and optional silent progress with cooldown & E2EE redline")
    func alertPlannerDecisionsAndRedline() throws {
        let running = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .running,
            rawTitle: "优化推送延迟",
            rawDetail: "正在执行：排查队列",
            todoDone: 1,
            todoTotal: 4,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1010
        )

        // 1. Completion expands with default sound when soundEnabled = true, or silent sound when soundEnabled = false.
        let completed = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .completed,
            rawTitle: "优化推送延迟",
            rawDetail: "回复已完成",
            todoDone: 4,
            todoTotal: 4,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1050
        )
        let completeAlert = try #require(
            LiveActivityAlertPlanner.evaluate(
                previousState: running.state,
                nextState: completed.state,
                fallbackContext: completed.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: false, soundEnabled: true),
                nowEpoch: 1050,
                lastProgressAlertEpoch: nil
            )
        )
        #expect(completeAlert.reason == .completed)
        #expect(completeAlert.title == "回复已完成")
        #expect(completeAlert.body == "优化推送延迟 · Mac Studio")
        #expect(completeAlert.playsDefaultSound == true)
        #expect(completeAlert.soundFilename == nil)

        let mutedComplete = try #require(
            LiveActivityAlertPlanner.evaluate(
                previousState: running.state,
                nextState: completed.state,
                fallbackContext: completed.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: false, soundEnabled: false),
                nowEpoch: 1050,
                lastProgressAlertEpoch: nil
            )
        )
        #expect(mutedComplete.playsDefaultSound == false)
        #expect(mutedComplete.soundFilename == LiveActivityAlertSoundName.silent)

        // Respects notifyOnComplete == false
        #expect(
            LiveActivityAlertPlanner.evaluate(
                previousState: running.state,
                nextState: completed.state,
                fallbackContext: completed.context,
                preferences: LiveActivityAlertPreferences(notifyOnComplete: false),
                nowEpoch: 1050,
                lastProgressAlertEpoch: nil
            ) == nil
        )

        // 2. Error expands with E2EE redline enforced on encrypted devices.
        let encRunning = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-enc",
            deviceName: "Mac Studio",
            deviceColor: "violet",
            sessionID: "secret-sid",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: true,
            phase: .running,
            rawTitle: "TOP SECRET",
            rawDetail: nil,
            todoDone: 0,
            todoTotal: 0,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1010
        )
        let encError = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-enc",
            deviceName: "Mac Studio",
            deviceColor: "violet",
            sessionID: "secret-sid",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: true,
            phase: .error,
            rawTitle: "TOP SECRET",
            rawDetail: nil,
            todoDone: 0,
            todoTotal: 0,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1060
        )
        let encAlert = try #require(
            LiveActivityAlertPlanner.evaluate(
                previousState: encRunning.state,
                nextState: encError.state,
                fallbackContext: encError.context,
                preferences: LiveActivityAlertPreferences(),
                nowEpoch: 1060,
                lastProgressAlertEpoch: nil
            )
        )
        #expect(encAlert.reason == .error)
        #expect(encAlert.title == "Agents Anywhere")
        #expect(!encAlert.body.contains("TOP SECRET"))
        #expect(encAlert.targetEncrypted == true)
        #expect(encAlert.targetSessionID == nil)

        // 3. Multi-session: row 2 newly entering `.waitingApproval` triggers expansion once, not repeatedly.
        let row1Running = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d1", deviceName: "Mac Studio", deviceColor: "crimson",
            sessionID: "s1", agentID: "antigravity", agentName: "Antigravity",
            encrypted: false, phase: .running, rawTitle: "主任务",
            rawDetail: nil, todoDone: 1, todoTotal: 3, startedAtEpoch: 1000, includeDetail: false
        )
        let row2Running = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d2", deviceName: "Dev Server", deviceColor: "emerald",
            sessionID: "s2", agentID: "claude", agentName: "Claude Code",
            encrypted: false, phase: .running, rawTitle: "部署脚本",
            rawDetail: nil, todoDone: 0, todoTotal: 0, startedAtEpoch: 1005, includeDetail: false
        )
        let row2Waiting = LiveActivityPrivacy.buildSessionItem(
            deviceID: "d2", deviceName: "Dev Server", deviceColor: "emerald",
            sessionID: "s2", agentID: "claude", agentName: "Claude Code",
            encrypted: false, phase: .waitingApproval, rawTitle: "部署脚本",
            rawDetail: nil, todoDone: 0, todoTotal: 0, startedAtEpoch: 1005, includeDetail: false
        )
        let multiBefore = try #require(LiveActivityPrivacy.buildMultiSession(items: [row1Running, row2Running], totalActiveCount: 2, updatedAtEpoch: 1010))
        let multiAfter = try #require(LiveActivityPrivacy.buildMultiSession(items: [row1Running, row2Waiting], totalActiveCount: 2, updatedAtEpoch: 1020))

        let approvalAlert = try #require(
            LiveActivityAlertPlanner.evaluate(
                previousState: multiBefore.state,
                nextState: multiAfter.state,
                fallbackContext: multiAfter.context,
                preferences: LiveActivityAlertPreferences(),
                nowEpoch: 1020,
                lastProgressAlertEpoch: nil
            )
        )
        #expect(approvalAlert.reason == .waitingApproval)
        #expect(approvalAlert.title == "等待审批")
        #expect(approvalAlert.targetDeviceID == "d2")
        #expect(approvalAlert.targetSessionID == "s2")

        // Staying in waitingApproval does not re-trigger alert.
        #expect(
            LiveActivityAlertPlanner.evaluate(
                previousState: multiAfter.state,
                nextState: multiAfter.state,
                fallbackContext: multiAfter.context,
                preferences: LiveActivityAlertPreferences(),
                nowEpoch: 1030,
                lastProgressAlertEpoch: nil
            ) == nil
        )

        // 4. Progress toggle OFF -> never alerts on progress.
        let runningStep2 = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .running,
            rawTitle: "优化推送延迟",
            rawDetail: "正在执行：改 BLPOP",
            todoDone: 2,
            todoTotal: 4,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1020
        )
        #expect(
            LiveActivityAlertPlanner.evaluate(
                previousState: running.state,
                nextState: runningStep2.state,
                fallbackContext: runningStep2.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: false),
                nowEpoch: 1020,
                lastProgressAlertEpoch: nil
            ) == nil
        )

        // Progress toggle ON -> initial mount (previousState == nil) does not alert.
        #expect(
            LiveActivityAlertPlanner.evaluate(
                previousState: nil,
                nextState: runningStep2.state,
                fallbackContext: runningStep2.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: true),
                nowEpoch: 1020,
                lastProgressAlertEpoch: nil
            ) == nil
        )

        // Progress toggle ON -> detail-only change (same 1/4 counters) does not alert.
        let detailOnlyChange = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .running,
            rawTitle: "优化推送延迟",
            rawDetail: "正在执行：微调步骤文案",
            todoDone: 1,
            todoTotal: 4,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1015
        )
        #expect(
            LiveActivityAlertPlanner.evaluate(
                previousState: running.state,
                nextState: detailOnlyChange.state,
                fallbackContext: detailOnlyChange.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: true),
                nowEpoch: 1015,
                lastProgressAlertEpoch: nil
            ) == nil
        )

        // Progress toggle ON -> counter advance triggers silent alert (`aa-silent.caf`), subject to cooldown.
        let progressAlert = try #require(
            LiveActivityAlertPlanner.evaluate(
                previousState: running.state,
                nextState: runningStep2.state,
                fallbackContext: runningStep2.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: true, soundEnabled: true, progressCooldownSeconds: 5),
                nowEpoch: 1020,
                lastProgressAlertEpoch: nil
            )
        )
        #expect(progressAlert.reason == .progress)
        #expect(progressAlert.playsDefaultSound == false)
        #expect(progressAlert.soundFilename == LiveActivityAlertSoundName.silent)
        #expect(progressAlert.title.hasPrefix("2/4 · "))

        // Cooldown suppresses another progress expansion 2s later, allows it after 5s.
        let runningStep3 = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .running,
            rawTitle: "优化推送延迟",
            rawDetail: "正在执行：验证",
            todoDone: 3,
            todoTotal: 4,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1022
        )
        #expect(
            LiveActivityAlertPlanner.evaluate(
                previousState: runningStep2.state,
                nextState: runningStep3.state,
                fallbackContext: runningStep3.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: true, progressCooldownSeconds: 5),
                nowEpoch: 1022,
                lastProgressAlertEpoch: 1020
            ) == nil
        )
        #expect(
            LiveActivityAlertPlanner.evaluate(
                previousState: runningStep2.state,
                nextState: runningStep3.state,
                fallbackContext: runningStep3.context,
                preferences: LiveActivityAlertPreferences(expandOnProgress: true, progressCooldownSeconds: 5),
                nowEpoch: 1026,
                lastProgressAlertEpoch: 1020
            )?.reason == .progress
        )
    }

    @Test("PutLiveActivityTokenRequest encodes optional expansion preferences and strips them cleanly for legacy servers")
    func putLiveActivityTokenRequestExtendedFieldsAndStrip() throws {
        let (ctx, state) = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "crimson",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .running,
            rawTitle: "测试展开配置",
            rawDetail: nil,
            todoDone: 1,
            todoTotal: 3,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1010
        )
        let extended = PutLiveActivityTokenRequest(
            clientID: "ios-1",
            activityID: "act-1",
            pushToken: "deadbeef",
            context: ctx,
            state: state,
            apnsEnvironment: "production",
            expandOnProgress: true,
            expandOnAlerts: true,
            alertSoundEnabled: false
        )
        #expect(extended.hasExtendedFields == true)
        let extJSON = String(decoding: try JSONEncoder().encode(extended), as: UTF8.self)
        #expect(extJSON.contains("\"expand_on_progress\":true"))
        #expect(extJSON.contains("\"expand_on_alerts\":true"))
        #expect(extJSON.contains("\"alert_sound_enabled\":false"))

        let stripped = extended.strippingExtendedFields()
        #expect(stripped.hasExtendedFields == false)
        let legacyJSON = String(decoding: try JSONEncoder().encode(stripped), as: UTF8.self)
        #expect(!legacyJSON.contains("expand_on_progress"))
        #expect(!legacyJSON.contains("expand_on_alerts"))
        #expect(!legacyJSON.contains("alert_sound_enabled"))
    }
}

private final class LiveActivityHTTPStubURLProtocol: URLProtocol, @unchecked Sendable {
    private final class Box: @unchecked Sendable {
        let lock = NSLock()
        var handler: (@Sendable (URLRequest, Data?) throws -> (Int, Data))?
    }

    private static let box = Box()

    static func setHandler(_ block: (@Sendable (URLRequest, Data?) throws -> (Int, Data))?) {
        box.lock.withLock { box.handler = block }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let block = Self.box.lock.withLock { Self.box.handler }
        guard let block else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        var bodyData = request.httpBody
        if bodyData == nil, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 4096)
            var collected = Data()
            while stream.hasBytesAvailable {
                let n = stream.read(&buffer, maxLength: buffer.count)
                if n > 0 { collected.append(buffer, count: n) } else { break }
            }
            bodyData = collected
        }
        do {
            let (status, data) = try block(request, bodyData)
            let response = HTTPURLResponse(
                url: request.url ?? URL(string: "https://example.com")!,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Suite("ControlHTTPClient Live Activity Registration Backward Compatibility", .serialized)
struct LiveActivityHTTPCompatTests {
    @Test("PUT /push/live-activity strips extended expansion fields and retries once on legacy server HTTP 422")
    func putLiveActivityTokenRetriesWithoutExtendedFieldsOn422() async throws {
        defer { LiveActivityHTTPStubURLProtocol.setHandler(nil) }

        final class Counter: @unchecked Sendable {
            let lock = NSLock()
            var bodies: [String] = []
        }
        let counter = Counter()

        LiveActivityHTTPStubURLProtocol.setHandler { req, bodyData in
            #expect(req.httpMethod == "PUT")
            #expect(req.url?.path == "/api/control/push/live-activity")
            let bodyText = bodyData.map { String(decoding: $0, as: UTF8.self) } ?? ""
            let attempt = counter.lock.withLock { () -> Int in
                counter.bodies.append(bodyText)
                return counter.bodies.count
            }
            if attempt == 1 {
                // Simulate older server-v3 (`extra="forbid"`) rejecting newly added fields.
                return (422, Data(#"{"detail":[{"type":"extra_forbidden","loc":["body","expand_on_progress"]}]}"#.utf8))
            }
            return (200, Data(#"{"ok":true,"ttl_seconds":28800}"#.utf8))
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LiveActivityHTTPStubURLProtocol.self]
        let client = try ControlHTTPClient(
            serverURLString: "https://v3.example.com/api/control",
            httpService: URLSessionHttpService(session: URLSession(configuration: config))
        )

        let (ctx, state) = LiveActivityPrivacy.buildSanitized(
            deviceID: "dev-1",
            deviceName: "Mac Studio",
            deviceColor: "blue",
            sessionID: "s-1",
            agentID: "claude",
            agentName: "Claude Code",
            encrypted: false,
            phase: .running,
            rawTitle: "测试旧服兼容",
            rawDetail: nil,
            todoDone: 0,
            todoTotal: 0,
            startedAtEpoch: 1000,
            updatedAtEpoch: 1010
        )
        let payload = PutLiveActivityTokenRequest(
            clientID: "ios-1",
            activityID: "act-1",
            pushToken: "deadbeef",
            context: ctx,
            state: state,
            apnsEnvironment: "production",
            expandOnProgress: true,
            expandOnAlerts: true,
            alertSoundEnabled: true
        )

        let resp = try await client.putLiveActivityToken(accessToken: "tok_1", payload: payload)
        #expect(resp.ok == true)
        #expect(resp.ttlSeconds == 28800)

        let recorded = counter.lock.withLock { counter.bodies }
        #expect(recorded.count == 2)
        #expect(recorded[0].contains("expand_on_progress"))
        #expect(!recorded[1].contains("expand_on_progress"))
        #expect(!recorded[1].contains("expand_on_alerts"))
        #expect(!recorded[1].contains("alert_sound_enabled"))
    }
}
