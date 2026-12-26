package dev.agentsanywhere.v3.core.scope

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CompletableJob
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicLong

private val nextServiceKeyId = AtomicLong(1L)
private val nextBindingGeneration = AtomicLong(1L)
private val nextAbortListenerId = AtomicLong(1L)

/** Compile-time typed service identity token (unique by identity, never by name). */
public class ServiceKey<T : Any>(public val name: String) {
    internal val id: Long = nextServiceKeyId.getAndIncrement()

    override fun toString(): String = "ServiceKey($name#$id)"
}

public enum class ScopeState {
    ACTIVE,
    DISPOSING,
    DISPOSED,
}

public class ScopeDisposedException(message: String) : IllegalStateException(message)

public class ServiceMissingException(keyName: String, scopeName: String) :
    IllegalStateException("Service \"$keyName\" is not available in scope \"$scopeName\"")

public typealias Disposable = () -> Unit
public typealias AsyncDisposable = suspend () -> Unit
public typealias CleanupFn = suspend () -> Unit
public typealias ErrorHandler = (Throwable, String) -> Unit

internal class ServiceBinding(
    val keyId: Long,
    val keyName: String,
    val value: Any,
    val hostScope: Scope,
    val ownerScope: Scope,
) {
    val generation: Long = nextBindingGeneration.getAndIncrement()

    @Volatile
    var active: Boolean = true
    var revokeDeferred: CompletableDeferred<Unit>? = null
}

private class EffectRecord(val fn: CleanupFn) {
    var executed: Boolean = false
}

internal class DependencyWatcher(
    val ownerScope: Scope,
    val keyIds: LongArray,
    val label: String,
    private val setup: suspend (Scope, List<Any>) -> Unit,
) {
    private val watcherLock = Any()

    @Volatile
    var disposed: Boolean = false
    private var dirty: Boolean = false
    private var activeReconcile: CompletableDeferred<Unit>? = null
    private var currentChild: Scope? = null
    private var mountedGenerations: LongArray? = null
    private var failedGenerations: LongArray? = null

    fun watchesKey(keyId: Long): Boolean = keyIds.any { it == keyId }

    fun triggerAsync() {
        ownerScope.launchInternal { reconcile() }
    }

    suspend fun reconcile() {
        val (shouldRun, deferred) = synchronized(watcherLock) {
            dirty = true
            val existing = activeReconcile
            if (existing != null) {
                false to existing
            } else {
                val created = CompletableDeferred<Unit>()
                activeReconcile = created
                true to created
            }
        }
        if (!shouldRun) {
            deferred.await()
            return
        }
        try {
            withContext(NonCancellable) {
                while (true) {
                    val proceed = synchronized(watcherLock) {
                        if (!dirty) {
                            activeReconcile = null
                            false
                        } else {
                            dirty = false
                            true
                        }
                    }
                    if (!proceed) break
                    reconcileOnce()
                }
            }
        } finally {
            synchronized(watcherLock) {
                if (activeReconcile === deferred) {
                    activeReconcile = null
                }
            }
            deferred.complete(Unit)
        }
    }

    suspend fun dispose() {
        disposed = true
        ownerScope.removeWatcher(this)
        reconcile()
    }

    private suspend fun reconcileOnce() {
        val resolved = resolveAll()
        val targetGens = resolved?.let { bindings -> LongArray(bindings.size) { bindings[it].generation } }

        if (sameGenerations(mountedGenerations, targetGens)) {
            if (targetGens == null) {
                failedGenerations = null
            }
            return
        }

        val prev = currentChild
        if (prev != null) {
            currentChild = null
            mountedGenerations = null
            prev.dispose()
            synchronized(watcherLock) { dirty = true }
            return
        }

        if (resolved == null || targetGens == null) {
            failedGenerations = null
            return
        }

        if (sameGenerations(failedGenerations, targetGens)) {
            return
        }

        if (disposed || !ownerScope.isLive) {
            return
        }

        val child = try {
            ownerScope.fork(label)
        } catch (_: ScopeDisposedException) {
            return
        }

        currentChild = child
        mountedGenerations = targetGens
        failedGenerations = null

        try {
            setup(child, resolved.map { it.value })
        } catch (t: Throwable) {
            ownerScope.reportError(t, "whenReady:$label")
            failedGenerations = targetGens
            if (currentChild === child) {
                currentChild = null
                mountedGenerations = null
            }
            child.dispose()
            return
        }

        if (disposed || !ownerScope.isLive || resolved.any { !it.active }) {
            synchronized(watcherLock) { dirty = true }
        }
    }

    private fun resolveAll(): List<ServiceBinding>? {
        if (disposed || !ownerScope.isLive) return null
        val list = ArrayList<ServiceBinding>(keyIds.size)
        for (id in keyIds) {
            val binding = ownerScope.lookupBinding(id) ?: return null
            list.add(binding)
        }
        return list
    }

    private fun sameGenerations(a: LongArray?, b: LongArray?): Boolean {
        if (a == null && b == null) return true
        if (a == null || b == null) return false
        return a.contentEquals(b)
    }
}

/**
 * Cordis-Lite hierarchical lifecycle container and lexical DI scope backed directly by
 * Kotlin's `CoroutineScope` + `SupervisorJob`.
 *
 * Designed for Android structured lifecycles (`appScope -> accountScope -> conversationScope`):
 * - Supports per-scope default [CoroutineDispatcher] plus explicit per-call `launch(dispatcher)`
 *   for Main / IO separation while keeping every coroutine tethered to the scope's `SupervisorJob`.
 * - [disposeAsync] synchronously flips [isDisposed] (cascading to descendants) and cancels the
 *   `SupervisorJob` before draining async teardown, eliminating race windows on synchronous UI calls.
 */
/**
 * Bounded, self-closing cleanup runner owned by a root [Scope] tree.
 *
 * Active-phase internal tasks (dependency reconciliation, async teardown, manual cleanups) run on
 * [primaryScope] until the root scope finishes disposal and calls [retire]. If a late cleanup
 * (e.g. `effect` registered on an already-disposed root scope) arrives after retirement, it runs
 * on a tracked, reference-counted [postDisposeScope] that automatically cancels and releases
 * itself as soon as the last tracked late cleanup finishes — eliminating untracked orphan scopes.
 */
private class InternalCleanupRunner(
    private val dispatcher: CoroutineDispatcher,
) {
    private val lock = Any()
    private val primaryScope: CoroutineScope = CoroutineScope(SupervisorJob() + dispatcher)
    private var retired: Boolean = false
    private val activePrimaryJobs = LinkedHashSet<Job>()
    private var postDisposeScope: CoroutineScope? = null
    private val activeLateJobs = LinkedHashSet<Job>()

    val isActive: Boolean
        get() = synchronized(lock) { !retired && primaryScope.isActive }

    val activeLateCleanupCount: Int
        get() = synchronized(lock) { activeLateJobs.size }

    val hasActivePostDisposeScope: Boolean
        get() = synchronized(lock) { postDisposeScope?.isActive == true }

    fun retire() {
        val shouldCancelPrimaryNow: Boolean = synchronized(lock) {
            if (retired) return
            retired = true
            activePrimaryJobs.isEmpty()
        }
        if (shouldCancelPrimaryNow) {
            primaryScope.cancel()
        }
    }

    fun launch(block: suspend CoroutineScope.() -> Unit): Job {
        val jobToStart: Job = synchronized(lock) {
            if (!retired && primaryScope.isActive) {
                lateinit var job: Job
                job = primaryScope.launch(start = CoroutineStart.LAZY) {
                    try {
                        withContext(NonCancellable) { block() }
                    } finally {
                        completePrimaryJob(job)
                    }
                }
                activePrimaryJobs.add(job)
                job.invokeOnCompletion { completePrimaryJob(job) }
                job
            } else {
                val lateScope = postDisposeScope?.takeIf { it.isActive }
                    ?: CoroutineScope(SupervisorJob() + dispatcher).also { postDisposeScope = it }
                lateinit var job: Job
                job = lateScope.launch(start = CoroutineStart.LAZY) {
                    try {
                        withContext(NonCancellable) { block() }
                    } finally {
                        completeLateJob(job, lateScope)
                    }
                }
                activeLateJobs.add(job)
                job.invokeOnCompletion { completeLateJob(job, lateScope) }
                job
            }
        }
        jobToStart.start()
        return jobToStart
    }

    private fun completePrimaryJob(job: Job) {
        val shouldCancelPrimary: Boolean = synchronized(lock) {
            if (!activePrimaryJobs.remove(job)) return
            retired && activePrimaryJobs.isEmpty()
        }
        if (shouldCancelPrimary) {
            primaryScope.cancel()
        }
    }

    private fun completeLateJob(job: Job, lateScope: CoroutineScope) {
        val scopeToClose: CoroutineScope? = synchronized(lock) {
            if (!activeLateJobs.remove(job)) return
            if (activeLateJobs.isEmpty() && postDisposeScope === lateScope) {
                postDisposeScope = null
                lateScope
            } else {
                null
            }
        }
        scopeToClose?.cancel()
    }

    suspend fun awaitLateCleanups() {
        while (true) {
            val snapshot = synchronized(lock) {
                val out = ArrayList<Job>(activeLateJobs.size + if (retired) activePrimaryJobs.size else 0)
                if (retired) out.addAll(activePrimaryJobs)
                out.addAll(activeLateJobs)
                out
            }
            if (snapshot.isEmpty()) break
            for (j in snapshot) j.join()
        }
    }
}

public class Scope private constructor(
    public val name: String,
    public val parent: Scope?,
    private val dispatcher: CoroutineDispatcher,
    private val onError: ErrorHandler?,
    private val internalRunner: InternalCleanupRunner,
) {
    private val lock = Any()
    private val job: CompletableJob = SupervisorJob(parent?.job)

    /** Native Kotlin `CoroutineScope` cancelled immediately when this Scope begins disposing. */
    public val coroutineScope: CoroutineScope = CoroutineScope(job + dispatcher)

    @Volatile
    private var stateValue: ScopeState = ScopeState.ACTIVE
    private val children = ArrayList<Scope>()
    private val abortListeners = ArrayList<Pair<Long, () -> Unit>>()
    private val effects = ArrayList<EffectRecord>()
    private val activeTasks = ArrayList<CompletableDeferred<Unit>>()
    private val services = HashMap<Long, ServiceBinding>()
    private val ownedBindings = ArrayList<ServiceBinding>()
    private val watchers = ArrayList<DependencyWatcher>()
    private var disposeDeferred: CompletableDeferred<Unit>? = null

    public val state: ScopeState
        get() {
            val own = stateValue
            return if (own == ScopeState.ACTIVE && parent?.isDisposed == true) {
                ScopeState.DISPOSING
            } else {
                own
            }
        }

    public val isLive: Boolean
        get() = state == ScopeState.ACTIVE

    public val isDisposed: Boolean
        get() = state != ScopeState.ACTIVE

    internal val abortListenerCountForTest: Int
        get() = synchronized(lock) { abortListeners.size }

    internal val isInternalRunnerActiveForTest: Boolean
        get() = internalRunner.isActive

    internal val activeLateCleanupCountForTest: Int
        get() = internalRunner.activeLateCleanupCount

    internal val hasActivePostDisposeScopeForTest: Boolean
        get() = internalRunner.hasActivePostDisposeScope

    internal suspend fun awaitLateCleanupsForTest() {
        internalRunner.awaitLateCleanups()
    }

    public fun fork(
        name: String = "child",
        dispatcher: CoroutineDispatcher = this.dispatcher,
    ): Scope {
        synchronized(lock) {
            if (!isLive) {
                throw ScopeDisposedException("Cannot fork disposed scope \"${this.name}\"")
            }
            val child = Scope(name, this, dispatcher, onError, internalRunner)
            children.add(child)
            return child
        }
    }

    /** Launches a coroutine bound to this scope's `SupervisorJob` on its default dispatcher. */
    public fun launch(block: suspend CoroutineScope.() -> Unit): Job {
        synchronized(lock) {
            if (!isLive) {
                throw ScopeDisposedException("Cannot launch on disposed scope \"$name\"")
            }
        }
        return coroutineScope.launch(block = block)
    }

    /** Launches a coroutine bound to this scope's `SupervisorJob` on a specific [dispatcher] (e.g. IO). */
    public fun launch(
        dispatcher: CoroutineDispatcher,
        block: suspend CoroutineScope.() -> Unit,
    ): Job {
        synchronized(lock) {
            if (!isLive) {
                throw ScopeDisposedException("Cannot launch on disposed scope \"$name\"")
            }
        }
        return coroutineScope.launch(context = dispatcher, block = block)
    }

    /**
     * Registers a synchronous abort callback invoked immediately when this scope (or any ancestor)
     * enters [ScopeState.DISPOSING].
     *
     * - Zero-leak rule: if the scope is already disposing/disposed, invokes [listener] synchronously
     *   and returns a no-op [Disposable].
     * - Calling the returned [Disposable] detaches [listener] without invoking it.
     * - Listener exceptions are forwarded to `onError` and never abort propagation or teardown.
     */
    public fun onAbort(listener: () -> Unit): Disposable {
        val tokenId = nextAbortListenerId.getAndIncrement()
        val alreadyDisposed = synchronized(lock) {
            if (!isLive) {
                true
            } else {
                abortListeners.add(tokenId to listener)
                false
            }
        }
        if (alreadyDisposed) {
            invokeAbortListenerSafely(listener, "onAbort(disposed)")
            return {}
        }
        return {
            synchronized(lock) {
                abortListeners.removeAll { it.first == tokenId }
            }
        }
    }

    /**
     * Registers a LIFO cleanup callback. If the scope is already disposing/disposed, invokes the
     * cleanup immediately on the internal runner so allocated resources never leak.
     */
    public fun effect(cleanup: CleanupFn): Disposable {
        val record = synchronized(lock) {
            if (!isLive) {
                null
            } else {
                EffectRecord(cleanup).also { effects.add(it) }
            }
        }
        if (record == null) {
            launchInternal { runCleanupSafely(cleanup, "effect(disposed)") }
            return {}
        }
        return {
            val shouldRun = synchronized(lock) {
                if (record.executed) {
                    false
                } else {
                    record.executed = true
                    effects.remove(record)
                    true
                }
            }
            if (shouldRun) {
                launchInternal { runCleanupSafely(record.fn, "effect(manual)") }
            }
        }
    }

    /**
     * Runs a tracked async task on this scope. `dispose()` waits for all tracked tasks to finish
     * before executing LIFO `effect` cleanups.
     */
    public suspend fun <T> task(block: suspend () -> T): T {
        val tracker = CompletableDeferred<Unit>()
        synchronized(lock) {
            if (!isLive) {
                throw ScopeDisposedException("Cannot start task on disposed scope \"$name\"")
            }
            activeTasks.add(tracker)
        }
        return try {
            block()
        } finally {
            synchronized(lock) { activeTasks.remove(tracker) }
            tracker.complete(Unit)
        }
    }

    public fun <T : Any> provide(key: ServiceKey<T>, value: T): AsyncDisposable =
        installBinding(this, key, value)

    public fun <T : Any> provideToParent(key: ServiceKey<T>, value: T): AsyncDisposable {
        val target = parent ?: throw ScopeDisposedException("Scope \"$name\" has no parent scope")
        if (!target.isLive) {
            throw ScopeDisposedException("Parent scope \"${target.name}\" is not live")
        }
        return installBinding(target, key, value)
    }

    @Suppress("UNCHECKED_CAST")
    public fun <T : Any> get(key: ServiceKey<T>): T? = lookupBinding(key.id)?.value as? T

    public fun <T : Any> require(key: ServiceKey<T>): T =
        get(key) ?: throw ServiceMissingException(key.name, name)

    public fun <A : Any> whenReady(
        k1: ServiceKey<A>,
        setup: suspend (Scope, A) -> Unit,
    ): AsyncDisposable = registerWatcher(longArrayOf(k1.id), k1.name) { sub, vals ->
        @Suppress("UNCHECKED_CAST")
        setup(sub, vals[0] as A)
    }

    public fun <A : Any, B : Any> whenReady(
        k1: ServiceKey<A>,
        k2: ServiceKey<B>,
        setup: suspend (Scope, A, B) -> Unit,
    ): AsyncDisposable = registerWatcher(longArrayOf(k1.id, k2.id), "${k1.name}+${k2.name}") { sub, vals ->
        @Suppress("UNCHECKED_CAST")
        setup(sub, vals[0] as A, vals[1] as B)
    }

    public fun <A : Any, B : Any, C : Any> whenReady(
        k1: ServiceKey<A>,
        k2: ServiceKey<B>,
        k3: ServiceKey<C>,
        setup: suspend (Scope, A, B, C) -> Unit,
    ): AsyncDisposable = registerWatcher(
        longArrayOf(k1.id, k2.id, k3.id),
        "${k1.name}+${k2.name}+${k3.name}",
    ) { sub, vals ->
        @Suppress("UNCHECKED_CAST")
        setup(sub, vals[0] as A, vals[1] as B, vals[2] as C)
    }

    /** Awaits all currently pending watcher reconciliations in this scope's subtree. */
    public suspend fun settle() {
        val all = ArrayList<DependencyWatcher>()
        collectAllWatchers(all)
        for (w in all) {
            w.reconcile()
        }
    }

    /**
     * Begins disposal synchronously on the calling thread (`isDisposed == true` and `SupervisorJob`
     * cancelled immediately) and schedules the full 7-step teardown on the internal runner.
     * Calling [dispose] concurrently or afterwards awaits the same completion [Job].
     */
    public fun disposeAsync(): Job {
        val (shouldRun, deferred) = claimDisposal()
        if (shouldRun) {
            launchInternal { executeDisposal(deferred) }
        }
        return deferred
    }

    public suspend fun dispose() {
        val (shouldRun, deferred) = claimDisposal()
        if (!shouldRun) {
            deferred.await()
            return
        }
        executeDisposal(deferred)
    }

    private fun claimDisposal(): Pair<Boolean, CompletableDeferred<Unit>> {
        val result = synchronized(lock) {
            val existing = disposeDeferred
            if (existing != null) {
                false to existing
            } else {
                stateValue = ScopeState.DISPOSING
                val created = CompletableDeferred<Unit>()
                disposeDeferred = created
                true to created
            }
        }
        if (result.first) {
            // 1. Synchronously fire abort listeners down the subtree and cancel SupervisorJob.
            triggerAbortSubtreeImmediate()
            job.cancel()
        }
        return result
    }

    private fun triggerAbortSubtreeImmediate() {
        val (listeners, childSnapshot) = synchronized(lock) {
            val l = abortListeners.map { it.second }
            abortListeners.clear()
            l to children.toList()
        }
        for (listener in listeners) {
            invokeAbortListenerSafely(listener, "onAbort(dispose)")
        }
        for (child in childSnapshot) {
            child.triggerAbortSubtreeImmediate()
        }
    }

    private fun invokeAbortListenerSafely(listener: () -> Unit, context: String) {
        try {
            listener()
        } catch (t: Throwable) {
            reportError(t, context)
        }
    }

    private suspend fun executeDisposal(deferred: CompletableDeferred<Unit>) {
        try {
            withContext(NonCancellable) {
                // 2. Withdraw owned service bindings FIRST (reverse-dependency order, LIFO).
                while (true) {
                    val binding = synchronized(lock) {
                        if (ownedBindings.isEmpty()) null else ownedBindings.removeAt(ownedBindings.lastIndex)
                    } ?: break
                    withdrawBinding(binding)
                }

                // 3. Dispose watchers attached directly to this scope.
                val watcherSnapshot = synchronized(lock) { watchers.toList() }
                for (i in watcherSnapshot.lastIndex downTo 0) {
                    watcherSnapshot[i].dispose()
                }

                // 4. Dispose remaining direct child scopes in LIFO order.
                while (true) {
                    val child = synchronized(lock) {
                        if (children.isEmpty()) null else children.removeAt(children.lastIndex)
                    } ?: break
                    child.dispose()
                }

                // 5. Wait for all launched coroutines on job & tracked tasks to finish.
                job.join()
                while (true) {
                    val tasks = synchronized(lock) { activeTasks.toList() }
                    if (tasks.isEmpty()) break
                    for (t in tasks) {
                        t.await()
                    }
                }

                // 6. Execute registered effects in LIFO order with error isolation.
                val effectSnapshot = synchronized(lock) {
                    val copy = effects.toList()
                    effects.clear()
                    copy
                }
                for (i in effectSnapshot.lastIndex downTo 0) {
                    val rec = effectSnapshot[i]
                    val run = synchronized(lock) {
                        if (rec.executed) false else {
                            rec.executed = true
                            true
                        }
                    }
                    if (run) {
                        runCleanupSafely(rec.fn, "effect(dispose)")
                    }
                }

                synchronized(lock) {
                    stateValue = ScopeState.DISPOSED
                }
                parent?.detachChild(this@Scope)
            }
        } finally {
            if (parent == null) {
                internalRunner.retire()
            }
            deferred.complete(Unit)
        }
    }

    internal fun launchInternal(block: suspend CoroutineScope.() -> Unit) {
        internalRunner.launch(block = block)
    }

    internal fun lookupBinding(keyId: Long): ServiceBinding? {
        var cursor: Scope? = this
        while (cursor != null) {
            val found = synchronized(cursor.lock) { cursor.services[keyId] }
            if (found != null && found.active) {
                return found
            }
            cursor = cursor.parent
        }
        return null
    }

    internal fun removeWatcher(watcher: DependencyWatcher) {
        synchronized(lock) { watchers.remove(watcher) }
    }

    internal fun reportError(err: Throwable, context: String) {
        if (err is CancellationException) return
        try {
            onError?.invoke(err, context)
        } catch (_: Throwable) {
            // Never allow error handler failure to abort teardown.
        }
    }

    private fun <T : Any> installBinding(
        hostScope: Scope,
        key: ServiceKey<T>,
        value: T,
    ): AsyncDisposable {
        val binding = ServiceBinding(key.id, key.name, value, hostScope, this)
        synchronized(lock) {
            if (!isLive) {
                throw ScopeDisposedException("Cannot provide service on disposed scope \"$name\"")
            }
            ownedBindings.add(binding)
        }
        val prev = synchronized(hostScope.lock) {
            val old = hostScope.services.put(key.id, binding)
            old?.active = false
            old
        }
        prev?.ownerScope?.removeOwnedBinding(prev)
        hostScope.triggerSubtreeAsync(key.id)
        return { withdrawBinding(binding) }
    }

    private suspend fun withdrawBinding(binding: ServiceBinding) {
        val (shouldRun, deferred) = synchronized(binding) {
            val existing = binding.revokeDeferred
            if (existing != null) {
                false to existing
            } else {
                binding.active = false
                val created = CompletableDeferred<Unit>()
                binding.revokeDeferred = created
                true to created
            }
        }
        if (!shouldRun) {
            deferred.await()
            return
        }
        try {
            removeOwnedBinding(binding)
            synchronized(binding.hostScope.lock) {
                if (binding.hostScope.services[binding.keyId] === binding) {
                    binding.hostScope.services.remove(binding.keyId)
                }
            }
            binding.hostScope.notifySubtree(binding.keyId)
        } finally {
            deferred.complete(Unit)
        }
    }

    private fun removeOwnedBinding(binding: ServiceBinding) {
        synchronized(lock) { ownedBindings.remove(binding) }
    }

    private fun registerWatcher(
        keyIds: LongArray,
        label: String,
        setup: suspend (Scope, List<Any>) -> Unit,
    ): AsyncDisposable {
        val watcher = synchronized(lock) {
            if (!isLive) {
                throw ScopeDisposedException("Cannot attach watcher to disposed scope \"$name\"")
            }
            DependencyWatcher(this, keyIds, label, setup).also { watchers.add(it) }
        }
        watcher.triggerAsync()
        return { watcher.dispose() }
    }

    private fun triggerSubtreeAsync(keyId: Long) {
        val targets = ArrayList<DependencyWatcher>()
        collectWatchers(keyId, targets)
        for (w in targets) {
            w.triggerAsync()
        }
    }

    private suspend fun notifySubtree(keyId: Long) {
        val targets = ArrayList<DependencyWatcher>()
        collectWatchers(keyId, targets)
        if (targets.isEmpty()) return
        coroutineScope {
            for (w in targets) {
                launch { w.reconcile() }
            }
        }
    }

    private fun collectWatchers(keyId: Long, out: MutableList<DependencyWatcher>) {
        val childSnapshot = synchronized(lock) {
            for (w in watchers) {
                if (w.watchesKey(keyId)) out.add(w)
            }
            children.toList()
        }
        for (child in childSnapshot) {
            child.collectWatchers(keyId, out)
        }
    }

    private fun collectAllWatchers(out: MutableList<DependencyWatcher>) {
        val childSnapshot = synchronized(lock) {
            out.addAll(watchers)
            children.toList()
        }
        for (child in childSnapshot) {
            child.collectAllWatchers(out)
        }
    }

    private fun detachChild(child: Scope) {
        synchronized(lock) { children.remove(child) }
    }

    private suspend fun runCleanupSafely(fn: CleanupFn, context: String) {
        try {
            fn()
        } catch (t: Throwable) {
            reportError(t, context)
        }
    }

    public companion object {
        public fun root(
            name: String = "root",
            dispatcher: CoroutineDispatcher = Dispatchers.Default,
            onError: ErrorHandler? = null,
        ): Scope = Scope(
            name = name,
            parent = null,
            dispatcher = dispatcher,
            onError = onError,
            internalRunner = InternalCleanupRunner(dispatcher),
        )
    }
}
