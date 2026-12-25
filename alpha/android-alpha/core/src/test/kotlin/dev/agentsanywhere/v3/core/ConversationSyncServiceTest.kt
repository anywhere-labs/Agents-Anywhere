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
        val accountScope = accountSession.rotateAccountScope("cloud:user-1")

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
}
