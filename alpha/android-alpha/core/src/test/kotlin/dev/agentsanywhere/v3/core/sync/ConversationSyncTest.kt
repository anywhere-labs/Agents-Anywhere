package dev.agentsanywhere.v3.core.sync

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * 1:1 port of `ios-v3/Packages/AAClientCore/Tests/AAClientCoreTests/ConversationSyncTests.swift`.
 */
class ConversationSyncTest {
    @Test
    fun coldOpenLifecycle() {
        val sm = ConversationSyncStateMachine()
        assertEquals(ConversationSyncPhase.Live, sm.phase)
        assertFalse(sm.phase.isVisibleBanner)

        // Normal cold open: stream opens -> stays Live so page loading skeleton leads.
        sm.handleStreamOpened(hasExistingSnapshot = false)
        assertEquals(ConversationSyncPhase.Live, sm.phase)
        assertFalse(sm.awaitingFreshSnapshot)
        val coldSnapSettled = sm.handleSnapshotReceived(loadState = "loading")
        val coldLoadSettled = sm.handleLoadStateEvent("ready")
        assertFalse(coldSnapSettled)
        assertFalse(coldLoadSettled)
        assertEquals(ConversationSyncPhase.Live, sm.phase)

        // Cold open transport failure: enters Reconnecting -> stream opens -> Syncing(true) -> Live.
        sm.handleTransportDropped(deviceOnline = true)
        assertEquals(ConversationSyncPhase.Reconnecting, sm.phase)
        assertTrue(sm.phase.isVisibleBanner)
        assertTrue(sm.phase.showsRetryAction)
        assertEquals("连接已断开，正在重连…", sm.phase.bannerText)

        sm.handleStreamOpened(hasExistingSnapshot = false)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), sm.phase)
        assertTrue(sm.phase.isVisibleBanner)
        assertFalse(sm.phase.showsRetryAction)
        assertEquals("已重新连接，正在同步…", sm.phase.bannerText)

        val recovered = sm.handleSnapshotReceived(loadState = "ready")
        assertTrue(recovered)
        assertEquals(ConversationSyncPhase.Live, sm.phase)
        assertFalse(sm.awaitingFreshSnapshot)
    }

    @Test
    fun warmReconnectThroughLoadingHydration() {
        val sm = ConversationSyncStateMachine()

        // Tunnel drops on a loaded conversation.
        sm.handleTransportDropped(deviceOnline = true)
        assertEquals(ConversationSyncPhase.Reconnecting, sm.phase)

        // Stream opens: must NOT dismiss yet — morphs into post-reconnect syncing.
        sm.handleStreamOpened(hasExistingSnapshot = true)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), sm.phase)
        assertTrue(sm.awaitingFreshSnapshot)

        // Initial snapshot arrives while remote adapter is still hydrating turns.
        val snapLoadingSettled = sm.handleSnapshotReceived(loadState = "loading")
        assertFalse(snapLoadingSettled)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), sm.phase)
        assertTrue(sm.awaitingFreshSnapshot)

        // Intermediate loading load_upsert keeps syncing visible.
        val intermediateLoadingSettled = sm.handleLoadStateEvent("loading")
        assertFalse(intermediateLoadingSettled)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), sm.phase)

        // Ready load_upsert settles sync and dismisses banner.
        val readySettled = sm.handleLoadStateEvent("ready")
        assertTrue(readySettled)
        assertEquals(ConversationSyncPhase.Live, sm.phase)
        assertFalse(sm.awaitingFreshSnapshot)
    }

    @Test
    fun foregroundResumePaths() {
        val sm = ConversationSyncStateMachine()

        // Cold conversation (no snapshot yet): foreground resume is a no-op.
        sm.beginForegroundResume(hasExistingSnapshot = false, streamAlive = true)
        assertEquals(ConversationSyncPhase.Live, sm.phase)

        // Warm conversation returning with live socket: immediate syncing pill.
        sm.beginForegroundResume(hasExistingSnapshot = true, streamAlive = true)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = false), sm.phase)
        assertEquals("正在同步最新内容…", sm.phase.bannerText)
        assertFalse(sm.phase.showsRetryAction)

        // If health probe discovers half-open tunnel was pruned, escalate to reconnecting.
        sm.beginForegroundResume(hasExistingSnapshot = true, streamAlive = false)
        assertEquals(ConversationSyncPhase.Reconnecting, sm.phase)
        assertTrue(sm.phase.showsRetryAction)

        // Stream re-opens -> post-reconnect syncing -> fresh snapshot (null load state for legacy adapters) settles.
        sm.handleStreamOpened(hasExistingSnapshot = true)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = true), sm.phase)
        val legacySettled = sm.handleSnapshotReceived(loadState = null)
        assertTrue(legacySettled)
        assertEquals(ConversationSyncPhase.Live, sm.phase)
    }

    @Test
    fun warmResyncAndDropMidSync() {
        val sm = ConversationSyncStateMachine()

        // Stream reopens on a warm conversation without prior error.
        sm.handleStreamOpened(hasExistingSnapshot = true)
        assertEquals(ConversationSyncPhase.Syncing(afterReconnect = false), sm.phase)

        // Transport drops again before snapshot arrives -> back to reconnecting.
        sm.handleTransportDropped(deviceOnline = true)
        assertEquals(ConversationSyncPhase.Reconnecting, sm.phase)

        // Device goes offline -> clear syncing/reconnecting banner so offline banner takes over.
        sm.handleTransportDropped(deviceOnline = false)
        assertEquals(ConversationSyncPhase.Live, sm.phase)
    }

    @Test
    fun manualRetryAndReset() {
        val sm = ConversationSyncStateMachine()

        sm.beginManualReconnect(hasExistingSnapshot = true)
        assertEquals(ConversationSyncPhase.Reconnecting, sm.phase)
        assertTrue(sm.awaitingFreshSnapshot)

        sm.resetToLive()
        assertEquals(ConversationSyncPhase.Live, sm.phase)
        assertFalse(sm.awaitingFreshSnapshot)
    }
}
