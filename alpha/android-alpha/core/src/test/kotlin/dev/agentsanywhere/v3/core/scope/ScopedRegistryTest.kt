package dev.agentsanywhere.v3.core.scope

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import java.util.Collections
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class ScopedRegistryTest {
    private suspend fun suspendUntilCancelled(
        started: CompletableDeferred<Unit>,
        cancelled: CompletableDeferred<Unit>,
    ) {
        started.complete(Unit)
        try {
            CompletableDeferred<Unit>().await()
        } catch (e: CancellationException) {
            cancelled.complete(Unit)
            throw e
        }
    }

    @Test
    fun `1 ScopedTaskSlot replace atomically cancels prior task before or while starting replacement`() = runBlocking {
        val parent = Scope.root("account")
        val slot = ScopedTaskSlot()

        val firstStarted = CompletableDeferred<Unit>()
        val firstCancelled = CompletableDeferred<Unit>()
        val secondStarted = CompletableDeferred<Unit>()
        val secondRelease = CompletableDeferred<Unit>()
        val secondFinished = CompletableDeferred<Unit>()

        val firstScope = slot.replace(parent, "devices-watch") {
            suspendUntilCancelled(firstStarted, firstCancelled)
        }
        assertNotNull(firstScope)
        assertTrue(slot.isActive)
        firstStarted.await()

        val secondScope = slot.replace(parent, "devices-watch") {
            secondStarted.complete(Unit)
            secondRelease.await()
            secondFinished.complete(Unit)
        }
        assertNotNull(secondScope)
        assertTrue(firstScope.isDisposed)
        firstCancelled.await()
        secondStarted.await()
        assertSame(secondScope, slot.currentScope)

        secondRelease.complete(Unit)
        secondFinished.await()
        secondScope.dispose()
        assertFalse(slot.isActive)

        parent.dispose()
    }

    @Test
    fun `2 ScopedTaskSlot auto-detaches when parent scope disposes`() = runBlocking {
        val parent = Scope.root("account")
        val slot = ScopedTaskSlot()
        val started = CompletableDeferred<Unit>()
        val cancelled = CompletableDeferred<Unit>()

        val child = slot.replace(parent, "sync") {
            suspendUntilCancelled(started, cancelled)
        }
        assertNotNull(child)
        started.await()
        assertTrue(slot.isActive)

        parent.disposeAsync()
        // Synchronous auto-detachment via onAbort before async teardown completes:
        assertFalse(slot.isActive)
        assertNull(slot.currentScope)

        parent.dispose()
        cancelled.await()
        assertTrue(child.isDisposed)
    }

    @Test
    fun `3 ScopedTaskSlot replaceScope fallbackToRoot handles already-disposed parent cleanly`() = runBlocking {
        val disposedParent = Scope.root("old-account")
        disposedParent.dispose()

        val slot = ScopedTaskSlot()
        assertNull(slot.replaceScope(disposedParent, "no-fallback", fallbackToRoot = false))
        assertFalse(slot.isActive)

        val fallback = slot.replaceScope(disposedParent, "with-fallback", fallbackToRoot = true)
        assertNotNull(fallback)
        assertNull(fallback.parent)
        assertTrue(slot.isActive)

        slot.clear()
        assertTrue(fallback.isDisposed)
        assertFalse(slot.isActive)
    }

    @Test
    fun `4 ScopedKeyedRegistry getOrCreate deduplicates live keys, recreates after disposal, and reforks on parent rotation`() = runBlocking {
        val appScope = Scope.root("app")
        val accountA = appScope.fork("account:A")
        val registry = ScopedKeyedRegistry<String>()

        val first = registry.getOrCreate("dev-1", accountA, "device:dev-1")
        assertNotNull(first)
        assertTrue(first.second)

        val second = registry.getOrCreate("dev-1", accountA, "device:dev-1")
        assertNotNull(second)
        assertFalse(second.second)
        assertSame(first.first, second.first)

        // After manual disposal, getOrCreate creates a fresh live scope.
        registry.dispose("dev-1")
        assertTrue(first.first.isDisposed)
        assertFalse("dev-1" in registry)

        val recreated = registry.getOrCreate("dev-1", accountA, "device:dev-1")
        assertNotNull(recreated)
        assertTrue(recreated.second)
        assertTrue(recreated.first !== first.first)

        // When parent rotates to accountB, getOrCreate reforks under accountB and disposes old scope.
        val accountB = appScope.fork("account:B")
        val rotated = registry.getOrCreate("dev-1", accountB, "device:dev-1")
        assertNotNull(rotated)
        assertTrue(rotated.second)
        assertSame(accountB, rotated.first.parent)
        assertTrue(recreated.first.isDisposed)

        appScope.dispose()
        assertEquals(0, registry.count)
    }

    @Test
    fun `5 ScopedKeyedRegistry prune disposes only dropped keys while preserving retained keys`() = runBlocking {
        val account = Scope.root("account")
        val registry = ScopedKeyedRegistry<String>()

        val d1Started = CompletableDeferred<Unit>()
        val d1Cancelled = CompletableDeferred<Unit>()
        val d2Started = CompletableDeferred<Unit>()
        val d2Cancelled = CompletableDeferred<Unit>()

        val d1 = registry.launch("dev-1", account, "device:dev-1") {
            suspendUntilCancelled(d1Started, d1Cancelled)
        }
        val d2 = registry.launch("dev-2", account, "device:dev-2") {
            suspendUntilCancelled(d2Started, d2Cancelled)
        }
        assertNotNull(d1)
        assertNotNull(d2)
        d1Started.await()
        d2Started.await()
        assertEquals(setOf("dev-1", "dev-2"), registry.activeKeys)

        registry.prune(setOf("dev-1"))
        d2Cancelled.await()
        assertTrue(d2.isDisposed)
        assertFalse(d1.isDisposed)
        assertEquals(setOf("dev-1"), registry.activeKeys)

        account.dispose()
        d1Cancelled.await()
        assertEquals(0, registry.count)
    }

    @Test
    fun `6 Terminal-style ScopedKeyedRegistry runs duplex teardown effects on replace, detach, and accountScope cascade`() = runBlocking {
        val appScope = Scope.root("app")
        val accountScope = appScope.fork("account:alice")
        val bridgeScope = accountScope.fork("bridge-main")
        val terminalScopes = ScopedKeyedRegistry<String>()
        val closedDuplexes = Collections.synchronizedList(mutableListOf<String>())

        data class FakeTerminal(
            val started: CompletableDeferred<Unit>,
            val cancelled: CompletableDeferred<Unit>,
            val closed: CompletableDeferred<Unit>,
        )

        fun attachFakeTerminal(id: String, label: String): FakeTerminal {
            val started = CompletableDeferred<Unit>()
            val cancelled = CompletableDeferred<Unit>()
            val closed = CompletableDeferred<Unit>()
            val termScope = requireNotNull(terminalScopes.replace(id, bridgeScope, "terminal:$id"))
            termScope.effect {
                closedDuplexes.add(label)
                closed.complete(Unit)
            }
            termScope.launch {
                suspendUntilCancelled(started, cancelled)
            }
            return FakeTerminal(started, cancelled, closed)
        }

        val t1Old = attachFakeTerminal("t1", "t1-old")
        val t2 = attachFakeTerminal("t2", "t2")
        t1Old.started.await()
        t2.started.await()

        // Same-key replace cancels old t1 & runs old duplex effect; t2 stays live.
        val t1New = attachFakeTerminal("t1", "t1-new")
        t1Old.cancelled.await()
        t1Old.closed.await()
        t1New.started.await()
        assertEquals(listOf("t1-old"), closedDuplexes.toList())
        assertEquals(setOf("t1", "t2"), terminalScopes.activeKeys)

        // Single-key detach tears down t2 only.
        terminalScopes.dispose("t2")
        t2.cancelled.await()
        t2.closed.await()
        assertEquals(listOf("t1-old", "t2"), closedDuplexes.toList())
        assertEquals(setOf("t1"), terminalScopes.activeKeys)

        // Add t3 and dispose parent accountScope: cascades bridgeScope -> all remaining terminals.
        val t3 = attachFakeTerminal("t3", "t3")
        t3.started.await()

        accountScope.dispose()
        t1New.cancelled.await()
        t1New.closed.await()
        t3.cancelled.await()
        t3.closed.await()

        assertEquals(setOf("t1-old", "t2", "t1-new", "t3"), closedDuplexes.toSet())
        assertEquals(0, terminalScopes.count)
        appScope.dispose()
    }

    @Test
    fun `7 accountScope disposal cascades account-owned slots while keeping appScope-owned slots live`() = runBlocking {
        val appScope = Scope.root("app")
        val accountScope = appScope.fork("account:alice")
        val conversationScope = accountScope.fork("conversation:dev-1/sess-1")
        val liveUpdateScope = appScope.fork("live-updates")

        val watchSlot = ScopedTaskSlot()
        val transitionSlot = ScopedTaskSlot()

        val watchStarted = CompletableDeferred<Unit>()
        val watchCancelled = CompletableDeferred<Unit>()
        val transitionStarted = CompletableDeferred<Unit>()
        val transitionCancelled = CompletableDeferred<Unit>()

        watchSlot.replace(conversationScope, "watch") {
            suspendUntilCancelled(watchStarted, watchCancelled)
        }
        transitionSlot.replace(liveUpdateScope, "transitions") {
            suspendUntilCancelled(transitionStarted, transitionCancelled)
        }

        watchStarted.await()
        transitionStarted.await()

        accountScope.dispose()
        watchCancelled.await()
        assertTrue(conversationScope.isDisposed)
        assertFalse(watchSlot.isActive)
        assertTrue(liveUpdateScope.isLive)
        assertTrue(transitionSlot.isActive)

        appScope.dispose()
        transitionCancelled.await()
        assertTrue(liveUpdateScope.isDisposed)
        assertFalse(transitionSlot.isActive)
    }

    @Test
    fun `8 ScopedTaskSlot finish flips isActive synchronously inside operation so replacement succeeds without clobber`() = runBlocking {
        val parent = Scope.root("coordinator")
        val slot = ScopedTaskSlot()

        val firstFinishedSync = CompletableDeferred<Unit>()
        val allowOldExit = CompletableDeferred<Unit>()
        val oldExited = CompletableDeferred<Unit>()
        val secondStarted = CompletableDeferred<Unit>()
        val secondRelease = CompletableDeferred<Unit>()
        val secondDone = CompletableDeferred<Unit>()

        val firstScope = slot.replace(parent, "transition-1") { slotScope ->
            slot.finish(slotScope)
            assertFalse(slot.isActive)
            firstFinishedSync.complete(Unit)
            // Park inside NonCancellable until replacement is active so outer `finishIfMatching(firstScope)` runs afterward.
            kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                allowOldExit.await()
                oldExited.complete(Unit)
            }
        }
        assertNotNull(firstScope)
        firstFinishedSync.await()
        assertFalse(slot.isActive)
        assertTrue(firstScope.isDisposed)

        val secondScope = slot.replace(parent, "transition-2") { slotScope ->
            try {
                secondStarted.complete(Unit)
                secondRelease.await()
            } finally {
                slot.finish(slotScope)
                secondDone.complete(Unit)
            }
        }
        assertNotNull(secondScope)
        secondStarted.await()
        assertTrue(slot.isActive)
        assertSame(secondScope, slot.currentScope)

        // Release old coroutine so its trailing outer `finishIfMatching(firstScope)` runs now.
        allowOldExit.complete(Unit)
        oldExited.await()
        firstScope.dispose()

        // Replacement scope must stay completely live and active!
        assertTrue(slot.isActive)
        assertSame(secondScope, slot.currentScope)
        assertTrue(secondScope.isLive)

        secondRelease.complete(Unit)
        secondDone.await()
        assertFalse(slot.isActive)

        parent.dispose()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `9 ScopedKeyedRegistry finish flips key synchronously without clobbering same-key replacement`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val parent = Scope.root("account", dispatcher = dispatcher)
        val registry = ScopedKeyedRegistry<String>()

        val firstFinished = CompletableDeferred<Unit>()
        val allowOldExit = CompletableDeferred<Unit>()
        val oldExited = CompletableDeferred<Unit>()
        val secondRan = AtomicInteger(0)

        val firstScope = registry.launch("dev-1", parent, "device:dev-1") { slotScope ->
            registry.finish("dev-1", slotScope)
            assertFalse("dev-1" in registry)
            firstFinished.complete(Unit)
            kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                allowOldExit.await()
                oldExited.complete(Unit)
            }
        }
        assertNotNull(firstScope)
        advanceUntilIdle()
        firstFinished.await()
        assertFalse("dev-1" in registry)

        val secondRelease = CompletableDeferred<Unit>()
        val secondScope = registry.launch("dev-1", parent, "device:dev-1") { slotScope ->
            secondRan.incrementAndGet()
            try {
                secondRelease.await()
            } finally {
                registry.finish("dev-1", slotScope)
            }
        }
        assertNotNull(secondScope)
        advanceUntilIdle()
        assertSame(secondScope, registry.scope("dev-1"))
        assertEquals(1, secondRan.get())

        allowOldExit.complete(Unit)
        advanceUntilIdle()
        oldExited.await()

        assertSame(secondScope, registry.scope("dev-1"))
        assertTrue(secondScope.isLive)

        secondRelease.complete(Unit)
        advanceUntilIdle()
        assertFalse("dev-1" in registry)

        parent.dispose()
    }
}
