package dev.agentsanywhere.v3.core.scope

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.isActive
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import java.util.Collections
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Verifies the Android 3-tier `cordis-lite` lifecycle tree (`appScope -> accountScope -> conversationScope`)
 * used by `AppKernel` and `ConversationRuntimeController` without requiring Android Framework / Looper.
 * Runs in GitHub Actions Alpha CI via `./gradlew :core:test`.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ScopeLifecycleCascadeTest {

    @Test
    fun `rapid A to B conversation switch synchronously disposes A and blocks stale writes`() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val io = StandardTestDispatcher(testScheduler, name = "io")
        val appScope = Scope.root("app", dispatcher = main)
        val accountScope = appScope.fork("account:u1")

        val activeTitle = AtomicReference<String?>(null)
        val aWatchCancelled = AtomicBoolean(false)
        val aSelectionCancelled = AtomicBoolean(false)
        val aWatchEntered = CompletableDeferred<Unit>()
        val aSelectionEntered = CompletableDeferred<Unit>()
        val releaseStaleA = CompletableDeferred<Unit>()

        // Open conversation A with both a watch stream and an in-flight selection RPC.
        val convA = accountScope.fork("conversation:dev-1:sess-A")
        convA.launch {
            aWatchEntered.complete(Unit)
            try {
                releaseStaleA.await()
                if (!convA.isDisposed) {
                    activeTitle.set("STALE_A")
                }
            } catch (e: CancellationException) {
                aWatchCancelled.set(true)
                throw e
            }
        }
        convA.launch(io) {
            aSelectionEntered.complete(Unit)
            try {
                releaseStaleA.await()
                if (!convA.isDisposed) {
                    activeTitle.set("STALE_SELECTION_A")
                }
            } catch (e: CancellationException) {
                aSelectionCancelled.set(true)
                throw e
            }
        }

        advanceUntilIdle()
        assertTrue(aWatchEntered.isCompleted)
        assertTrue(aSelectionEntered.isCompleted)

        // Rapid switch A -> B: synchronously dispose A before opening B.
        convA.disposeAsync()
        assertTrue(convA.isDisposed)
        assertFalse(convA.coroutineScope.isActive)

        val convB = accountScope.fork("conversation:dev-1:sess-B")
        convB.launch {
            if (!convB.isDisposed) {
                activeTitle.set("LIVE_B")
            }
        }

        releaseStaleA.complete(Unit)
        advanceUntilIdle()

        assertTrue(aWatchCancelled.get())
        assertTrue(aSelectionCancelled.get())
        assertEquals("LIVE_B", activeTitle.get())
        assertEquals(ScopeState.DISPOSED, convA.state)
        assertTrue(convB.isLive)

        appScope.dispose()
    }

    @Test
    fun `account sign out cascades cancellation to conversation, watchers, and LIFO resource effects`() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val appScope = Scope.root("app", dispatcher = main)
        val accountScope = appScope.fork("account:u1")

        val teardownLog = Collections.synchronizedList(mutableListOf<String>())
        val controlWatchCancelled = AtomicBoolean(false)
        val deviceWatcherCancelled = AtomicBoolean(false)
        val convWatchCancelled = AtomicBoolean(false)
        val allStarted = listOf(CompletableDeferred<Unit>(), CompletableDeferred<Unit>(), CompletableDeferred<Unit>())

        // Account-level resource cleanups registered in acquisition order (must execute LIFO).
        accountScope.effect { teardownLog.add("close:tunnelPool") }
        accountScope.effect { teardownLog.add("unsub:revocation") }
        accountScope.effect { teardownLog.add("cancel:mainBridge") }

        accountScope.launch {
            allStarted[0].complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                controlWatchCancelled.set(true)
                throw e
            }
        }
        accountScope.launch {
            allStarted[1].complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                deviceWatcherCancelled.set(true)
                throw e
            }
        }

        val convScope = accountScope.fork("conversation:dev-1:s1")
        convScope.effect { teardownLog.add("dispose:conversation") }
        convScope.launch {
            allStarted[2].complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                convWatchCancelled.set(true)
                throw e
            }
        }

        advanceUntilIdle()
        allStarted.forEach { assertTrue(it.isCompleted) }

        // Sign out: single-stroke synchronous disposal of accountScope.
        val disposeJob = accountScope.disposeAsync()
        assertTrue(accountScope.isDisposed)
        assertTrue(convScope.isDisposed)

        disposeJob.join()
        advanceUntilIdle()

        assertTrue(controlWatchCancelled.get())
        assertTrue(deviceWatcherCancelled.get())
        assertTrue(convWatchCancelled.get())
        assertEquals(
            listOf("dispose:conversation", "cancel:mainBridge", "unsub:revocation", "close:tunnelPool"),
            teardownLog,
        )
        assertTrue(appScope.isLive)

        appScope.dispose()
    }

    @Test
    fun `account switch isolates old tunnelPool disposal from newly created account tunnelPool`() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val appScope = Scope.root("app", dispatcher = main)

        val closedPools = Collections.synchronizedList(mutableListOf<String>())
        val accountA = appScope.fork("account:alice")
        val poolA = "pool-alice"
        accountA.effect { closedPools.add(poolA) }

        // Switch Alice -> Bob synchronously.
        accountA.disposeAsync()
        val accountB = appScope.fork("account:bob")
        val poolB = "pool-bob"
        accountB.effect { closedPools.add(poolB) }

        advanceUntilIdle()

        assertEquals(listOf("pool-alice"), closedPools)
        assertEquals(ScopeState.DISPOSED, accountA.state)
        assertTrue(accountB.isLive)

        appScope.dispose()
        advanceUntilIdle()
        assertEquals(listOf("pool-alice", "pool-bob"), closedPools)
    }

    @Test
    fun `lan only workspace enter and exit tears down lan peer watcher and active conversation`() = runTest {
        val main = StandardTestDispatcher(testScheduler, name = "main")
        val appScope = Scope.root("app", dispatcher = main)

        val lanScope = appScope.fork("account:__lan__")
        val lanPeerCancelled = AtomicBoolean(false)
        val lanConvCancelled = AtomicBoolean(false)
        val lanTunnelClosed = AtomicBoolean(false)
        val started = listOf(CompletableDeferred<Unit>(), CompletableDeferred<Unit>())

        lanScope.effect { lanTunnelClosed.set(true) }
        lanScope.launch {
            started[0].complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                lanPeerCancelled.set(true)
                throw e
            }
        }
        val lanConv = lanScope.fork("conversation:lan-mac:s1")
        lanConv.launch {
            started[1].complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                lanConvCancelled.set(true)
                throw e
            }
        }

        advanceUntilIdle()
        started.forEach { assertTrue(it.isCompleted) }

        // Disconnect LAN and return to SignIn.
        lanScope.disposeAsync()
        val signedOutScope = appScope.fork("account:signed_out")
        advanceUntilIdle()

        assertTrue(lanPeerCancelled.get())
        assertTrue(lanConvCancelled.get())
        assertTrue(lanTunnelClosed.get())
        assertTrue(lanConv.isDisposed)
        assertTrue(signedOutScope.isLive)

        appScope.dispose()
    }
}
