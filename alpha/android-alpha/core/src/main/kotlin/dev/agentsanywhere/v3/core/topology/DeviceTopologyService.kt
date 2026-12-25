/*
 * Layer 4 pure `DeviceTopologyStateMachine` (locked 1:1 by `native-state-machines.json`) and
 * Cordis-Lite `Scope`-driven `DeviceTopologyService` reconciling per-device child scopes and
 * generated MeshCall RPC plugins under the active `accountScope`.
 *
 * 1:1 mirror of iOS `AAClientCore/Topology/DeviceTopologyService.swift`.
 *
 * Invariants:
 * - Route precedence: `direct_lan > cloud_relay > relayed_lan > offline`.
 * - Anti-detour blocks `cloud_relay` fallback without blocking `direct_lan` or `relayed_lan`.
 * - Strict 1-hop LAN relay: `relayed_lan` requires a reachable relay host that itself has a
 *   direct non-relayed route (`direct_lan` or unblocked `cloud_relay`).
 * - Lock-ordering discipline: internal `lock` guards ONLY `stateMachine` and is NEVER held while
 *   calling `ScopedKeyedRegistry`, `Scope`, or `mountDeviceRpcPlugins`.
 */
package dev.agentsanywhere.v3.core.topology

import dev.agentsanywhere.v3.core.auth.AccountScopeTransition
import dev.agentsanywhere.v3.core.auth.AccountSessionService
import dev.agentsanywhere.v3.core.generated.mountDeviceRpcPlugins
import dev.agentsanywhere.v3.core.scope.Scope
import dev.agentsanywhere.v3.core.scope.ScopeDisposedException
import dev.agentsanywhere.v3.core.scope.ScopedKeyedRegistry
import io.github.t4wefan.meshcall.MeshCallRpc
import java.util.TreeMap
import java.util.TreeSet

public enum class DeviceEffectiveRoute(public val wireValue: String) {
    DirectLan("direct_lan"),
    CloudRelay("cloud_relay"),
    RelayedLan("relayed_lan"),
    Offline("offline"),
    ;

    public val isActive: Boolean
        get() = this != Offline
}

public data class CloudDeviceInput(
    public val deviceId: String,
    public val online: Boolean,
)

public data class DirectLanDeviceInput(
    public val deviceId: String,
    public val reachable: Boolean,
)

public data class RelayedLanPeerInput(
    public val deviceId: String,
    public val relayHostId: String,
    public val reachable: Boolean,
)

public data class TopologyTransition(
    public val routes: Map<String, DeviceEffectiveRoute>,
    public val activeDeviceIds: Set<String>,
    public val changedDeviceIds: Set<String>,
)

/**
 * Pure deterministic multi-path device routing state machine:
 * `direct_lan > cloud_relay > relayed_lan (strict 1-hop) > offline`, with anti-detour protection.
 */
public class DeviceTopologyStateMachine {
    private val cloudOnline = LinkedHashMap<String, Boolean>()
    private val directLanReachable = LinkedHashMap<String, Boolean>()
    private val relayedLanPeers = LinkedHashMap<String, RelayedLanPeerInput>()
    private val antiDetourBlocked = LinkedHashSet<String>()
    private var currentRoutes: Map<String, DeviceEffectiveRoute> = emptyMap()

    public fun routesSnapshot(): Map<String, DeviceEffectiveRoute> = currentRoutes

    public fun activeDeviceIds(): Set<String> =
        currentRoutes.filterValues { it.isActive }.keys.toCollection(TreeSet())

    public fun setCloudDevices(devices: List<CloudDeviceInput>): TopologyTransition {
        cloudOnline.clear()
        for (dev in devices) {
            cloudOnline[dev.deviceId] = dev.online
        }
        return recompute()
    }

    public fun setDirectLanDevices(devices: List<DirectLanDeviceInput>): TopologyTransition {
        directLanReachable.clear()
        for (dev in devices) {
            directLanReachable[dev.deviceId] = dev.reachable
        }
        return recompute()
    }

    public fun setRelayedLanPeers(peers: List<RelayedLanPeerInput>): TopologyTransition {
        relayedLanPeers.clear()
        for (peer in peers) {
            relayedLanPeers[peer.deviceId] = peer
        }
        return recompute()
    }

    public fun setAntiDetourBlocked(deviceId: String, blocked: Boolean): TopologyTransition {
        if (blocked) {
            antiDetourBlocked.add(deviceId)
        } else {
            antiDetourBlocked.remove(deviceId)
        }
        return recompute()
    }

    public fun resetAccount(): TopologyTransition {
        cloudOnline.clear()
        directLanReachable.clear()
        relayedLanPeers.clear()
        antiDetourBlocked.clear()
        return recompute()
    }

    private fun hasDirectNonRelayedRoute(deviceId: String): Boolean {
        if (directLanReachable[deviceId] == true) return true
        return cloudOnline[deviceId] == true && deviceId !in antiDetourBlocked
    }

    private fun computeEffectiveRoute(deviceId: String): DeviceEffectiveRoute {
        if (directLanReachable[deviceId] == true) {
            return DeviceEffectiveRoute.DirectLan
        }
        if (cloudOnline[deviceId] == true && deviceId !in antiDetourBlocked) {
            return DeviceEffectiveRoute.CloudRelay
        }
        val relay = relayedLanPeers[deviceId]
        if (relay != null &&
            relay.reachable &&
            relay.relayHostId != deviceId &&
            hasDirectNonRelayedRoute(relay.relayHostId)
        ) {
            return DeviceEffectiveRoute.RelayedLan
        }
        return DeviceEffectiveRoute.Offline
    }

    private fun recompute(): TopologyTransition {
        val allIds = TreeSet<String>()
        allIds.addAll(cloudOnline.keys)
        allIds.addAll(directLanReachable.keys)
        allIds.addAll(relayedLanPeers.keys)

        val nextRoutes = TreeMap<String, DeviceEffectiveRoute>()
        val active = TreeSet<String>()
        for (id in allIds) {
            val route = computeEffectiveRoute(id)
            nextRoutes[id] = route
            if (route.isActive) {
                active.add(id)
            }
        }

        val changed = TreeSet<String>()
        val compareIds = TreeSet<String>()
        compareIds.addAll(currentRoutes.keys)
        compareIds.addAll(nextRoutes.keys)
        for (id in compareIds) {
            val prev = currentRoutes[id] ?: DeviceEffectiveRoute.Offline
            val next = nextRoutes[id] ?: DeviceEffectiveRoute.Offline
            if (prev != next) {
                changed.add(id)
            }
        }

        currentRoutes = nextRoutes.toMap()
        return TopologyTransition(
            routes = currentRoutes,
            activeDeviceIds = active,
            changedDeviceIds = changed,
        )
    }
}

/**
 * Cordis-Lite Layer 4 device topology domain service.
 *
 * Maintains per-device child [Scope]s inside [ScopedKeyedRegistry] under [AccountSessionService.currentAccountScope],
 * automatically mounting generated device RPC plugins (`RpcKeys.mesh`, `RpcKeys.device`, `RpcKeys.agents`,
 * `RpcKeys.terminals`, `RpcKeys.logs`, `RpcKeys.previews`) whenever a device becomes active, pruning
 * offline/removed devices immediately, and cascading teardown on account rotation or `appScope` disposal.
 */
public class DeviceTopologyService(
    public val appScope: Scope,
    private val accountSession: AccountSessionService,
    private val rpcFactory: (String) -> MeshCallRpc,
) {
    private val lock = Any()
    private val stateMachine = DeviceTopologyStateMachine()
    private val deviceScopes = ScopedKeyedRegistry<String>()

    init {
        val unsubscribe = accountSession.onAccountScopeChanged { transition ->
            handleAccountScopeRotation(transition)
        }
        appScope.onAbort {
            unsubscribe()
            deviceScopes.disposeAll()
        }
    }

    public val activeDeviceIds: Set<String>
        get() = synchronized(lock) { stateMachine.activeDeviceIds() }

    public fun routesSnapshot(): Map<String, DeviceEffectiveRoute> =
        synchronized(lock) { stateMachine.routesSnapshot() }

    public fun effectiveRoute(deviceId: String): DeviceEffectiveRoute =
        synchronized(lock) { stateMachine.routesSnapshot()[deviceId] ?: DeviceEffectiveRoute.Offline }

    public fun deviceScope(deviceId: String): Scope? =
        deviceScopes.scope(deviceId)

    public val activeDeviceScopeCount: Int
        get() = deviceScopes.count

    public fun setCloudDevices(devices: List<CloudDeviceInput>): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setCloudDevices(devices) }
        reconcileDeviceScopes(transition.activeDeviceIds)
        return transition
    }

    public fun setDirectLanDevices(devices: List<DirectLanDeviceInput>): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setDirectLanDevices(devices) }
        reconcileDeviceScopes(transition.activeDeviceIds)
        return transition
    }

    public fun setRelayedLanPeers(peers: List<RelayedLanPeerInput>): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setRelayedLanPeers(peers) }
        reconcileDeviceScopes(transition.activeDeviceIds)
        return transition
    }

    public fun setAntiDetourBlocked(deviceId: String, blocked: Boolean): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setAntiDetourBlocked(deviceId, blocked) }
        reconcileDeviceScopes(transition.activeDeviceIds)
        return transition
    }

    public fun resetAccount(): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.resetAccount() }
        deviceScopes.disposeAll()
        return transition
    }

    private fun handleAccountScopeRotation(@Suppress("UNUSED_PARAMETER") transition: AccountScopeTransition) {
        synchronized(lock) {
            stateMachine.resetAccount()
        }
        deviceScopes.disposeAll()
    }

    private fun reconcileDeviceScopes(activeIds: Set<String>) {
        val parentScope = accountSession.currentAccountScope
        if (parentScope == null || parentScope.isDisposed) {
            deviceScopes.disposeAll()
            return
        }
        deviceScopes.prune(activeIds)
        for (deviceId in activeIds) {
            val pair = deviceScopes.getOrCreate(
                key = deviceId,
                parent = parentScope,
                name = "device:$deviceId",
            ) ?: continue
            val (scope, created) = pair
            if (created) {
                try {
                    mountDeviceRpcPlugins(scope, rpcFactory(deviceId), deviceId)
                } catch (_: ScopeDisposedException) {
                    // Concurrent sign-out / account rotation disposed this device scope mid-mount.
                }
            }
        }
    }
}
