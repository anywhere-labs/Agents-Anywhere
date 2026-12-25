package dev.agentsanywhere.v3.core

import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.services.FakeClockService
import dev.agentsanywhere.v3.core.services.InMemorySecretStoreService
import dev.agentsanywhere.v3.core.services.MockHttpService
import dev.agentsanywhere.v3.core.services.mountPeripheralServices
import dev.agentsanywhere.v3.core.sync.ConversationSyncPhase
import dev.agentsanywhere.v3.core.sync.ConversationSyncService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * 0ms deterministic unit tests for Layer 4 [ConversationSyncService]
 * (1:1 mirror of iOS `ConversationSyncServiceTests.swift`).
 */
class ConversationSyncServiceTest {

    private suspend fun awaitCondition(timeoutMs: Long = 3_000L, predicate: () -> Boolean) {
        withTimeout(timeoutMs) {
            while (!predicate()) {
                yield()
            }
        }
    }

    @Test
    fun `1 openConversation switch atomically disposes previous scope cancels child slots and resets phase`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val conversationSync = ConversationSyncService(appScope, accountSession, fakeClock)
        accountSession.rotateAccountScope("cloud:user-1")

        val h1 = assertNotNull(conversationSync.openConversation("dev-1", "s-1"))
        assertSame(h1, conversationSync.currentConversation)
        assertEquals(ConversationSyncPhase.Live, conversationSync.currentPhase)

        conversationSync.beginManualReconnect(hasExistingSnapshot = true)
        assertEquals(ConversationSyncPhase.Reconnecting, conversationSync.currentPhase)
        assertTrue(conversationSync.awaitingFreshSnapshot)

        val watchCancelled = CompletableDeferred<Unit>()
        h1.watchSlot.replace(h1.scope, "watch") { scope ->
            try {
                fakeClock.sleep(60_000L, scope = scope)
            } catch (e: CancellationException) {
                watchCancelled.complete(Unit)
                throw e
            }
        }
        awaitCondition { fakeClock.pendingSleepCount == 1 }

        // Switching to (dev-1, s-2) atomically tears down h1 and resets state machine to Live.
        val h2 = assertNotNull(conversationSync.openConversation("dev-1", "s-2"))
        withTimeout(3_000L) { watchCancelled.await() }
        awaitCondition { fakeClock.pendingSleepCount == 0 }

        assertTrue(h1.scope.isDisposed)
        assertFalse(h1.isLive)
        assertEquals(0, h1.scope.abortListenerCountForTest)
        assertSame(h2, conversationSync.currentConversation)
        assertEquals("s-2", h2.sessionId)
        assertEquals(ConversationSyncPhase.Live, conversationSync.currentPhase)
        assertFalse(conversationSync.awaitingFreshSnapshot)

        appScope.dispose()
        assertTrue(h2.scope.isDisposed)
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `2 scheduleSyncClear fires at 50ms via FakeClock and cancels cleanly on reconnect or transport drop`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val conversationSync = ConversationSyncService(appScope, accountSession, fakeClock)
        accountSession.rotateAccountScope("cloud:user-1")
        assertNotNull(conversationSync.openConversation("dev-1", "s-1"))

        val clearCount = AtomicInteger(0)
        assertNotNull(
            conversationSync.scheduleSyncClear(delayMs = 50L) {
                clearCount.incrementAndGet()
            },
        )
        awaitCondition { fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(49L)
        yield()
        assertEquals(0, clearCount.get())

        fakeClock.advanceBy(1L)
        awaitCondition { clearCount.get() == 1 }
        assertEquals(0, fakeClock.pendingSleepCount)

        // Mid-delay beginManualReconnect cancels pending sync-clear so it never fires late.
        assertNotNull(
            conversationSync.scheduleSyncClear(delayMs = 50L) {
                clearCount.incrementAndGet()
            },
        )
        awaitCondition { fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(25L)
        assertEquals(ConversationSyncPhase.Reconnecting, conversationSync.beginManualReconnect(hasExistingSnapshot = true))
        awaitCondition { fakeClock.pendingSleepCount == 0 }
        fakeClock.advanceBy(100L)
        yield()
        assertEquals(1, clearCount.get())

        // Mid-delay handleTransportDropped also cancels pending sync-clear so it never fires late.
        assertNotNull(
            conversationSync.scheduleSyncClear(delayMs = 50L) {
                clearCount.incrementAndGet()
            },
        )
        awaitCondition { fakeClock.pendingSleepCount == 1 }
        fakeClock.advanceBy(25L)
        assertEquals(ConversationSyncPhase.Reconnecting, conversationSync.handleTransportDropped(deviceOnline = true))
        awaitCondition { fakeClock.pendingSleepCount == 0 }
        fakeClock.advanceBy(100L)
        yield()
        assertEquals(1, clearCount.get())

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `3 accountScope rotation cascades active conversation teardown with zero abort listener leaks`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val conversationSync = ConversationSyncService(appScope, accountSession, fakeClock)
        val accountScope = assertNotNull(accountSession.rotateAccountScope("cloud:user-1"))

        val handle = assertNotNull(conversationSync.openConversation("dev-1", "s-1"))
        val clearFired = AtomicInteger(0)
        val watchCancelled = CompletableDeferred<Unit>()
        val todoCancelled = CompletableDeferred<Unit>()

        conversationSync.scheduleSyncClear(delayMs = 50L) { clearFired.incrementAndGet() }
        handle.watchSlot.replace(handle.scope, "watch") { scope ->
            try {
                fakeClock.sleep(60_000L, scope = scope)
            } catch (e: CancellationException) {
                watchCancelled.complete(Unit)
                throw e
            }
        }
        handle.todoWatchSlot.replace(handle.scope, "todo") { scope ->
            try {
                fakeClock.sleep(60_000L, scope = scope)
            } catch (e: CancellationException) {
                todoCancelled.complete(Unit)
                throw e
            }
        }
        awaitCondition { fakeClock.pendingSleepCount == 3 }

        accountSession.rotateAccountScope("signed_out")
        withTimeout(3_000L) {
            watchCancelled.await()
            todoCancelled.await()
        }
        awaitCondition { fakeClock.pendingSleepCount == 0 }
        fakeClock.advanceBy(1_000L)
        yield()

        assertEquals(0, clearFired.get())
        assertTrue(handle.scope.isDisposed)
        assertNull(conversationSync.currentConversation)
        assertEquals(ConversationSyncPhase.Live, conversationSync.currentPhase)
        assertEquals(0, handle.scope.abortListenerCountForTest)
        assertEquals(0, accountScope.abortListenerCountForTest)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `4 multi-window concurrency isolates switches protects ifMatching close and cascades all windows on account rotation`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val conversationSync = ConversationSyncService(appScope, accountSession, fakeClock)
        val accountScope = assertNotNull(accountSession.rotateAccountScope("cloud:user-1"))

        val primaryA = assertNotNull(conversationSync.openConversation("dev-1", "s-A", windowId = "primary"))
        val secondaryB = assertNotNull(conversationSync.openConversation("dev-2", "s-B", windowId = "window-2"))
        val sheetC = assertNotNull(conversationSync.openConversation("dev-3", "s-C", windowId = "sheet:sub"))
        assertEquals(setOf("primary", "window-2", "sheet:sub"), conversationSync.activeWindowIds)
        assertEquals(3, conversationSync.activeConversationCount)

        val primaryACancelled = CompletableDeferred<Unit>()
        val secondaryBCancelled = CompletableDeferred<Unit>()
        val sheetCCancelled = CompletableDeferred<Unit>()
        primaryA.watchSlot.replace(primaryA.scope, "watch") { scope ->
            try { fakeClock.sleep(60_000L, scope = scope) } catch (e: CancellationException) {
                primaryACancelled.complete(Unit); throw e
            }
        }
        secondaryB.watchSlot.replace(secondaryB.scope, "watch") { scope ->
            try { fakeClock.sleep(60_000L, scope = scope) } catch (e: CancellationException) {
                secondaryBCancelled.complete(Unit); throw e
            }
        }
        sheetC.watchSlot.replace(sheetC.scope, "watch") { scope ->
            try { fakeClock.sleep(60_000L, scope = scope) } catch (e: CancellationException) {
                sheetCCancelled.complete(Unit); throw e
            }
        }
        awaitCondition { fakeClock.pendingSleepCount == 3 }

        // Switching primary A -> A2 disposes ONLY primaryA; window-2 & sheet:sub remain live untouched.
        val primaryA2 = assertNotNull(conversationSync.openConversation("dev-1", "s-A2", windowId = "primary"))
        withTimeout(3_000L) { primaryACancelled.await() }
        awaitCondition { fakeClock.pendingSleepCount == 2 }
        assertTrue(primaryA.scope.isDisposed)
        assertTrue(primaryA2.isLive)
        assertTrue(secondaryB.isLive)
        assertTrue(sheetC.isLive)
        assertFalse(secondaryBCancelled.isCompleted)
        assertFalse(sheetCCancelled.isCompleted)

        // Stale closeConversation(ifMatching = primaryA) MUST NOT close primaryA2!
        conversationSync.closeConversation(windowId = "primary", ifMatching = primaryA)
        assertSame(primaryA2, conversationSync.conversation("primary"))
        assertTrue(primaryA2.isLive)

        // Independent phase state per window.
        assertEquals(ConversationSyncPhase.Reconnecting, primaryA2.beginManualReconnect(hasExistingSnapshot = true))
        assertEquals(ConversationSyncPhase.Live, secondaryB.currentPhase)

        // Rotating accountScope cascades teardown across ALL open windows with zero abort leaks.
        accountSession.rotateAccountScope("cloud:user-2")
        withTimeout(3_000L) {
            secondaryBCancelled.await()
            sheetCCancelled.await()
        }
        awaitCondition { fakeClock.pendingSleepCount == 0 }
        assertTrue(primaryA2.scope.isDisposed)
        assertTrue(secondaryB.scope.isDisposed)
        assertTrue(sheetC.scope.isDisposed)
        assertEquals(0, conversationSync.activeConversationCount)
        assertEquals(0, primaryA2.scope.abortListenerCountForTest)
        assertEquals(0, secondaryB.scope.abortListenerCountForTest)
        assertEquals(0, sheetC.scope.abortListenerCountForTest)
        assertEquals(0, accountScope.abortListenerCountForTest)

        appScope.dispose()
        assertEquals(0, appScope.abortListenerCountForTest)
    }

    @Test
    fun `5 disposed parent refuses openConversation with zero orphans and late handle callbacks are deterministic no-ops`() = runBlocking {
        val appScope = Scope.root("app")
        val fakeClock = FakeClockService()
        mountPeripheralServices(appScope, MockHttpService(), InMemorySecretStoreService(), fakeClock)

        val accountSession = AccountSessionService.fromScope(appScope)
        val conversationSync = ConversationSyncService(appScope, accountSession, fakeClock)
        val accountScope = assertNotNull(accountSession.rotateAccountScope("cloud:user-1"))

        val handle = assertNotNull(conversationSync.openConversation("dev-1", "s-1"))
        handle.beginManualReconnect(hasExistingSnapshot = true)
        handle.handleStreamOpened(hasExistingSnapshot = true)

        // Dispose accountScope directly -> handle is disposed; late callbacks MUST be strict no-ops.
        accountScope.dispose()
        assertTrue(handle.scope.isDisposed)
        assertFalse(handle.isLive)
        assertEquals(ConversationSyncPhase.Live, handle.currentPhase)
        assertFalse(handle.awaitingFreshSnapshot)
        assertFalse(handle.handleSnapshotReceived(loadState = "ready"))
        assertFalse(handle.handleLoadStateEvent("ready"))
        assertEquals(ConversationSyncPhase.Live, handle.beginManualReconnect(hasExistingSnapshot = true))
        assertEquals(ConversationSyncPhase.Live, handle.handleTransportDropped(deviceOnline = true))
        val lateClearFired = AtomicInteger(0)
        assertNull(handle.scheduleSyncClear(delayMs = 50L) { lateClearFired.incrementAndGet() })
        assertEquals(0, fakeClock.pendingSleepCount)
        fakeClock.advanceBy(200L)
        yield()
        assertEquals(0, lateClearFired.get())

        // Opening a conversation while accountScope is disposed MUST return null (never mint Scope.root!).
        assertNull(conversationSync.openConversation("dev-1", "s-orphan"))
        assertEquals(0, conversationSync.activeConversationCount)

        // Disposing appScope also refuses openConversation cleanly.
        appScope.dispose()
        assertNull(conversationSync.openConversation("dev-1", "s-orphan-2"))
        assertEquals(0, appScope.abortListenerCountForTest)
    }
}
