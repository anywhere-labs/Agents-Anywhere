package dev.agentsanywhere.v3.core.topology

import dev.agentsanywhere.v3.core.lan.LanEndpoint
import dev.agentsanywhere.v3.core.lan.LanHelloPayload
import dev.agentsanywhere.v3.core.lan.LanOpenedTunnel
import dev.agentsanywhere.v3.core.mesh.LanDeviceRoute
import dev.agentsanywhere.v3.core.mesh.LanDeviceRouteResolver
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException

/**
 * Per-`DeviceTunnelPool` [LanDeviceRouteResolver] bound to a specific [boundAccountScope].
 *
 * Prevents a stale tunnel pool from a previously exited LAN-only workspace (or prior account)
 * from delivering late `onDirectLanConnected` / `onDirectLanFailed` callbacks into a freshly
 * re-entered workspace's new `accountScope`.
 */
public class ScopedLanDeviceRouteResolver(
    private val boundAccountScope: Scope,
    private val resolveRoute: (String) -> LanDeviceRoute?,
    private val currentPeerScope: (String) -> Scope?,
    private val onConnected: (
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        latencyMs: Long,
        hello: LanHelloPayload,
        opened: LanOpenedTunnel,
        expectedScope: Scope,
    ) -> Unit,
    private val onFailed: (
        peerDeviceId: String,
        err: Throwable,
        revoked: Boolean,
        expectedScope: Scope,
    ) -> Unit,
) : LanDeviceRouteResolver {
    override fun resolve(deviceId: String): LanDeviceRoute? =
        if (boundAccountScope.isDisposed) null else resolveRoute(deviceId)

    override fun onDirectLanConnected(
        peerDeviceId: String,
        winningEndpoint: LanEndpoint,
        latencyMs: Long,
        hello: LanHelloPayload,
        opened: LanOpenedTunnel,
    ) {
        if (boundAccountScope.isDisposed) return
        val targetScope = resolveLiveTargetScope(peerDeviceId) ?: return
        try {
            targetScope.launch {
                if (boundAccountScope.isDisposed || targetScope.isDisposed) return@launch
                onConnected(peerDeviceId, winningEndpoint, latencyMs, hello, opened, targetScope)
            }
        } catch (_: ScopeDisposedException) {
            // Bound scope disposed concurrently; ignore safely.
        }
    }

    override fun onDirectLanFailed(peerDeviceId: String, err: Throwable, revoked: Boolean) {
        if (boundAccountScope.isDisposed) return
        val targetScope = resolveLiveTargetScope(peerDeviceId) ?: return
        try {
            targetScope.launch {
                if (boundAccountScope.isDisposed || targetScope.isDisposed) return@launch
                onFailed(peerDeviceId, err, revoked, targetScope)
            }
        } catch (_: ScopeDisposedException) {
            // Bound scope disposed concurrently; ignore safely.
        }
    }

    private fun resolveLiveTargetScope(peerDeviceId: String): Scope? {
        if (boundAccountScope.isDisposed) return null
        return currentPeerScope(peerDeviceId)
            ?.takeIf { it.isLive && it.parent === boundAccountScope }
            ?: boundAccountScope.takeIf { it.isLive }
    }
}
