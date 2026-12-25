import AAClientCore
import Testing

@Suite("ConversationSyncPhase & ConversationSyncStateMachine")
struct ConversationSyncTests {
    @Test("Cold open stays silent until first snapshot, and recovers cleanly if initial connect fails")
    func coldOpenLifecycle() {
        var sm = ConversationSyncStateMachine()
        #expect(sm.phase == .live)
        #expect(!sm.phase.isVisibleBanner)

        // Normal cold open: stream opens -> stays .live so page loading skeleton leads.
        sm.handleStreamOpened(hasExistingSnapshot: false)
        #expect(sm.phase == .live)
        #expect(!sm.awaitingFreshSnapshot)
        let coldSnapSettled = sm.handleSnapshotReceived(loadState: "loading")
        let coldLoadSettled = sm.handleLoadStateEvent("ready")
        #expect(!coldSnapSettled)
        #expect(!coldLoadSettled)
        #expect(sm.phase == .live)

        // Cold open transport failure: enters .reconnecting -> stream opens -> .syncing(afterReconnect: true) -> .live.
        sm.handleTransportDropped(deviceOnline: true)
        #expect(sm.phase == .reconnecting)
        #expect(sm.phase.isVisibleBanner)
        #expect(sm.phase.showsRetryAction)
        #expect(sm.phase.bannerText == "连接已断开，正在重连…")

        sm.handleStreamOpened(hasExistingSnapshot: false)
        #expect(sm.phase == .syncing(afterReconnect: true))
        #expect(sm.phase.isVisibleBanner)
        #expect(!sm.phase.showsRetryAction)
        #expect(sm.phase.bannerText == "已重新连接，正在同步…")

        let recovered = sm.handleSnapshotReceived(loadState: "ready")
        #expect(recovered)
        #expect(sm.phase == .live)
        #expect(!sm.awaitingFreshSnapshot)
    }

    @Test("Warm reconnect holds syncing phase through snapshot arrival and loading hydration")
    func warmReconnectThroughLoadingHydration() {
        var sm = ConversationSyncStateMachine()

        // Tunnel drops on a loaded conversation.
        sm.handleTransportDropped(deviceOnline: true)
        #expect(sm.phase == .reconnecting)

        // Stream opens: must NOT dismiss yet — morphs into post-reconnect syncing.
        sm.handleStreamOpened(hasExistingSnapshot: true)
        #expect(sm.phase == .syncing(afterReconnect: true))
        #expect(sm.awaitingFreshSnapshot)

        // Initial snapshot arrives while remote adapter is still hydrating turns.
        let snapLoadingSettled = sm.handleSnapshotReceived(loadState: "loading")
        #expect(!snapLoadingSettled)
        #expect(sm.phase == .syncing(afterReconnect: true))
        #expect(sm.awaitingFreshSnapshot)

        // Intermediate loading load_upsert keeps syncing visible.
        let intermediateLoadingSettled = sm.handleLoadStateEvent("loading")
        #expect(!intermediateLoadingSettled)
        #expect(sm.phase == .syncing(afterReconnect: true))

        // Ready load_upsert settles sync and dismisses banner.
        let readySettled = sm.handleLoadStateEvent("ready")
        #expect(readySettled)
        #expect(sm.phase == .live)
        #expect(!sm.awaitingFreshSnapshot)
    }

    @Test("Foreground resume shows immediate syncing when socket is still open, and escalates to reconnecting if pruned")
    func foregroundResumePaths() {
        var sm = ConversationSyncStateMachine()

        // Cold conversation (no snapshot yet): foreground resume is a no-op.
        sm.beginForegroundResume(hasExistingSnapshot: false, streamAlive: true)
        #expect(sm.phase == .live)

        // Warm conversation returning with live socket: immediate syncing pill.
        sm.beginForegroundResume(hasExistingSnapshot: true, streamAlive: true)
        #expect(sm.phase == .syncing(afterReconnect: false))
        #expect(sm.phase.bannerText == "正在同步最新内容…")
        #expect(!sm.phase.showsRetryAction)

        // If health probe discovers half-open tunnel was pruned, escalate to reconnecting.
        sm.beginForegroundResume(hasExistingSnapshot: true, streamAlive: false)
        #expect(sm.phase == .reconnecting)
        #expect(sm.phase.showsRetryAction)

        // Stream re-opens -> post-reconnect syncing -> fresh snapshot (nil load state for legacy adapters) settles.
        sm.handleStreamOpened(hasExistingSnapshot: true)
        #expect(sm.phase == .syncing(afterReconnect: true))
        let legacySettled = sm.handleSnapshotReceived(loadState: nil)
        #expect(legacySettled)
        #expect(sm.phase == .live)
    }

    @Test("Proactive warm stream reopen keeps syncing until snapshot settles, and drops mid-sync cleanly")
    func warmResyncAndDropMidSync() {
        var sm = ConversationSyncStateMachine()

        // Stream reopens on a warm conversation without prior error.
        sm.handleStreamOpened(hasExistingSnapshot: true)
        #expect(sm.phase == .syncing(afterReconnect: false))

        // Transport drops again before snapshot arrives -> back to reconnecting.
        sm.handleTransportDropped(deviceOnline: true)
        #expect(sm.phase == .reconnecting)

        // Device goes offline -> clear syncing/reconnecting banner so offline banner takes over.
        sm.handleTransportDropped(deviceOnline: false)
        #expect(sm.phase == .live)
    }

    @Test("Manual retry and terminal reset behave predictably")
    func manualRetryAndReset() {
        var sm = ConversationSyncStateMachine()

        sm.beginManualReconnect(hasExistingSnapshot: true)
        #expect(sm.phase == .reconnecting)
        #expect(sm.awaitingFreshSnapshot)

        sm.resetToLive()
        #expect(sm.phase == .live)
        #expect(!sm.awaitingFreshSnapshot)
    }
}
