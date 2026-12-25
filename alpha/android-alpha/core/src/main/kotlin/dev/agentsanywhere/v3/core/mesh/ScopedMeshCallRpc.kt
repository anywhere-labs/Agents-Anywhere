/*
 * Scope-bound `MeshCallRpc` decorator tying every unary, client-stream, server-stream, and duplex
 * call to a Cordis-Lite `Scope` lifecycle with zero listener leakage on long-lived scopes.
 *
 * Invariants:
 * - Already-disposed scopes fail fast with `CancellationException` without invoking `inner`.
 * - In-flight `unary` / `clientStream` / `serverStream` / `duplex` calls abort immediately when
 *   `lifecycleScope.disposeAsync()` fires and normalize post-disposal failures into
 *   `CancellationException` so watch/sync loops never treat normal sign-out or navigation as
 *   network errors.
 * - Every `onAbort` listener registered for a call is synchronously detached in `finally` (or when
 *   a duplex ends naturally), preventing listener accumulation across thousands of RPCs on a
 *   long-lived `deviceScope`.
 */
package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.scope.Scope
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

public class ScopedMeshCallRpc private constructor(
    private val inner: MeshCallRpc,
    public val lifecycleScope: Scope,
    @Suppress("UNUSED_PARAMETER") normalized: Boolean,
) : MeshCallRpc {

    public constructor(inner: MeshCallRpc, lifecycleScope: Scope) : this(
        inner = unwrapRedundantScope(inner, lifecycleScope),
        lifecycleScope = lifecycleScope,
        normalized = true,
    )

    override val scope: CoroutineScope
        get() = lifecycleScope.coroutineScope

    override suspend fun unary(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): JsonElement = runScoped {
        inner.unary(service, method, request, options)
    }

    override suspend fun clientStream(
        service: String,
        method: String,
        request: JsonElement,
        items: Flow<JsonElement>,
        options: CallOptions,
    ): JsonElement = runScoped {
        inner.clientStream(service, method, request, items, options)
    }

    override fun serverStream(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): Flow<JsonElement> = channelFlow {
        if (lifecycleScope.isDisposed) {
            throw scopeDisposedCancellation()
        }
        val pump = launch(start = CoroutineStart.LAZY) {
            try {
                inner.serverStream(service, method, request, options).collect { item ->
                    if (lifecycleScope.isDisposed) {
                        throw scopeDisposedCancellation()
                    }
                    send(item)
                }
            } catch (err: Throwable) {
                if (lifecycleScope.isDisposed && err !is CancellationException) {
                    throw scopeDisposedCancellation(err)
                }
                throw err
            }
        }
        val detachAbort = lifecycleScope.onAbort {
            pump.cancel(scopeDisposedCancellation())
        }
        try {
            pump.join()
            if (lifecycleScope.isDisposed) {
                throw scopeDisposedCancellation()
            }
        } finally {
            detachAbort()
        }
    }.buffer(Channel.RENDEZVOUS)

    override suspend fun duplex(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): DuplexCall<JsonElement, JsonElement> {
        val call = runScoped {
            inner.duplex(service, method, request, options)
        }
        if (lifecycleScope.isDisposed) {
            runCatching { call.closeSend() }
            call.cancel()
            throw scopeDisposedCancellation()
        }
        val detachAbort = lifecycleScope.onAbort {
            call.cancel()
        }
        val detachEffect = lifecycleScope.effect {
            runCatching { call.closeSend() }
            call.cancel()
        }
        // Detach listeners automatically if the duplex ends naturally while `lifecycleScope` is live.
        runCatching {
            lifecycleScope.launch {
                try {
                    call.await()
                } catch (_: Throwable) {
                    // Terminal error/cancel ends the duplex; cleanup below still detaches listeners.
                } finally {
                    detachAbort()
                    if (!lifecycleScope.isDisposed) {
                        detachEffect()
                    }
                }
            }
        }.onFailure {
            // Scope disposed concurrently right before launch: abort/effect already handle cleanup.
            detachAbort()
            runCatching { call.closeSend() }
            call.cancel()
            throw scopeDisposedCancellation()
        }
        return call
    }

    override fun withOptions(options: CallOptions): MeshCallRpc =
        ScopedMeshCallRpc(inner.withOptions(options), lifecycleScope, normalized = true)

    private suspend fun <T> runScoped(block: suspend () -> T): T {
        if (lifecycleScope.isDisposed) {
            throw scopeDisposedCancellation()
        }
        return coroutineScope {
            val callJob = async(start = CoroutineStart.LAZY) {
                block()
            }
            val detachAbort = lifecycleScope.onAbort {
                callJob.cancel(scopeDisposedCancellation())
            }
            try {
                callJob.await()
            } catch (err: Throwable) {
                if (lifecycleScope.isDisposed && err !is CancellationException) {
                    throw scopeDisposedCancellation(err)
                }
                throw err
            } finally {
                detachAbort()
            }
        }
    }

    private fun scopeDisposedCancellation(cause: Throwable? = null): CancellationException =
        CancellationException("Scope \"${lifecycleScope.name}\" was disposed", cause)

    private companion object {
        fun unwrapRedundantScope(candidate: MeshCallRpc, targetScope: Scope): MeshCallRpc {
            var current = candidate
            while (current is ScopedMeshCallRpc && isSameOrDescendant(targetScope, current.lifecycleScope)) {
                current = current.inner
            }
            return current
        }

        fun isSameOrDescendant(scope: Scope, potentialAncestor: Scope): Boolean {
            var cursor: Scope? = scope
            while (cursor != null) {
                if (cursor === potentialAncestor) return true
                cursor = cursor.parent
            }
            return false
        }
    }
}
