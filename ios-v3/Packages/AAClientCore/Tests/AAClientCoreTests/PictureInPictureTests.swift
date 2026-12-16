import CoreVideo
import Foundation
import Testing
@testable import AAClientCore

@Suite("Picture-in-Picture Unified Monitor List & Lifecycle Policy")
struct PictureInPictureTests {

    private func makeDevice(
        id: String,
        name: String,
        colorID: String? = "emerald",
        online: Bool = true,
        encrypted: Bool = false,
        shared: Bool = false
    ) -> PiPDeviceDescriptor {
        PiPDeviceDescriptor(
            id: id,
            name: name,
            colorID: colorID,
            isOnline: online,
            isEncrypted: encrypted,
            isShared: shared
        )
    }

    private func makeSession(
        id: String,
        title: String,
        agent: String = "claude",
        deviceID: String = "dev-1",
        state: String = "idle",
        unread: Bool = false,
        archived: Bool = false,
        hidden: Bool = false,
        lastActorRole: String? = nil,
        lastActorUserID: String? = nil,
        updatedAt: String
    ) -> MergedSessionItem {
        MergedSessionItem(
            id: id,
            title: title,
            agent: agent,
            deviceID: deviceID,
            cwd: "/repo",
            state: state,
            unread: unread,
            pinned: false,
            archived: archived,
            hidden: hidden,
            lastActorRole: lastActorRole,
            lastActorUserID: lastActorUserID,
            updatedAt: updatedAt
        )
    }

    @Test("Prioritizes waiting_approval > running > unread, merges observed conversation, and counts overflow")
    func buildsUnifiedPrioritizedAttentionList() {
        let devices = [
            makeDevice(id: "dev-1", name: "Mac Studio", colorID: "emerald", online: true),
            makeDevice(id: "dev-2", name: "Linux Box", colorID: "violet", online: true, encrypted: true),
        ]
        let sessions = [
            makeSession(id: "s-unread-old", title: "旧未读对话", agent: "codex", state: "idle", unread: true, updatedAt: "2026-12-16T10:00:00Z"),
            makeSession(id: "s-unread-new", title: "最新未读对话", agent: "antigravity", state: "idle", unread: true, updatedAt: "2026-12-16T12:00:00Z"),
            makeSession(id: "s-run-1", title: "后台重构任务", agent: "claude", state: "running", unread: false, updatedAt: "2026-12-16T11:30:00Z"),
            makeSession(id: "s-wait-1", title: "执行迁移脚本审批", agent: "dsh", deviceID: "dev-2", state: "waiting_approval", unread: true, updatedAt: "2026-12-16T11:00:00Z"),
            makeSession(id: "s-obs", title: "当前打开的对话", agent: "claude", state: "idle", unread: false, updatedAt: "2026-12-16T11:50:00Z"),
            makeSession(id: "s-hidden", title: "已隐藏运行中", agent: "claude", state: "running", hidden: true, updatedAt: "2026-12-16T13:00:00Z"),
        ]
        // Observed conversation just entered `running` locally before watch_sessions caught up.
        let observed = PiPObservedConversationInput(
            deviceID: "dev-1",
            sessionID: "s-obs",
            title: "当前打开的对话",
            agentID: "claude",
            agentLabel: "Claude Code",
            status: "running",
            hasPendingApproval: false,
            updatedAtEpoch: 1_800_000_000
        )

        let snap = PiPMonitorSnapshotBuilder.build(
            devices: devices,
            sessions: sessions,
            observedConversation: observed,
            notifySharedActivity: false,
            currentUserID: "user-me",
            isLanOnlyMode: false,
            maxVisibleRows: 4
        )

        #expect(snap.waitingApprovalCount == 1)
        #expect(snap.runningCount == 2)
        #expect(snap.unreadCount == 2)
        #expect(snap.totalAttentionCount == 5)
        #expect(snap.rows.count == 4)
        #expect(snap.overflowCount == 1)
        #expect(snap.onlineDeviceCount == 2)

        // Strict ordering: waitingApproval -> newest running (observed) -> older running -> newest unread
        #expect(snap.rows[0].sessionID == "s-wait-1")
        #expect(snap.rows[0].category == .waitingApproval)
        #expect(snap.rows[0].isEncrypted == true)
        #expect(snap.rows[1].sessionID == "s-obs")
        #expect(snap.rows[1].category == .running)
        #expect(snap.rows[2].sessionID == "s-run-1")
        #expect(snap.rows[2].category == .running)
        #expect(snap.rows[3].sessionID == "s-unread-new")
        #expect(snap.rows[3].category == .unread)

        // Primary restore target points to highest-priority session (waiting approval)
        #expect(snap.primaryTarget == PiPMonitorTarget(deviceID: "dev-2", sessionID: "s-wait-1"))
    }

    @Test("Falls back to recent idle conversations when no active or unread sessions exist")
    func fallsBackToRecentConversationsWhenAllIdle() {
        let devices = [makeDevice(id: "dev-1", name: "Mac", online: true)]
        let sessions = [
            makeSession(id: "s1", title: "任务 A", state: "idle", unread: false, updatedAt: "2026-12-16T08:00:00Z"),
            makeSession(id: "s2", title: "任务 B", state: "idle", unread: false, updatedAt: "2026-12-16T09:00:00Z"),
            makeSession(id: "s3", title: "任务 C", state: "idle", unread: false, updatedAt: "2026-12-16T10:00:00Z"),
            makeSession(id: "s4", title: "任务 D", state: "idle", unread: false, updatedAt: "2026-12-16T11:00:00Z"),
        ]

        let snap = PiPMonitorSnapshotBuilder.build(
            devices: devices,
            sessions: sessions,
            observedConversation: nil,
            notifySharedActivity: false,
            currentUserID: "u1",
            isLanOnlyMode: true
        )

        #expect(snap.totalAttentionCount == 0)
        #expect(snap.hasRunningWork == false)
        #expect(snap.overflowCount == 0)
        #expect(snap.rows.count == 3)
        #expect(snap.rows.map(\.sessionID) == ["s4", "s3", "s2"])
        #expect(snap.rows.allSatisfy { $0.category == .recent })
        #expect(snap.isLanOnlyMode == true)
    }

    @Test("Respects shared/collaborator notification filter when notifySharedActivity is off")
    func filtersSharedActivityWhenDisabled() {
        let devices = [
            makeDevice(id: "dev-own", name: "My Mac", online: true, shared: false),
            makeDevice(id: "dev-shared", name: "Team Mac", online: true, shared: true),
        ]
        let sessions = [
            makeSession(id: "s-shared", title: "共享设备任务", deviceID: "dev-shared", state: "running", updatedAt: "2026-12-16T12:00:00Z"),
            makeSession(id: "s-collab", title: "协作者在我电脑跑的任务", deviceID: "dev-own", state: "running", lastActorRole: "collaborator", lastActorUserID: "user-other", updatedAt: "2026-12-16T12:01:00Z"),
            makeSession(id: "s-mine", title: "我自己的任务", deviceID: "dev-own", state: "running", lastActorUserID: "user-me", updatedAt: "2026-12-16T11:59:00Z"),
        ]

        let filtered = PiPMonitorSnapshotBuilder.build(
            devices: devices,
            sessions: sessions,
            observedConversation: nil,
            notifySharedActivity: false,
            currentUserID: "user-me",
            isLanOnlyMode: false
        )
        #expect(filtered.runningCount == 1)
        #expect(filtered.rows.map(\.sessionID) == ["s-mine"])

        let unfiltered = PiPMonitorSnapshotBuilder.build(
            devices: devices,
            sessions: sessions,
            observedConversation: nil,
            notifySharedActivity: true,
            currentUserID: "user-me",
            isLanOnlyMode: false
        )
        #expect(unfiltered.runningCount == 3)
    }

    @Test("Lifecycle state machine enforces 2.5.4 compliance invariant and lock/unlock recovery")
    func lifecycleStateMachineInvariantsAndLockRecovery() {
        var sm = PiPLifecycleStateMachine(isFeatureEnabled: false)
        #expect(sm.shouldKeepBackgroundWatchersAlive == false)

        // Cannot keep alive while feature is disabled.
        sm.didStartPiP()
        #expect(sm.isPiPActive == false)
        #expect(sm.shouldKeepBackgroundWatchersAlive == false)

        // Enabling + starting PiP activates background keep-alive.
        sm.setFeatureEnabled(true)
        sm.didStartPiP()
        #expect(sm.shouldKeepBackgroundWatchersAlive == true)

        // Pausing playback from PiP button suspends background keep-alive.
        sm.setPlaybackPaused(true)
        #expect(sm.shouldKeepBackgroundWatchersAlive == false)
        sm.setPlaybackPaused(false)
        #expect(sm.shouldKeepBackgroundWatchersAlive == true)

        // Brief screen lock followed by unlock while PiP is still alive signals immediate frame resume.
        sm.didLockScreen()
        #expect(sm.wasInterruptedBySystem == true)
        let shouldResumeFrame = sm.didUnlockScreen()
        #expect(shouldResumeFrame == true)
        #expect(sm.wasInterruptedBySystem == false)
        #expect(sm.shouldKeepBackgroundWatchersAlive == true)

        // Longer lock where system tears down PiP marks system-interrupted stop and releases keep-alive immediately.
        sm.didLockScreen()
        sm.didStopPiP(restoredUserInterface: false)
        #expect(sm.isPiPActive == false)
        #expect(sm.shouldKeepBackgroundWatchersAlive == false)
        #expect(sm.stoppedDueToSystemInterruption == true)
        #expect(sm.consumeSystemInterruptionFlag() == true)
        #expect(sm.consumeSystemInterruptionFlag() == false)

        // Explicit user dismiss (`×`) while unlocked does NOT set system-interruption flag.
        _ = sm.didUnlockScreen()
        sm.didStartPiP()
        sm.didStopPiP(restoredUserInterface: false)
        #expect(sm.shouldKeepBackgroundWatchersAlive == false)
        #expect(sm.stoppedDueToSystemInterruption == false)

        // Disabling feature immediately clears active state.
        sm.didStartPiP()
        sm.setFeatureEnabled(false)
        #expect(sm.isPiPActive == false)
        #expect(sm.shouldKeepBackgroundWatchersAlive == false)
    }

    @Test("PiPStatusCardRenderer allocates IOSurface-backed 720x405 32BGRA buffers and renders dark/light/empty cards")
    func rendersPiPCardsAndIOSurfacePixelBuffers() throws {
        let devices = [
            makeDevice(id: "dev-1", name: "Mac Studio", colorID: "emerald", online: true),
            makeDevice(id: "dev-2", name: "Linux GPU", colorID: "violet", online: true, encrypted: true),
            makeDevice(id: "dev-3", name: "MateBook Pro", colorID: "blue", online: true),
        ]
        let sessions = [
            makeSession(id: "s-wait", title: "确认生产数据库迁移脚本", agent: "claude", deviceID: "dev-2", state: "waiting_approval", unread: true, updatedAt: "2026-12-16T12:10:00Z"),
            makeSession(id: "s-run-1", title: "iOS 画中画实时监看渲染优化与后台连接测试", agent: "antigravity", deviceID: "dev-1", state: "running", updatedAt: "2026-12-16T12:09:00Z"),
            makeSession(id: "s-run-2", title: "修复 Windows Pi 终端代理流式输出", agent: "codex", deviceID: "dev-3", state: "running", updatedAt: "2026-12-16T12:05:00Z"),
            makeSession(id: "s-unread-1", title: "整理本周发版更新日志与回归清单", agent: "dsh", deviceID: "dev-1", state: "idle", unread: true, updatedAt: "2026-12-16T11:55:00Z"),
            makeSession(id: "s-unread-2", title: "Android 表格横向滑动手势冲突排查", agent: "cursor", deviceID: "dev-3", state: "idle", unread: true, updatedAt: "2026-12-16T11:40:00Z"),
        ]
        let agentNames: [String: String] = [
            "claude": "Claude Code",
            "antigravity": "Antigravity",
            "codex": "Codex",
            "dsh": "DeepSeek Harness",
            "cursor": "Cursor",
        ]
        let busySnapshot = PiPMonitorSnapshotBuilder.build(
            devices: devices,
            sessions: sessions,
            observedConversation: nil,
            notifySharedActivity: false,
            currentUserID: "me",
            isLanOnlyMode: false,
            agentDisplayName: { agentNames[$0] ?? $0 }
        )

        let pool = try #require(PiPStatusCardRenderer.makePixelBufferPool())
        let pixelBuffer = try #require(
            PiPStatusCardRenderer.renderPixelBuffer(
                snapshot: busySnapshot,
                scheme: .dark,
                pulsePhase: 0,
                pool: pool
            )
        )
        #expect(CVPixelBufferGetWidth(pixelBuffer) == PiPStatusCardRenderer.width)
        #expect(CVPixelBufferGetHeight(pixelBuffer) == PiPStatusCardRenderer.height)
        #expect(CVPixelBufferGetPixelFormatType(pixelBuffer) == kCVPixelFormatType_32BGRA)
        #expect(CVPixelBufferGetIOSurface(pixelBuffer) != nil)

        let darkPNG = try #require(PiPStatusCardRenderer.renderPNGData(snapshot: busySnapshot, scheme: .dark, pulsePhase: 0))
        let lightPNG = try #require(PiPStatusCardRenderer.renderPNGData(snapshot: busySnapshot, scheme: .light, pulsePhase: 1))
        #expect(darkPNG.count > 2_000)
        #expect(lightPNG.count > 2_000)

        let emptySnapshot = PiPMonitorSnapshotBuilder.build(
            devices: [makeDevice(id: "dev-1", name: "Mac Studio", online: true)],
            sessions: [],
            observedConversation: nil,
            notifySharedActivity: false,
            currentUserID: "me",
            isLanOnlyMode: true
        )
        let emptyPNG = try #require(PiPStatusCardRenderer.renderPNGData(snapshot: emptySnapshot, scheme: .dark, pulsePhase: 0))
        #expect(emptyPNG.count > 1_000)

        if let dumpDir = ProcessInfo.processInfo.environment["AA_DUMP_PIP_PREVIEW_DIR"], !dumpDir.isEmpty {
            let dirURL = URL(fileURLWithPath: dumpDir, isDirectory: true)
            try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)
            try darkPNG.write(to: dirURL.appendingPathComponent("pip_card_busy_dark.png"))
            try lightPNG.write(to: dirURL.appendingPathComponent("pip_card_busy_light.png"))
            try emptyPNG.write(to: dirURL.appendingPathComponent("pip_card_empty_dark.png"))
        }
    }
}
