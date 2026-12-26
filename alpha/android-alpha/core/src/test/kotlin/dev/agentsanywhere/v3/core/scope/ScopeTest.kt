package dev.agentsanywhere.v3.core.scope

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.isActive
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ScopeTest {
    private data class AuthInfo(val user: String)
    private data class StorageInfo(val db: String)
    private data class ConfigInfo(val env: String)
    private data class TokenInfo(val v: String)

    @Test
    fun `1 hierarchical cascade tears down grandchildren then children then parent LIFO`() = runBlocking {
        val events = Collections.synchronizedList(mutableListOf<String>())
        val root = Scope.root("app")
        root.effect { events.add("root-1") }
        root.effect { events.add("root-2") }

        val childA = root.fork("childA")
        childA.effect { events.add("childA") }

        val childB = root.fork("childB")
        childB.effect { events.add("childB") }

        val grand = childB.fork("grand")
        grand.effect { events.add("grand") }

        root.dispose()

        assertEquals(listOf("grand", "childB", "childA", "root-2", "root-1"), events)
        assertEquals(ScopeState.DISPOSED, root.state)
        assertTrue(childA.isDisposed)
        assertTrue(grand.isDisposed)
    }

    @Test
    fun `2 concurrent and repeated dispose runs cleanups once and awaits completion`() = runBlocking {
        val runs = AtomicInteger(0)
        val finished = AtomicBoolean(false)
        val gate = CompletableDeferred<Unit>()
        val entered = CompletableDeferred<Unit>()
        val root = Scope.root()
        root.effect {
            runs.incrementAndGet()
            entered.complete(Unit)
            gate.await()
            finished.set(true)
        }

        val d1 = async { root.dispose() }
        entered.await()
        val d2 = async { root.dispose() }
        gate.complete(Unit)
        awaitAll(d1, d2)

        assertTrue(finished.get())
        assertEquals(1, runs.get())

        root.dispose()
        assertEquals(1, runs.get())
    }

    @Test
    fun `3 early manual effect disposal runs once and skips during scope dispose`() = runBlocking {
        val runs = AtomicInteger(0)
        val ran = CompletableDeferred<Unit>()
        val root = Scope.root()
        val stop = root.effect {
            runs.incrementAndGet()
            ran.complete(Unit)
        }
        stop()
        stop()
        ran.await()
        assertEquals(1, runs.get())

        root.dispose()
        assertEquals(1, runs.get())
    }

    @Test
    fun `4 effect on disposed scope invokes immediately and fork throws ScopeDisposedException`() = runBlocking {
        val root = Scope.root()
        root.dispose()

        val cleaned = CompletableDeferred<Unit>()
        root.effect { cleaned.complete(Unit) }
        cleaned.await()

        assertFailsWith<ScopeDisposedException> {
            root.fork("late")
        }
        Unit
    }

    @Test
    fun `5 dispose cancels launched coroutines and drains tracked tasks before effects`() = runBlocking {
        val events = Collections.synchronizedList(mutableListOf<String>())
        val launchedStarted = CompletableDeferred<Unit>()
        val taskStarted = CompletableDeferred<Unit>()
        val releaseTask = CompletableDeferred<Unit>()
        val root = Scope.root()

        root.launch {
            launchedStarted.complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                events.add("coroutine-cancelled")
                throw e
            }
        }
        root.effect { events.add("effect") }

        val taskDeferred = async {
            root.task {
                taskStarted.complete(Unit)
                releaseTask.await()
                assertTrue(root.isDisposed)
                assertFalse(root.coroutineScope.isActive)
                events.add("task-end")
                42
            }
        }

        launchedStarted.await()
        taskStarted.await()
        val disposeJob = async { root.dispose() }
        // Wait until dispose has flipped isDisposed and cancelled launched jobs before releasing the tracked task.
        while (!root.isDisposed) {
            kotlinx.coroutines.yield()
        }
        releaseTask.complete(Unit)
        disposeJob.await()

        assertEquals(42, taskDeferred.await())
        assertTrue(events.contains("coroutine-cancelled"))
        assertEquals("effect", events.last())
        assertTrue(events.indexOf("task-end") < events.indexOf("effect"))
    }

    @Test
    fun `6 ServiceKeys with identical names do not collide`() = runBlocking {
        val root = Scope.root()
        val keyA = ServiceKey<AuthInfo>("auth")
        val keyB = ServiceKey<AuthInfo>("auth")
        val a = AuthInfo("a")
        val b = AuthInfo("b")

        root.provide(keyA, a)
        root.provide(keyB, b)

        assertEquals(a, root.get(keyA))
        assertEquals(b, root.get(keyB))
        assertFailsWith<ServiceMissingException> {
            root.require(ServiceKey<AuthInfo>("auth"))
        }
        root.dispose()
    }

    @Test
    fun `7 whenReady mounts immediately if present and waits for late multi-key arrival`() = runBlocking {
        val root = Scope.root()
        val keyA = ServiceKey<AuthInfo>("A")
        val keyB = ServiceKey<StorageInfo>("B")
        val mounted = Collections.synchronizedList(mutableListOf<String>())

        root.provide(keyA, AuthInfo("a1"))
        root.whenReady(keyA) { _, a -> mounted.add("single:${a.user}") }
        root.whenReady(keyA, keyB) { _, a, b -> mounted.add("pair:${a.user}+${b.db}") }
        root.settle()
        assertEquals(listOf("single:a1"), mounted)

        root.provide(keyB, StorageInfo("b1"))
        root.settle()
        assertEquals(listOf("single:a1", "pair:a1+b1"), mounted)
        root.dispose()
    }

    @Test
    fun `8 revoking a service disposes sub-scope and re-providing mounts fresh sub-scope`() = runBlocking {
        val root = Scope.root()
        val authKey = ServiceKey<AuthInfo>("auth")
        val log = Collections.synchronizedList(mutableListOf<String>())

        root.whenReady(authKey) { sub, auth ->
            log.add("mount:${auth.user}")
            sub.effect { log.add("dispose:${auth.user}") }
        }

        val revoke1 = root.provide(authKey, AuthInfo("alice"))
        root.settle()
        revoke1()
        root.provide(authKey, AuthInfo("bob"))
        root.settle()
        root.dispose()

        assertEquals(listOf("mount:alice", "dispose:alice", "mount:bob", "dispose:bob"), log)
    }

    @Test
    fun `9 transitive reverse-dependency teardown disposes Tunnel then Account then Storage`() = runBlocking {
        val root = Scope.root()
        val storageKey = ServiceKey<StorageInfo>("storage")
        val accountKey = ServiceKey<AuthInfo>("account")
        val log = Collections.synchronizedList(mutableListOf<String>())

        // Register Tunnel BEFORE Account to prove teardown follows dependency graph, not registration order.
        root.whenReady(accountKey) { tunnelScope, acct ->
            log.add("mount:tunnel(${acct.user})")
            tunnelScope.effect {
                kotlinx.coroutines.yield()
                log.add("dispose:tunnel")
            }
        }
        root.whenReady(storageKey) { acctScope, storage ->
            log.add("mount:account(${storage.db})")
            acctScope.effect {
                kotlinx.coroutines.yield()
                log.add("dispose:account")
            }
            acctScope.provideToParent(accountKey, AuthInfo("u1"))
        }

        root.effect { log.add("dispose:storage") }
        root.provide(storageKey, StorageInfo("sqlite"))
        root.settle()
        root.settle()

        root.dispose()
        assertEquals(
            listOf(
                "mount:account(sqlite)",
                "mount:tunnel(u1)",
                "dispose:tunnel",
                "dispose:account",
                "dispose:storage",
            ),
            log,
        )
    }

    @Test
    fun `10 child provide shadows parent and falls back cleanly on revoke`() = runBlocking {
        val root = Scope.root()
        val configKey = ServiceKey<ConfigInfo>("config")
        val child = root.fork("child")
        val log = Collections.synchronizedList(mutableListOf<String>())

        root.provide(configKey, ConfigInfo("global"))
        child.whenReady(configKey) { sub, cfg ->
            log.add("mount:${cfg.env}")
            sub.effect { log.add("dispose:${cfg.env}") }
        }
        root.settle()
        assertEquals("global", root.get(configKey)?.env)
        assertEquals("global", child.get(configKey)?.env)

        val revokeLocal = child.provide(configKey, ConfigInfo("local"))
        root.settle()
        assertEquals("global", root.get(configKey)?.env)
        assertEquals("local", child.get(configKey)?.env)

        revokeLocal()
        root.settle()
        assertEquals("global", child.get(configKey)?.env)

        root.dispose()
        assertEquals(
            listOf(
                "mount:global",
                "dispose:global",
                "mount:local",
                "dispose:local",
                "mount:global",
                "dispose:global",
            ),
            log,
        )
    }

    @Test
    fun `11 throwing effects do not skip siblings and failed setup rolls back partial effects`() = runBlocking {
        val errors = Collections.synchronizedList(mutableListOf<String>())
        val log = Collections.synchronizedList(mutableListOf<String>())
        val root = Scope.root("app", onError = { err, ctx -> errors.add("$ctx:${err.message}") })
        val keyA = ServiceKey<AuthInfo>("a")

        root.whenReady(keyA) { sub, _ ->
            sub.effect { log.add("partial-rollback") }
            throw RuntimeException("boom-setup")
        }
        root.whenReady(keyA) { sub, _ ->
            log.add("sibling-mounted")
            sub.effect { log.add("sibling-disposed") }
        }

        root.provide(keyA, AuthInfo("ok"))
        root.settle()

        root.effect { log.add("effect-1") }
        root.effect {
            log.add("effect-2-throws")
            throw RuntimeException("boom-effect")
        }

        root.dispose()

        assertTrue(log.contains("partial-rollback"))
        assertTrue(log.contains("sibling-mounted"))
        assertTrue(log.contains("sibling-disposed"))
        assertTrue(log.indexOf("effect-2-throws") < log.indexOf("effect-1"))
        assertTrue(errors.any { it.contains("boom-setup") })
        assertTrue(errors.any { it.contains("boom-effect") })
    }

    @Test
    fun `12 rapid provide revoke provide never overlaps active mounts and settles on final value`() = runBlocking {
        val root = Scope.root()
        val tokenKey = ServiceKey<TokenInfo>("token")
        val activeCount = AtomicInteger(0)
        val maxConcurrent = AtomicInteger(0)
        val lastMounted = AtomicReference<String?>(null)
        val v1Mounted = CompletableDeferred<Unit>()
        val releaseV1Dispose = CompletableDeferred<Unit>()

        root.whenReady(tokenKey) { sub, tok ->
            val now = activeCount.incrementAndGet()
            maxConcurrent.accumulateAndGet(now, ::maxOf)
            lastMounted.set(tok.v)
            if (tok.v == "v1") {
                v1Mounted.complete(Unit)
            }
            sub.effect {
                if (tok.v == "v1") {
                    releaseV1Dispose.await()
                }
                activeCount.decrementAndGet()
            }
        }

        val r1 = root.provide(tokenKey, TokenInfo("v1"))
        v1Mounted.await()
        val p1 = async { r1() }
        val r2 = root.provide(tokenKey, TokenInfo("v2"))
        val p2 = async { r2() }
        root.provide(tokenKey, TokenInfo("v3"))
        releaseV1Dispose.complete(Unit)

        awaitAll(p1, p2)
        root.settle()

        assertEquals(1, maxConcurrent.get())
        assertEquals(1, activeCount.get())
        assertEquals("v3", lastMounted.get())

        root.dispose()
        assertEquals(0, activeCount.get())
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `13 launch with explicit dispatcher runs on target dispatcher and cancels on dispose`() = runTest {
        val mainDispatcher = StandardTestDispatcher(testScheduler, name = "main")
        val ioDispatcher = StandardTestDispatcher(testScheduler, name = "io")
        val root = Scope.root("app", dispatcher = mainDispatcher)
        val startedOnIo = CompletableDeferred<Unit>()
        val cancelled = AtomicBoolean(false)

        val job = root.launch(ioDispatcher) {
            startedOnIo.complete(Unit)
            try {
                CompletableDeferred<Unit>().await()
            } catch (e: CancellationException) {
                cancelled.set(true)
                throw e
            }
        }

        advanceUntilIdle()
        assertTrue(startedOnIo.isCompleted)
        assertTrue(job.isActive)

        root.dispose()
        advanceUntilIdle()

        assertTrue(cancelled.get())
        assertFalse(job.isActive)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `14 disposeAsync synchronously flips subtree isDisposed and coalesces with dispose`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = Scope.root("app", dispatcher = dispatcher)
        val account = root.fork("account:u1")
        val conv = account.fork("conversation:dev-1:s1")
        val cleanupRuns = AtomicInteger(0)
        conv.effect { cleanupRuns.incrementAndGet() }

        val job = account.disposeAsync()

        // Synchronous guarantees before any scheduler tick runs:
        assertTrue(account.isDisposed)
        assertTrue(conv.isDisposed)
        assertFalse(account.coroutineScope.isActive)
        assertFalse(conv.coroutineScope.isActive)
        assertFailsWith<ScopeDisposedException> { conv.launch { } }

        // Awaiting dispose() coalesces cleanly onto the in-flight disposeAsync() job.
        account.dispose()
        advanceUntilIdle()
        assertTrue(job.isCompleted)
        assertEquals(ScopeState.DISPOSED, account.state)
        assertEquals(ScopeState.DISPOSED, conv.state)
        assertEquals(1, cleanupRuns.get())

        root.dispose()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `15 onAbort fires synchronously down subtree, supports detach, invokes immediately when disposed, and isolates errors`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val errors = Collections.synchronizedList(mutableListOf<String>())
        val fired = Collections.synchronizedList(mutableListOf<String>())

        val root = Scope.root("app", dispatcher = dispatcher, onError = { err, ctx ->
            errors.add("$ctx:${err.message}")
        })
        val account = root.fork("account")
        val child = account.fork("child")

        val detachMe = account.onAbort { fired.add("detached-should-not-run") }
        account.onAbort {
            fired.add("account-throws")
            throw IllegalStateException("abort-boom")
        }
        account.onAbort { fired.add("account-after-throw") }
        child.onAbort { fired.add("child-abort") }

        // Detaching before disposal prevents invocation without calling the listener.
        detachMe()
        assertTrue(fired.isEmpty())

        // Synchronous trigger via disposeAsync() fires subtree listeners immediately BEFORE scheduler advances.
        val job = account.disposeAsync()
        assertEquals(listOf("account-throws", "account-after-throw", "child-abort"), fired)
        assertEquals(1, errors.size)
        assertTrue(errors[0].contains("abort-boom"))

        // Zero-leak rule: registering onAbort on an already-disposing/disposed scope invokes immediately.
        val lateRuns = AtomicInteger(0)
        val lateDetach = child.onAbort { lateRuns.incrementAndGet() }
        assertEquals(1, lateRuns.get())
        lateDetach()
        assertEquals(1, lateRuns.get())

        // Awaiting full disposal never double-fires abort listeners.
        account.dispose()
        advanceUntilIdle()
        assertTrue(job.isCompleted)
        assertEquals(listOf("account-throws", "account-after-throw", "child-abort"), fired)

        // Late onAbort on fully DISPOSED scope also runs synchronously with error isolation.
        account.onAbort { throw IllegalStateException("late-boom") }
        assertTrue(errors.any { it.contains("late-boom") })

        root.dispose()
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `16 root dispose cancels internalRunner while child dispose keeps sibling scopes alive`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = Scope.root("app", dispatcher = dispatcher)
        val childA = root.fork("child-a")
        val childB = root.fork("child-b")
        val siblingKey = ServiceKey<String>("sibling-svc")
        val watcherHits = AtomicInteger(0)
        val effectRan = AtomicInteger(0)

        assertTrue(root.isInternalRunnerActiveForTest)

        // Disposing childA MUST NOT cancel root's shared internalRunner; childB keeps running.
        childA.dispose()
        assertTrue(root.isInternalRunnerActiveForTest, "Child disposal must never cancel root internalRunner")

        childB.whenReady(siblingKey) { sub, _ ->
            watcherHits.incrementAndGet()
            sub.effect { effectRan.incrementAndGet() }
        }
        childB.provide(siblingKey, "ok")
        childB.settle()
        assertEquals(1, watcherHits.get())

        // Disposing root runs all effects first and then explicitly cancels root's internalRunner.
        val rootEffectRan = AtomicInteger(0)
        root.effect { rootEffectRan.incrementAndGet() }
        root.dispose()
        advanceUntilIdle()

        assertEquals(1, effectRan.get())
        assertEquals(1, rootEffectRan.get())
        assertFalse(root.isInternalRunnerActiveForTest, "Root disposal must cancel root internalRunner")

        // Even after root internalRunner is cancelled, a late effect on the disposed root still executes cleanly.
        val lateEffectDone = CompletableDeferred<Unit>()
        root.effect { lateEffectDone.complete(Unit) }
        advanceUntilIdle()
        assertTrue(lateEffectDone.isCompleted)
        root.awaitLateCleanupsForTest()
        assertEquals(0, root.activeLateCleanupCountForTest)
        assertFalse(root.hasActivePostDisposeScopeForTest)
    }

    @OptIn(ExperimentalCoroutinesApi::class)
    @Test
    fun `17 late effect on disposed root scope runs strictly once and closes bounded cleanup scope with zero lingering coroutines`() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val root = Scope.root("disposed-root-late-effect", dispatcher = dispatcher)
        root.dispose()
        advanceUntilIdle()

        assertFalse(root.isInternalRunnerActiveForTest)
        assertEquals(0, root.activeLateCleanupCountForTest)
        assertFalse(root.hasActivePostDisposeScopeForTest)

        val runs = AtomicInteger(0)
        val entered = CompletableDeferred<Unit>()
        val gate = CompletableDeferred<Unit>()
        val manualDisposer = root.effect {
            runs.incrementAndGet()
            entered.complete(Unit)
            gate.await()
        }

        // Calling returned no-op disposer must not re-run the late effect.
        manualDisposer()
        advanceUntilIdle()
        assertTrue(entered.isCompleted)
        assertEquals(1, runs.get())
        assertEquals(1, root.activeLateCleanupCountForTest, "In-flight late cleanup must be tracked")
        assertTrue(root.hasActivePostDisposeScopeForTest)

        // Release late cleanup -> bounded postDisposeScope closes immediately with zero residual jobs.
        gate.complete(Unit)
        advanceUntilIdle()
        root.awaitLateCleanupsForTest()
        assertEquals(1, runs.get())
        assertEquals(0, root.activeLateCleanupCountForTest, "Zero lingering late cleanup jobs allowed")
        assertFalse(root.hasActivePostDisposeScopeForTest, "Bounded post-dispose scope must cancel & release once drained")
        assertFalse(root.isInternalRunnerActiveForTest)
    }

    @Test
    fun `18 concurrent late effects racing with root dispose and retirement all run once with zero leaks`() = runBlocking {
        // Hammer both InternalCleanupRunner concurrency races on real multi-threaded Dispatchers.Default:
        // - Race A: concurrent late effects competing with postDisposeScope self-closing;
        // - Race B: effects arriving right as root dispose() calls internalRunner.retire().
        val rounds = 20
        val concurrentEffectsPerRound = 40
        for (round in 0 until rounds) {
            val root = Scope.root("race-root-$round", dispatcher = Dispatchers.Default)
            val perEffectRuns = Array(concurrentEffectsPerRound) { AtomicInteger(0) }
            val startGate = CountDownLatch(1)
            val readyLatch = CountDownLatch(concurrentEffectsPerRound + 1)
            val workers = ArrayList<Thread>(concurrentEffectsPerRound + 1)

            // Disposer thread racing simultaneously with effect registrations.
            workers.add(
                Thread {
                    readyLatch.countDown()
                    startGate.await()
                    runBlocking { root.dispose() }
                },
            )

            // 40 concurrent threads registering effects before, during, and after root.dispose()/retire().
            for (i in 0 until concurrentEffectsPerRound) {
                workers.add(
                    Thread {
                        readyLatch.countDown()
                        startGate.await()
                        if (i % 2 == 1) Thread.yield()
                        root.effect {
                            perEffectRuns[i].incrementAndGet()
                        }
                    },
                )
            }

            for (t in workers) t.start()
            readyLatch.await()
            startGate.countDown()
            for (t in workers) t.join()

            // Await full disposal + all tracked primary/late cleanups (bounded — must never hang).
            root.dispose()
            withTimeout(10_000L) {
                root.awaitLateCleanupsForTest()
            }

            for (i in 0 until concurrentEffectsPerRound) {
                assertEquals(
                    1,
                    perEffectRuns[i].get(),
                    "Round $round effect #$i must execute strictly once (never dropped or double-run)",
                )
            }
            assertEquals(0, root.activeLateCleanupCountForTest, "Round $round must leave 0 active late jobs")
            assertFalse(root.hasActivePostDisposeScopeForTest, "Round $round must close postDisposeScope")
            assertFalse(root.isInternalRunnerActiveForTest, "Round $round must cancel primaryScope once drained")
        }
    }
}
