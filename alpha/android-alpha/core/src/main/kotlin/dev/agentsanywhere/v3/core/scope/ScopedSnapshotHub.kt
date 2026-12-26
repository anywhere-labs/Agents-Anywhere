/*
 * Reusable Layer 1 lock-ordered, zero-TOCTOU `Scope`-bound snapshot/event fan-out hub.
 *
 * 1:1 symmetric with iOS `AAClientCore/Scope/ScopedSnapshotHub.swift`.
 *
 * Guarantees:
 * - Strict acyclic lock order: `entry.serialLock -> entry.stateLock -> hub.lock`.
 * - Per-entry `serialLock` (`ReentrantLock`) serializes concurrent `emit()` deliveries so
 *   `deliveringThreadId` cannot be clobbered while a callback re-entrantly triggers `scope.dispose()`.
 * - Optional monotonic [revisionOf] guard drops stale or duplicate revisions inside `serialLock`
 *   so every subscriber observes strictly increasing revisions even under concurrent emitters.
 * - Zero callbacks execute after `scope.dispose()` returns (`scope.onAbort` synchronous deactivation
 *   + `scope.effect { awaitDrain() }` in-flight delivery drain).
 */
package dev.agentsanywhere.v3.core.scope

import kotlinx.coroutines.CompletableDeferred
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

public class ScopedSnapshotHub<T>(
    private val onError: ((Throwable, String) -> Unit)? = null,
    private val revisionOf: ((T) -> Long)? = null,
) {
    private class Entry<T>(
        val id: Long,
        val scope: Scope,
        val callback: (T) -> Unit,
    ) {
        var active: Boolean = true
        var detachAbort: Disposable? = null
        var detachEffect: Disposable? = null

        private val serialLock = ReentrantLock()
        private val stateLock = Any()
        private var deactivated: Boolean = false
        private var inFlightCount: Int = 0
        private var deliveringThreadId: Long = -1L
        private var lastDeliveredRevision: Long? = null
        private val drainWaiters = mutableListOf<CompletableDeferred<Unit>>()

        fun deliver(
            value: T,
            isHubOpen: () -> Boolean,
            revisionOf: ((T) -> Long)?,
            onError: ((Throwable, String) -> Unit)?,
        ) {
            serialLock.withLock {
                val threadId = Thread.currentThread().id
                val rev = revisionOf?.invoke(value)
                val shouldRun = synchronized(stateLock) {
                    if (deactivated || scope.isDisposed || !isHubOpen()) {
                        false
                    } else if (rev != null && lastDeliveredRevision != null && rev <= lastDeliveredRevision!!) {
                        false
                    } else {
                        if (rev != null) {
                            lastDeliveredRevision = rev
                        }
                        inFlightCount += 1
                        deliveringThreadId = threadId
                        true
                    }
                }
                if (!shouldRun) return
                try {
                    callback(value)
                } catch (err: Throwable) {
                    onError?.invoke(err, "ScopedSnapshotHub")
                } finally {
                    val waiters = synchronized(stateLock) {
                        inFlightCount -= 1
                        if (inFlightCount == 0) {
                            deliveringThreadId = -1L
                            val copy = drainWaiters.toList()
                            drainWaiters.clear()
                            copy
                        } else {
                            emptyList()
                        }
                    }
                    for (w in waiters) w.complete(Unit)
                }
            }
        }

        fun deactivate() {
            synchronized(stateLock) { deactivated = true }
        }

        suspend fun awaitDrain() {
            val waiter = synchronized(stateLock) {
                deactivated = true
                if (inFlightCount == 0 || deliveringThreadId == Thread.currentThread().id) {
                    null
                } else {
                    CompletableDeferred<Unit>().also { drainWaiters.add(it) }
                }
            }
            waiter?.await()
        }
    }

    private val lock = Any()
    private val nextId = AtomicLong(1L)
    private var closed = false
    private val entries = LinkedHashMap<Long, Entry<T>>()

    public val activeCount: Int
        get() = synchronized(lock) { entries.size }

    private fun isOpen(): Boolean = synchronized(lock) { !closed }

    public fun watch(scope: Scope, initialValue: T? = null, callback: (T) -> Unit): Disposable {
        if (scope.isDisposed) return {}
        val entry = synchronized(lock) {
            if (closed || scope.isDisposed) return {}
            val id = nextId.getAndIncrement()
            Entry(id, scope, callback).also { entries[id] = it }
        }
        val abortHandle = scope.onAbort {
            synchronized(lock) {
                if (entry.active) {
                    entry.active = false
                    entry.detachAbort = null
                    entries.remove(entry.id)
                }
            }
            entry.deactivate()
        }
        val effectHandle = scope.effect {
            synchronized(lock) {
                if (entry.active) {
                    entry.active = false
                    entries.remove(entry.id)
                }
                entry.detachEffect = null
            }
            entry.awaitDrain()
        }
        val disposedEarly = synchronized(lock) {
            if (!closed && entry.active && !scope.isDisposed) {
                entry.detachAbort = abortHandle
                entry.detachEffect = effectHandle
                false
            } else {
                entry.active = false
                entries.remove(entry.id)
                true
            }
        }
        if (disposedEarly) {
            entry.deactivate()
            abortHandle()
            effectHandle()
            return {}
        }
        if (initialValue != null) entry.deliver(initialValue, ::isOpen, revisionOf, onError)
        return {
            val detaches = synchronized(lock) {
                if (!entry.active) return@synchronized null to null
                entry.active = false
                val dAbort = entry.detachAbort
                val dEffect = entry.detachEffect
                entry.detachAbort = null
                entry.detachEffect = null
                entries.remove(entry.id)
                dAbort to dEffect
            }
            entry.deactivate()
            detaches.first?.invoke()
            detaches.second?.invoke()
        }
    }

    public fun emit(value: T) {
        val targets = synchronized(lock) {
            if (closed) emptyList() else entries.values.filter { it.active && !it.scope.isDisposed }
        }
        for (entry in targets) entry.deliver(value, ::isOpen, revisionOf, onError)
    }

    public fun close() {
        val (list, handles) = synchronized(lock) {
            if (closed) return
            closed = true
            val copy = entries.values.toList()
            val hs = ArrayList<Disposable>(copy.size * 2)
            for (e in copy) {
                e.active = false
                e.detachAbort?.let(hs::add)
                e.detachEffect?.let(hs::add)
                e.detachAbort = null
                e.detachEffect = null
            }
            entries.clear()
            copy to hs
        }
        list.forEach { it.deactivate() }
        handles.forEach { it() }
    }
}
