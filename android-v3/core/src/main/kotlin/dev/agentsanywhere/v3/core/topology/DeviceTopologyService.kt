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
import dev.agentsanywhere.v3.core.generated.AgentsClient
import dev.agentsanywhere.v3.core.generated.DeviceClient
import dev.agentsanywhere.v3.core.generated.LogsClient
import dev.agentsanywhere.v3.core.generated.PreviewsClient
import dev.agentsanywhere.v3.core.generated.RpcKeys
import dev.agentsanywhere.v3.core.generated.TerminalsClient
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

    /**
     * Atomically replaces all topology inputs (cloud, direct LAN, 1-hop relayed LAN, and
     * anti-detour blocks) and computes the final routing transition in a single pass.
     */
    public fun reconcileTopology(
        cloud: List<CloudDeviceInput>,
        directLan: List<DirectLanDeviceInput>,
        relayedLan: List<RelayedLanPeerInput>,
        antiDetourBlocked: Set<String> = emptySet(),
    ): TopologyTransition {
        cloudOnline.clear()
        for (dev in cloud) {
            cloudOnline[dev.deviceId] = dev.online
        }
        directLanReachable.clear()
        for (dev in directLan) {
            directLanReachable[dev.deviceId] = dev.reachable
        }
        relayedLanPeers.clear()
        for (peer in relayedLan) {
            relayedLanPeers[peer.deviceId] = peer
        }
        this.antiDetourBlocked.clear()
        this.antiDetourBlocked.addAll(antiDetourBlocked)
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

    /**
     * Returns the existing live `deviceScope` for [deviceId], or forks & mounts `CordisRpcPlugins`
     * on demand when [deviceId] is currently active in the topology state machine.
     */
    public fun ensureDeviceScope(deviceId: String): Scope? {
        deviceScopes.scope(deviceId)?.let { return it }
        if (!effectiveRoute(deviceId).isActive) return null
        val parentScope = accountSession.currentAccountScope
        if (parentScope == null || parentScope.isDisposed) return null
        return forkAndMountDeviceScope(deviceId, parentScope)
    }

    public fun deviceClient(deviceId: String): DeviceClient? =
        deviceScope(deviceId)?.get(RpcKeys.device)

    public fun agentsClient(deviceId: String): AgentsClient? =
        deviceScope(deviceId)?.get(RpcKeys.agents)

    public fun terminalsClient(deviceId: String): TerminalsClient? =
        deviceScope(deviceId)?.get(RpcKeys.terminals)

    public fun logsClient(deviceId: String): LogsClient? =
        deviceScope(deviceId)?.get(RpcKeys.logs)

    public fun previewsClient(deviceId: String): PreviewsClient? =
        deviceScope(deviceId)?.get(RpcKeys.previews)

    public fun scopedDeviceRpc(deviceId: String): MeshCallRpc? =
        deviceScope(deviceId)?.get(RpcKeys.mesh)

    public val activeDeviceScopeCount: Int
        get() = deviceScopes.count

    public val activeDeviceScopeIds: Set<String>
        get() = deviceScopes.activeKeys

    /**
     * Atomically disposes any existing `deviceScope` for [deviceId] and, if [deviceId] is currently
     * active under a live `accountScope`, forks & mounts a fresh `device:$deviceId` scope with
     * `CordisRpcPlugins`. Returns `null` when [deviceId] is offline or `accountScope` is disposed.
     */
    public fun replaceDeviceScope(deviceId: String): Scope? {
        if (!effectiveRoute(deviceId).isActive) {
            deviceScopes.dispose(deviceId)
            return null
        }
        val parentScope = accountSession.currentAccountScope
        if (parentScope == null || parentScope.isDisposed) {
            deviceScopes.dispose(deviceId)
            return null
        }
        return replaceAndMountDeviceScope(deviceId, parentScope)
    }

    public fun disposeDeviceScope(deviceId: String) {
        deviceScopes.dispose(deviceId)
    }

    public fun disposeAllDeviceScopes() {
        deviceScopes.disposeAll()
    }

    /**
     * Atomically updates cloud, direct LAN, 1-hop relayed LAN, and anti-detour inputs in a single
     * lock acquisition and reconciles `deviceScopes` once without transiently pruning active devices.
     */
    public fun reconcileTopology(
        cloud: List<CloudDeviceInput>,
        directLan: List<DirectLanDeviceInput>,
        relayedLan: List<RelayedLanPeerInput>,
        antiDetourBlocked: Set<String> = emptySet(),
    ): TopologyTransition {
        val transition = synchronized(lock) {
            stateMachine.reconcileTopology(
                cloud = cloud,
                directLan = directLan,
                relayedLan = relayedLan,
                antiDetourBlocked = antiDetourBlocked,
            )
        }
        reconcileDeviceScopes(transition)
        return transition
    }

    public fun setCloudDevices(devices: List<CloudDeviceInput>): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setCloudDevices(devices) }
        reconcileDeviceScopes(transition)
        return transition
    }

    public fun setDirectLanDevices(devices: List<DirectLanDeviceInput>): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setDirectLanDevices(devices) }
        reconcileDeviceScopes(transition)
        return transition
    }

    public fun setRelayedLanPeers(peers: List<RelayedLanPeerInput>): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setRelayedLanPeers(peers) }
        reconcileDeviceScopes(transition)
        return transition
    }

    public fun setAntiDetourBlocked(deviceId: String, blocked: Boolean): TopologyTransition {
        val transition = synchronized(lock) { stateMachine.setAntiDetourBlocked(deviceId, blocked) }
        reconcileDeviceScopes(transition)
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

    private fun reconcileDeviceScopes(transition: TopologyTransition) {
        val parentScope = accountSession.currentAccountScope
        if (parentScope == null || parentScope.isDisposed) {
            deviceScopes.disposeAll()
            return
        }
        deviceScopes.prune(transition.activeDeviceIds)
        for (deviceId in transition.activeDeviceIds) {
            if (deviceId in transition.changedDeviceIds && deviceScopes.contains(deviceId)) {
                // Effective route changed (e.g. cloud_relay <-> direct_lan / relayed_lan):
                // recycle the entire deviceScope atomically so old-route RPCs & watchers tear down cleanly.
                replaceAndMountDeviceScope(deviceId, parentScope)
            } else {
                forkAndMountDeviceScope(deviceId, parentScope)
            }
        }
    }

    private fun replaceAndMountDeviceScope(deviceId: String, parentScope: Scope): Scope? {
        val scope = deviceScopes.replace(
            key = deviceId,
            parent = parentScope,
            name = "device:$deviceId",
        ) ?: return null
        return try {
            mountDeviceRpcPlugins(scope, rpcFactory(deviceId), deviceId)
            scope
        } catch (_: ScopeDisposedException) {
            null
        }
    }

    private fun forkAndMountDeviceScope(deviceId: String, parentScope: Scope): Scope? {
        val pair = deviceScopes.getOrCreate(
            key = deviceId,
            parent = parentScope,
            name = "device:$deviceId",
        ) ?: return null
        val (scope, created) = pair
        if (created) {
            try {
                mountDeviceRpcPlugins(scope, rpcFactory(deviceId), deviceId)
            } catch (_: ScopeDisposedException) {
                // Concurrent sign-out / account rotation disposed this device scope mid-mount.
                return null
            }
        }
        return scope
    }
}
