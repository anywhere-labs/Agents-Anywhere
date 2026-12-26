// Layer 4 pure `DeviceTopologyStateMachine` (locked 1:1 by `native-state-machines.json`) and
// Cordis-Lite `Scope`-driven `DeviceTopologyService` reconciling per-device child scopes and
// generated MeshCall RPC plugins under the active `accountScope`.
//
// 1:1 mirror of Android `:core/topology/DeviceTopologyService.kt`.
//
// Invariants:
// - Route precedence: `direct_lan > cloud_relay > relayed_lan > offline`.
// - Anti-detour blocks `cloud_relay` fallback without blocking `direct_lan` or `relayed_lan`.
// - Strict 1-hop LAN relay: `relayed_lan` requires a reachable relay host that itself has a
//   direct non-relayed route (`direct_lan` or unblocked `cloud_relay`).
// - Lock-ordering discipline: internal `lock` guards ONLY `stateMachine` and is NEVER held while
//   calling `ScopedKeyedRegistry`, `Scope`, or `mountDeviceRpcPlugins`.

import Foundation
import MeshCall

public enum DeviceEffectiveRoute: String, Equatable, Sendable {
    case directLan = "direct_lan"
    case cloudRelay = "cloud_relay"
    case relayedLan = "relayed_lan"
    case offline = "offline"

    public var wireValue: String { rawValue }

    public var isActive: Bool {
        self != .offline
    }
}

public struct CloudDeviceInput: Equatable, Sendable {
    public let deviceID: String
    public let online: Bool

    public init(deviceID: String, online: Bool) {
        self.deviceID = deviceID
        self.online = online
    }
}

public struct DirectLanDeviceInput: Equatable, Sendable {
    public let deviceID: String
    public let reachable: Bool

    public init(deviceID: String, reachable: Bool) {
        self.deviceID = deviceID
        self.reachable = reachable
    }
}

public struct RelayedLanPeerInput: Equatable, Sendable {
    public let deviceID: String
    public let relayHostID: String
    public let reachable: Bool

    public init(deviceID: String, relayHostID: String, reachable: Bool) {
        self.deviceID = deviceID
        self.relayHostID = relayHostID
        self.reachable = reachable
    }
}

public struct TopologyTransition: Equatable, Sendable {
    public let routes: [String: DeviceEffectiveRoute]
    public let activeDeviceIDs: [String]
    public let changedDeviceIDs: [String]

    public init(
        routes: [String: DeviceEffectiveRoute],
        activeDeviceIDs: [String],
        changedDeviceIDs: [String]
    ) {
        self.routes = routes
        self.activeDeviceIDs = activeDeviceIDs
        self.changedDeviceIDs = changedDeviceIDs
    }
}

/// Pure deterministic multi-path device routing state machine:
/// `direct_lan > cloud_relay > relayed_lan (strict 1-hop) > offline`, with anti-detour protection.
public struct DeviceTopologyStateMachine: Equatable, Sendable {
    private var cloudOnline: [String: Bool] = [:]
    private var directLanReachable: [String: Bool] = [:]
    private var relayedLanPeers: [String: RelayedLanPeerInput] = [:]
    private var antiDetourBlocked: Set<String> = []
    private var currentRoutes: [String: DeviceEffectiveRoute] = [:]

    public init() {}

    public func routesSnapshot() -> [String: DeviceEffectiveRoute] {
        currentRoutes
    }

    public func activeDeviceIDs() -> [String] {
        currentRoutes.compactMap { id, route in route.isActive ? id : nil }.sorted()
    }

    @discardableResult
    public mutating func setCloudDevices(_ devices: [CloudDeviceInput]) -> TopologyTransition {
        cloudOnline.removeAll(keepingCapacity: true)
        for dev in devices {
            cloudOnline[dev.deviceID] = dev.online
        }
        return recompute()
    }

    @discardableResult
    public mutating func setDirectLanDevices(_ devices: [DirectLanDeviceInput]) -> TopologyTransition {
        directLanReachable.removeAll(keepingCapacity: true)
        for dev in devices {
            directLanReachable[dev.deviceID] = dev.reachable
        }
        return recompute()
    }

    @discardableResult
    public mutating func setRelayedLanPeers(_ peers: [RelayedLanPeerInput]) -> TopologyTransition {
        relayedLanPeers.removeAll(keepingCapacity: true)
        for peer in peers {
            relayedLanPeers[peer.deviceID] = peer
        }
        return recompute()
    }

    @discardableResult
    public mutating func setAntiDetourBlocked(deviceID: String, blocked: Bool) -> TopologyTransition {
        if blocked {
            antiDetourBlocked.insert(deviceID)
        } else {
            antiDetourBlocked.remove(deviceID)
        }
        return recompute()
    }

    /// Atomically replaces all topology inputs (cloud, direct LAN, 1-hop relayed LAN, and
    /// anti-detour blocks) and computes the final routing transition in a single pass.
    @discardableResult
    public mutating func reconcileTopology(
        cloud: [CloudDeviceInput],
        directLan: [DirectLanDeviceInput],
        relayedLan: [RelayedLanPeerInput],
        antiDetourBlocked: Set<String> = []
    ) -> TopologyTransition {
        cloudOnline.removeAll(keepingCapacity: true)
        for dev in cloud {
            cloudOnline[dev.deviceID] = dev.online
        }
        directLanReachable.removeAll(keepingCapacity: true)
        for dev in directLan {
            directLanReachable[dev.deviceID] = dev.reachable
        }
        relayedLanPeers.removeAll(keepingCapacity: true)
        for peer in relayedLan {
            relayedLanPeers[peer.deviceID] = peer
        }
        self.antiDetourBlocked = antiDetourBlocked
        return recompute()
    }

    @discardableResult
    public mutating func resetAccount() -> TopologyTransition {
        cloudOnline.removeAll()
        directLanReachable.removeAll()
        relayedLanPeers.removeAll()
        antiDetourBlocked.removeAll()
        return recompute()
    }

    private func hasDirectNonRelayedRoute(_ deviceID: String) -> Bool {
        if directLanReachable[deviceID] == true { return true }
        return cloudOnline[deviceID] == true && !antiDetourBlocked.contains(deviceID)
    }

    private func computeEffectiveRoute(_ deviceID: String) -> DeviceEffectiveRoute {
        if directLanReachable[deviceID] == true {
            return .directLan
        }
        if cloudOnline[deviceID] == true && !antiDetourBlocked.contains(deviceID) {
            return .cloudRelay
        }
        if let relay = relayedLanPeers[deviceID],
           relay.reachable,
           relay.relayHostID != deviceID,
           hasDirectNonRelayedRoute(relay.relayHostID)
        {
            return .relayedLan
        }
        return .offline
    }

    private mutating func recompute() -> TopologyTransition {
        var allIDs = Set<String>()
        allIDs.formUnion(cloudOnline.keys)
        allIDs.formUnion(directLanReachable.keys)
        allIDs.formUnion(relayedLanPeers.keys)

        var nextRoutes: [String: DeviceEffectiveRoute] = [:]
        var active: [String] = []
        for id in allIDs.sorted() {
            let route = computeEffectiveRoute(id)
            nextRoutes[id] = route
            if route.isActive {
                active.append(id)
            }
        }

        var compareIDs = Set<String>(currentRoutes.keys)
        compareIDs.formUnion(nextRoutes.keys)
        var changed: [String] = []
        for id in compareIDs.sorted() {
            let prev = currentRoutes[id] ?? .offline
            let next = nextRoutes[id] ?? .offline
            if prev != next {
                changed.append(id)
            }
        }

        currentRoutes = nextRoutes
        return TopologyTransition(
            routes: currentRoutes,
            activeDeviceIDs: active,
            changedDeviceIDs: changed
        )
    }
}

/// Cordis-Lite Layer 4 device topology domain service.
///
/// Maintains per-device child `Scope`s inside `ScopedKeyedRegistry<String>` under
/// `AccountSessionService.currentAccountScope`, automatically mounting generated device RPC plugins
/// (`RpcKeys.mesh`, `RpcKeys.device`, `RpcKeys.agents`, `RpcKeys.terminals`, `RpcKeys.logs`,
/// `RpcKeys.previews`) whenever a device becomes active, pruning offline/removed devices immediately,
/// and cascading teardown on account rotation or `appScope` disposal.
public final class DeviceTopologyService: @unchecked Sendable {
    public let appScope: Scope
    private let accountSession: AccountSessionService
    private let rpcFactory: @Sendable (String) -> any MeshCallRPC
    private let lock = NSLock()
    private var stateMachine = DeviceTopologyStateMachine()
    private let deviceScopes = ScopedKeyedRegistry<String>()

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        rpcFactory: @escaping @Sendable (String) -> any MeshCallRPC
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.rpcFactory = rpcFactory
        let unsubscribe = accountSession.onAccountScopeChanged { [weak self] transition in
            self?.handleAccountScopeRotation(transition)
        }
        appScope.onAbort { [weak self] in
            unsubscribe()
            self?.deviceScopes.disposeAll()
        }
    }

    public var activeDeviceIDs: [String] {
        lock.withLock { stateMachine.activeDeviceIDs() }
    }

    public func routesSnapshot() -> [String: DeviceEffectiveRoute] {
        lock.withLock { stateMachine.routesSnapshot() }
    }

    public func effectiveRoute(for deviceID: String) -> DeviceEffectiveRoute {
        lock.withLock { stateMachine.routesSnapshot()[deviceID] ?? .offline }
    }

    public func deviceScope(for deviceID: String) -> Scope? {
        deviceScopes.scope(for: deviceID)
    }

    /// Returns the existing live `deviceScope` for `deviceID`, or forks & mounts `CordisRpcPlugins`
    /// on demand when `deviceID` is currently active in the topology state machine.
    public func ensureDeviceScope(for deviceID: String) -> Scope? {
        if let existing = deviceScopes.scope(for: deviceID) {
            return existing
        }
        guard effectiveRoute(for: deviceID).isActive,
              let parentScope = accountSession.currentAccountScope,
              !parentScope.isDisposed
        else {
            return nil
        }
        return forkAndMountDeviceScope(deviceID: deviceID, parentScope: parentScope)
    }

    public func deviceClient(for deviceID: String) -> DeviceClient? {
        deviceScope(for: deviceID)?.get(RpcKeys.device)
    }

    public func agentsClient(for deviceID: String) -> AgentsClient? {
        deviceScope(for: deviceID)?.get(RpcKeys.agents)
    }

    public func terminalsClient(for deviceID: String) -> TerminalsClient? {
        deviceScope(for: deviceID)?.get(RpcKeys.terminals)
    }

    public func logsClient(for deviceID: String) -> LogsClient? {
        deviceScope(for: deviceID)?.get(RpcKeys.logs)
    }

    public func previewsClient(for deviceID: String) -> PreviewsClient? {
        deviceScope(for: deviceID)?.get(RpcKeys.previews)
    }

    public func scopedDeviceRPC(for deviceID: String) -> (any MeshCallRPC)? {
        deviceScope(for: deviceID)?.get(RpcKeys.mesh)
    }

    public var activeDeviceScopeCount: Int {
        deviceScopes.count
    }

    public var activeDeviceScopeIDs: Set<String> {
        deviceScopes.activeKeys
    }

    /// Atomically disposes any existing `deviceScope` for `deviceID` and, if `deviceID` is currently
    /// active under a live `accountScope`, forks & mounts a fresh `device:<id>` scope with
    /// `CordisRpcPlugins`. Returns `nil` when `deviceID` is offline or `accountScope` is disposed.
    @discardableResult
    public func replaceDeviceScope(for deviceID: String) -> Scope? {
        guard effectiveRoute(for: deviceID).isActive,
              let parentScope = accountSession.currentAccountScope,
              !parentScope.isDisposed
        else {
            deviceScopes.dispose(for: deviceID)
            return nil
        }
        return replaceAndMountDeviceScope(deviceID: deviceID, parentScope: parentScope)
    }

    public func disposeDeviceScope(for deviceID: String) {
        deviceScopes.dispose(for: deviceID)
    }

    public func disposeAllDeviceScopes() {
        deviceScopes.disposeAll()
    }

    /// Atomically updates cloud, direct LAN, 1-hop relayed LAN, and anti-detour inputs in a single
    /// lock acquisition and reconciles `deviceScopes` once without transiently pruning active devices.
    @discardableResult
    public func reconcileTopology(
        cloud: [CloudDeviceInput],
        directLan: [DirectLanDeviceInput],
        relayedLan: [RelayedLanPeerInput],
        antiDetourBlocked: Set<String> = []
    ) -> TopologyTransition {
        let transition = lock.withLock {
            stateMachine.reconcileTopology(
                cloud: cloud,
                directLan: directLan,
                relayedLan: relayedLan,
                antiDetourBlocked: antiDetourBlocked
            )
        }
        reconcileDeviceScopes(transition: transition)
        return transition
    }

    @discardableResult
    public func setCloudDevices(_ devices: [CloudDeviceInput]) -> TopologyTransition {
        let transition = lock.withLock { stateMachine.setCloudDevices(devices) }
        reconcileDeviceScopes(transition: transition)
        return transition
    }

    @discardableResult
    public func setDirectLanDevices(_ devices: [DirectLanDeviceInput]) -> TopologyTransition {
        let transition = lock.withLock { stateMachine.setDirectLanDevices(devices) }
        reconcileDeviceScopes(transition: transition)
        return transition
    }

    @discardableResult
    public func setRelayedLanPeers(_ peers: [RelayedLanPeerInput]) -> TopologyTransition {
        let transition = lock.withLock { stateMachine.setRelayedLanPeers(peers) }
        reconcileDeviceScopes(transition: transition)
        return transition
    }

    @discardableResult
    public func setAntiDetourBlocked(deviceID: String, blocked: Bool) -> TopologyTransition {
        let transition = lock.withLock { stateMachine.setAntiDetourBlocked(deviceID: deviceID, blocked: blocked) }
        reconcileDeviceScopes(transition: transition)
        return transition
    }

    @discardableResult
    public func resetAccount() -> TopologyTransition {
        let transition = lock.withLock { stateMachine.resetAccount() }
        deviceScopes.disposeAll()
        return transition
    }

    private func handleAccountScopeRotation(_ transition: AccountScopeTransition) {
        lock.withLock {
            _ = stateMachine.resetAccount()
        }
        deviceScopes.disposeAll()
    }

    private func reconcileDeviceScopes(transition: TopologyTransition) {
        guard let parentScope = accountSession.currentAccountScope, !parentScope.isDisposed else {
            deviceScopes.disposeAll()
            return
        }
        let activeIDs = Set(transition.activeDeviceIDs)
        let changedIDs = Set(transition.changedDeviceIDs)
        deviceScopes.prune(keeping: activeIDs)
        for deviceID in transition.activeDeviceIDs {
            if changedIDs.contains(deviceID) && deviceScopes.contains(deviceID) {
                // Effective route changed (e.g. cloud_relay <-> direct_lan / relayed_lan):
                // recycle the entire deviceScope atomically so old-route RPCs & watchers tear down cleanly.
                _ = replaceAndMountDeviceScope(deviceID: deviceID, parentScope: parentScope)
            } else {
                _ = forkAndMountDeviceScope(deviceID: deviceID, parentScope: parentScope)
            }
        }
    }

    private func replaceAndMountDeviceScope(deviceID: String, parentScope: Scope) -> Scope? {
        guard let scope = deviceScopes.replace(
            for: deviceID,
            under: parentScope,
            name: "device:\(deviceID)"
        ) else {
            return nil
        }
        do {
            try mountDeviceRpcPlugins(scope, rpc: rpcFactory(deviceID), deviceID: deviceID)
            return scope
        } catch {
            return nil
        }
    }

    private func forkAndMountDeviceScope(deviceID: String, parentScope: Scope) -> Scope? {
        guard let (scope, created) = deviceScopes.getOrCreate(
            for: deviceID,
            under: parentScope,
            name: "device:\(deviceID)"
        ) else {
            return nil
        }
        if created {
            do {
                try mountDeviceRpcPlugins(scope, rpc: rpcFactory(deviceID), deviceID: deviceID)
            } catch {
                // Concurrent sign-out / account rotation disposed this device scope mid-mount.
                return nil
            }
        }
        return scope
    }
}
