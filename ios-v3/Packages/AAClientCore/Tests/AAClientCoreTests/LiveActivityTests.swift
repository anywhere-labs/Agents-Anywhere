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

    @Test("Arbitrator prioritizes pinned > recently opened active > waiting approval > recent active")
    func arbitratorPriorityOrder() {
        let bgRunning = LiveActivityCandidate(deviceID: "d1", sessionID: "s1", phase: .running, updatedAtEpoch: 500, isForegroundObserved: false)
        let fgRunning = LiveActivityCandidate(deviceID: "d1", sessionID: "s2", phase: .running, updatedAtEpoch: 400, isForegroundObserved: true, lastOpenedAtEpoch: 450)
        let bgWaiting = LiveActivityCandidate(deviceID: "d2", sessionID: "s3", phase: .waitingApproval, updatedAtEpoch: 300, isForegroundObserved: false)

        // Recently opened active session is Compact primary; unopened waiting_approval takes row 2 (and triggers amber keyline).
        let withOpened = LiveActivityArbitrator.selectOrdered(from: [bgRunning, fgRunning, bgWaiting], pinnedKey: nil)
        #expect(withOpened.ordered.map(\.key) == ["d1:s2", "d2:s3", "d1:s1"])
        #expect(withOpened.totalActiveCount == 3)

        // When no recently opened session is active, waiting_approval becomes primary fallback.
        let fallbackNoOpened = LiveActivityArbitrator.selectOrdered(from: [bgRunning, bgWaiting], pinnedKey: nil)
        #expect(fallbackNoOpened.ordered.map(\.key) == ["d2:s3", "d1:s1"])

        // Manual pin beats everything as primary; waiting_approval still outranks plain running in remaining rows.
        let pinned = LiveActivityArbitrator.selectOrdered(from: [bgRunning, fgRunning, bgWaiting], pinnedKey: "d1:s1")
        #expect(pinned.ordered.map(\.key) == ["d1:s1", "d2:s3", "d1:s2"])

        // Between two recently opened active sessions, the more recently opened wins Compact primary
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
        #expect(selection.ordered.map(\.key) == ["d1:s1", "d2:s2", "d3:s3"])
        #expect(selection.totalActiveCount == 5)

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
        #expect(deduped.ordered[0].key == "plain-mac:p1")
        #expect(deduped.ordered[1].deviceID == "enc-mac")
        #expect(deduped.ordered[1].phase == .waitingApproval)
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
}
