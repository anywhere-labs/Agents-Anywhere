/*
 * Cordis-Lite v0.3 peripheral `ClockService` contract, real system driver (`SystemClockService`),
 * and deterministic 0ms test driver (`FakeClockService`).
 *
 * Invariants:
 * - `sleep(ms, scope)` aborts immediately when `scope` is already disposed or when
 *   `scope.disposeAsync()` fires mid-sleep, always detaching `onAbort` in `finally` (zero leaks).
 * - `FakeClockService.advanceBy(ms)` advances wall (`nowMs`) and monotonic (`monotonicMs`) clocks
 *   together and wakes due sleepers in strict ascending `(deadline, registrationOrder)` order.
 */
package dev.agentsanywhere.v3.core.services

import dev.agentsanywhere.v3.core.scope.Scope
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume

public interface ClockService {
    /** Wall-clock Unix epoch time in milliseconds. */
    public fun nowMs(): Long

    /** Strictly monotonic elapsed time in milliseconds (for backoff/elapsed measurement). */
    public fun monotonicMs(): Long

    /** Suspends for [ms] milliseconds, aborting immediately if [scope] or caller is cancelled. */
    public suspend fun sleep(ms: Long, scope: Scope? = null)
}

/** Formats [ClockService.nowMs] as an RFC-3339 / ISO-8601 UTC timestamp string. */
public fun ClockService.nowIso(): String = java.time.Instant.ofEpochMilli(nowMs()).toString()

public class SystemClockService : ClockService {
    override fun nowMs(): Long = System.currentTimeMillis()

    override fun monotonicMs(): Long = System.nanoTime() / 1_000_000L

    override suspend fun sleep(ms: Long, scope: Scope?) {
        if (scope?.isDisposed == true) {
            throw CancellationException("Scope \"${scope.name}\" is disposed")
        }
        if (ms <= 0L) return
        if (scope == null) {
            delay(ms)
            return
        }
        coroutineScope {
            val sleeper = async(start = CoroutineStart.LAZY) { delay(ms) }
            val detachAbort = scope.onAbort {
                sleeper.cancel(CancellationException("Scope \"${scope.name}\" was disposed"))
            }
            try {
                sleeper.await()
            } finally {
                detachAbort()
            }
        }
    }
}

public class FakeClockService(
    initialNowMs: Long = 1_700_000_000_000L,
    initialMonotonicMs: Long = 0L,
) : ClockService {
    private class SleepWaiter(
        val id: Long,
        val deadlineMonotonicMs: Long,
        val continuation: CancellableContinuation<Unit>,
        val detachAbort: () -> Unit,
    )

    private val lock = Any()
    private val nextId = AtomicLong(1L)
    private var wallNowMs: Long = initialNowMs
    private var monoNowMs: Long = initialMonotonicMs
    private val waiters = ArrayList<SleepWaiter>()

    public val pendingSleepCount: Int
        get() = synchronized(lock) { waiters.size }

    override fun nowMs(): Long = synchronized(lock) { wallNowMs }

    override fun monotonicMs(): Long = synchronized(lock) { monoNowMs }

    /**
     * Advances both wall-clock [nowMs] and monotonic [monotonicMs] by [ms] and wakes every
     * suspended [sleep] whose deadline is now `<= monotonicMs` in strict ascending order.
     */
    public fun advanceBy(ms: Long) {
        require(ms >= 0L) { "advanceBy ms must be non-negative (got $ms)" }
        val due = synchronized(lock) {
            wallNowMs += ms
            monoNowMs += ms
            val ready = waiters
                .filter { it.deadlineMonotonicMs <= monoNowMs }
                .sortedWith(compareBy<SleepWaiter> { it.deadlineMonotonicMs }.thenBy { it.id })
            if (ready.isNotEmpty()) {
                val readyIds = ready.mapTo(HashSet()) { it.id }
                waiters.removeAll { it.id in readyIds }
            }
            ready
        }
        for (waiter in due) {
            waiter.detachAbort()
            if (waiter.continuation.isActive) {
                waiter.continuation.resume(Unit)
            }
        }
    }

    /** Adjusts wall-clock [nowMs] independently (e.g. to test NTP / clock-skew scenarios). */
    public fun setWallTimeMs(epochMs: Long) {
        synchronized(lock) { wallNowMs = epochMs }
    }

    override suspend fun sleep(ms: Long, scope: Scope?) {
        if (scope?.isDisposed == true) {
            throw CancellationException("Scope \"${scope.name}\" is disposed")
        }
        if (ms <= 0L) return
        val waiterId = nextId.getAndIncrement()
        suspendCancellableCoroutine<Unit> { cont ->
            var detachRef: (() -> Unit)? = null
            val waiter = synchronized(lock) {
                if (scope?.isDisposed == true) {
                    null
                } else {
                    val deadline = monoNowMs + ms
                    SleepWaiter(
                        id = waiterId,
                        deadlineMonotonicMs = deadline,
                        continuation = cont,
                        detachAbort = { detachRef?.invoke() },
                    ).also { waiters.add(it) }
                }
            }
            if (waiter == null) {
                cont.cancel(CancellationException("Scope \"${scope?.name}\" was disposed"))
                return@suspendCancellableCoroutine
            }

            val detachAbort = scope?.onAbort {
                val removed = synchronized(lock) { waiters.removeAll { it.id == waiterId } }
                if (removed && cont.isActive) {
                    cont.cancel(CancellationException("Scope \"${scope.name}\" was disposed"))
                }
            }
            detachRef = detachAbort

            cont.invokeOnCancellation {
                synchronized(lock) { waiters.removeAll { it.id == waiterId } }
                detachAbort?.invoke()
            }
        }
    }
}
