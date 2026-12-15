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
        #expect(state.title == "加密设备 · Mac Studio")
        #expect(state.detail?.contains("secret") == false)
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

    @Test("Arbitrator prioritizes pinned > waiting_approval > foreground running > background running")
    func arbitratorPriorityOrder() {
        let bgRunning = LiveActivityCandidate(deviceID: "d1", sessionID: "s1", phase: .running, updatedAtEpoch: 500, isForegroundObserved: false)
        let fgRunning = LiveActivityCandidate(deviceID: "d1", sessionID: "s2", phase: .running, updatedAtEpoch: 400, isForegroundObserved: true)
        let bgWaiting = LiveActivityCandidate(deviceID: "d2", sessionID: "s3", phase: .waitingApproval, updatedAtEpoch: 300, isForegroundObserved: false)

        // Waiting approval beats foreground running
        #expect(LiveActivityArbitrator.selectPrimary(from: [bgRunning, fgRunning, bgWaiting], pinnedKey: nil)?.key == "d2:s3")
        // Manual pin beats everything
        #expect(LiveActivityArbitrator.selectPrimary(from: [bgRunning, fgRunning, bgWaiting], pinnedKey: "d1:s1")?.key == "d1:s1")
        // Foreground running beats newer background running
        #expect(LiveActivityArbitrator.selectPrimary(from: [bgRunning, fgRunning], pinnedKey: nil)?.key == "d1:s2")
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
}
