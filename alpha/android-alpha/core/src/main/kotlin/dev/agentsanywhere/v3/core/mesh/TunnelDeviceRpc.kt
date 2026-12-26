/*
 * Standard `MeshCallRpc` facade backed by a pooled `DeviceTunnelPool` for a single target `deviceId`
 * (isomorphic with Web `createTunnelDeviceRpc` and iOS `TunnelDeviceRPC`).
 *
 * Invariants:
 * - Unary calls delegate through `DeviceTunnelPool.withTunnel` with centralized idempotency /
 *   `preDispatchOnly` safety (`DeviceBusinessServices.isPostDispatchRetrySafe`), preserving
 *   anti-downgrade `PairingException`s and zero-retry `client_revoked` eviction.
 * - Single-flight handshake isolation is preserved by `DeviceTunnelPool.tunnel`: cancelling one
 *   caller never aborts another caller's shared tunnel handshake.
 * - `serverStream` performs one transparent stale-tunnel refresh ONLY before the first item is
 *   emitted; once streaming has started, errors propagate (with remote E2EE revocation detection)
 *   so outer watch loops control snapshot resync cleanly.
 */
package dev.agentsanywhere.v3.core.mesh

import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.security.PairingException
import io.github.t4wefan.meshcall.CallOptions
import io.github.t4wefan.meshcall.DuplexCall
import io.github.t4wefan.meshcall.MeshCallRpc
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.serialization.json.JsonElement

public class TunnelDeviceRpc(
    private val pool: DeviceTunnelPool,
    public val deviceId: String,
    private val defaultOptions: CallOptions = CallOptions.DEFAULT,
    private val ownerScope: Scope = pool.connectScope,
) : MeshCallRpc {
    override val scope: CoroutineScope
        get() = ownerScope.coroutineScope

    override suspend fun unary(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): JsonElement {
        val merged = resolveOptions(options)
        val preDispatchOnly = DeviceTunnelPool.isPreDispatchOnlyUnary(service, method, request, merged)
        return pool.withTunnel(deviceId, preDispatchOnly = preDispatchOnly) { pooled ->
            pooled.rpc.unary(service, method, request, merged)
        }
    }

    override suspend fun clientStream(
        service: String,
        method: String,
        request: JsonElement,
        items: Flow<JsonElement>,
        options: CallOptions,
    ): JsonElement {
        val merged = resolveOptions(options)
        return pool.withTunnel(deviceId, preDispatchOnly = true) { pooled ->
            pooled.rpc.clientStream(service, method, request, items, merged)
        }
    }

    override fun serverStream(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): Flow<JsonElement> = flow {
        val merged = resolveOptions(options)
        var emittedAny = false
        val first = pool.tunnel(deviceId)
        try {
            first.rpc.serverStream(service, method, request, merged).collect { item ->
                emittedAny = true
                emit(item)
            }
            return@flow
        } catch (err: Throwable) {
            if (err is CancellationException) throw err
            val classified = pool.handleActiveStreamError(
                deviceId = deviceId,
                pooledId = first.id,
                err = err,
                encrypted = first.info.encrypted,
                pinnedPub = first.info.pinnedPub,
            )
            if (classified is PairingException) throw classified
            if (emittedAny || !pool.isRefreshableTunnelError(classified, first)) {
                throw classified
            }
            pool.invalidate(deviceId, ifMatching = first.id)
        }

        val fresh = pool.tunnel(deviceId)
        try {
            fresh.rpc.serverStream(service, method, request, merged).collect { item ->
                emit(item)
            }
        } catch (err: Throwable) {
            if (err is CancellationException) throw err
            throw pool.handleActiveStreamError(
                deviceId = deviceId,
                pooledId = fresh.id,
                err = err,
                encrypted = fresh.info.encrypted,
                pinnedPub = fresh.info.pinnedPub,
            )
        }
    }

    override suspend fun duplex(
        service: String,
        method: String,
        request: JsonElement,
        options: CallOptions,
    ): DuplexCall<JsonElement, JsonElement> {
        val merged = resolveOptions(options)
        return pool.withTunnel(deviceId, preDispatchOnly = true) { pooled ->
            pooled.rpc.duplex(service, method, request, merged)
        }
    }

    override fun withOptions(options: CallOptions): MeshCallRpc =
        TunnelDeviceRpc(
            pool = pool,
            deviceId = deviceId,
            defaultOptions = defaultOptions.merge(options),
            ownerScope = ownerScope,
        )

    private fun resolveOptions(callOptions: CallOptions): CallOptions {
        val base = pool.clientCallOptions().merge(defaultOptions).merge(callOptions)
        return if (base.instance == null) base.withInstance(deviceId) else base
    }
}
