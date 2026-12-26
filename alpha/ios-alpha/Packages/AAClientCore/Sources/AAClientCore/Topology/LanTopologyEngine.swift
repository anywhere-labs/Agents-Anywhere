// Pure Core `LanTopologyEngine` (Cordis-Lite Layer 4, owned by `AppKernel`).
//
// 1:1 symmetric with Android `:core/topology/LanTopologyEngine.kt`.
// Models, stateless unified projector, and zero-TOCTOU watcher hub live in `LanTopologyModels.swift`.

import Foundation

/// Pure Core LAN & 1-hop relay topology engine owned by `AppKernel`.
public final class LanTopologyEngine: @unchecked Sendable {
    public typealias OpenPeerTunnelHandler = @Sendable (_ deviceID: String, _ forceRefresh: Bool) async throws -> Void
    public typealias FetchLanJumpPeersHandler = @Sendable (_ hostDeviceID: String) async throws -> LanPeersListResult

    private final class RefreshResultCollector: @unchecked Sendable {
        private let lock = NSLock()
        private var removed = Set<String>()
        private var newlyOnline = Set<String>()
        private var changed = false

        func merge(removed: Set<String>, newlyOnline: Set<String>, changed: Bool) {
            lock.withLock {
                self.removed.formUnion(removed)
                self.newlyOnline.formUnion(newlyOnline)
                if changed { self.changed = true }
            }
        }

        func snapshot() -> (removed: Set<String>, newlyOnline: Set<String>, changed: Bool) {
            lock.withLock { (removed, newlyOnline, changed) }
        }
    }

    private let appScope: Scope
    private let accountSession: AccountSessionService
    private let lanStore: LanDeviceStore
    private let deviceTrust: any DeviceTrustDomain
    private let deviceTopology: DeviceTopologyService
    private let tunnels: DeviceTunnelPool
    private let clock: any ClockService
    private let openPeerTunnelHandler: OpenPeerTunnelHandler?
    private let fetchLanJumpPeersHandler: FetchLanJumpPeersHandler?

    private let lock = NSLock()
    private let snapshotHub = ScopedSnapshotHub<LanTopologySnapshot>(revisionOf: { $0.revision })
    private let peerScopes = ScopedKeyedRegistry<String>()
    private var cloudLanListUnsupported: Set<String> = []

    private var cloudDevicesState: [ListDevicesResponseDeviceRecord] = []
    private var lanDirectDevicesState: [LanDirectDeviceRecord] = []
    private var lanDirectStatusState: [String: LanDirectConnectionStatus] = [:]
    private var lanDirectPresenceState: [String: String] = [:]
    private var lanRelayedPeersByHostState: [String: [LanRelayedDeviceMeta]] = [:]
    private var cloudRelayedPeersByHostState: [String: [LanRelayedDeviceMeta]] = [:]
    private var lanRelayedPeersState: [String: LanRelayedDeviceMeta] = [:]
    private var previewModeOverride: AccountLifecycleStatus?
    private var revisionState: UInt64 = 0
    private var currentSnapshot: LanTopologySnapshot = LanTopologySnapshot()
    private var lastAccountEpoch: Int64
    private var customDisplayNameResolver: (@Sendable (String) -> String?)?
    private var customSuspendedProvider: (@Sendable () -> Bool)?
    private var suspendedState: Bool = false

    public init(
        appScope: Scope,
        accountSession: AccountSessionService,
        lanStore: LanDeviceStore,
        deviceTrust: any DeviceTrustDomain,
        deviceTopology: DeviceTopologyService,
        tunnels: DeviceTunnelPool,
        clock: any ClockService,
        openPeerTunnel: OpenPeerTunnelHandler? = nil,
        fetchLanJumpPeers: FetchLanJumpPeersHandler? = nil,
        displayNameResolver: (@Sendable (String) -> String?)? = nil,
        isSuspendedProvider: (@Sendable () -> Bool)? = nil
    ) {
        self.appScope = appScope
        self.accountSession = accountSession
        self.lanStore = lanStore
        self.deviceTrust = deviceTrust
        self.deviceTopology = deviceTopology
        self.tunnels = tunnels
        self.clock = clock
        self.openPeerTunnelHandler = openPeerTunnel
        self.fetchLanJumpPeersHandler = fetchLanJumpPeers
        self.customDisplayNameResolver = displayNameResolver
        self.customSuspendedProvider = isSuspendedProvider
        self.lastAccountEpoch = accountSession.snapshot.accountEpoch

        _ = recomputeLockedAndPublish(syncDomain: false)

        let accountSub = accountSession.onAccountScopeChanged { [weak self] transition in
            guard let self else { return }
            let rotated: Bool = self.lock.withLock {
                if transition.snapshot.accountEpoch > self.lastAccountEpoch {
                    self.lastAccountEpoch = transition.snapshot.accountEpoch
                    return true
                }
                return false
            }
            if rotated { _ = self.resetForScopeRotation() } else { _ = self.recomputeUnifiedDevices() }
        }
        _ = appScope.onAbort { [weak self] in
            accountSub()
            guard let self else { return }
            self.peerScopes.disposeAll()
            self.lock.withLock { self.cloudLanListUnsupported.removeAll() }
            self.snapshotHub.close()
        }
    }

    public var snapshot: LanTopologySnapshot { lock.withLock { currentSnapshot } }
    public var activeWatcherCount: Int { snapshotHub.activeCount }

    public func setDisplayNameResolver(_ resolver: (@Sendable (String) -> String?)?) {
        lock.withLock { customDisplayNameResolver = resolver }
    }

    public func setSuspendedProvider(_ provider: (@Sendable () -> Bool)?) {
        lock.withLock { customSuspendedProvider = provider }
    }

    public func setSuspended(_ suspended: Bool) {
        lock.withLock { suspendedState = suspended }
    }

    @discardableResult
    public func watch(
        scope: Scope,
        emitCurrent: Bool = false,
        onChange: @escaping @Sendable (LanTopologySnapshot) -> Void
    ) -> Disposable {
        snapshotHub.watch(scope: scope, initialValue: emitCurrent ? snapshot : nil, callback: onChange)
    }

    public func currentPeerScope(for deviceID: String) -> Scope? { peerScopes.scope(for: deviceID) }
    public func disposeAllPeerScopes() { peerScopes.disposeAll() }

    public func clearCloudLanListUnsupported(deviceID: String? = nil) {
        lock.withLock {
            if let deviceID { cloudLanListUnsupported.remove(deviceID) } else { cloudLanListUnsupported.removeAll() }
        }
    }

    @discardableResult
    public func resetForScopeRotation() -> LanTopologySnapshot {
        peerScopes.disposeAll()
        lock.withLock {
            cloudLanListUnsupported.removeAll()
            previewModeOverride = nil
            switch accountSession.snapshot.status {
            case .signedOut, .cloudPending:
                cloudDevicesState = []
                lanDirectDevicesState = []
                lanDirectStatusState = [:]
                lanDirectPresenceState = [:]
                lanRelayedPeersByHostState = [:]
                cloudRelayedPeersByHostState = [:]
                lanRelayedPeersState = [:]
            case .signedIn:
                lanDirectDevicesState = []
                lanDirectStatusState = [:]
                lanDirectPresenceState = [:]
                lanRelayedPeersByHostState = [:]
                cloudRelayedPeersByHostState = [:]
                lanRelayedPeersState = [:]
            case .lan:
                cloudDevicesState = []
                cloudRelayedPeersByHostState = [:]
            }
        }
        return recomputeLockedAndPublish(syncDomain: true).0
    }

    /// Hydrates strictly at most 1 persisted direct LAN primary host (pruning legacy extras).
    @discardableResult
    public func hydratePersistedPeers() async -> LanTopologySnapshot {
        let stored = lanStore.allDevices()
        let chosen = stored.sorted { lhs, rhs in
            (lhs.lastConnectedAt ?? lhs.addedAt) > (rhs.lastConnectedAt ?? rhs.addedAt)
        }.first
        if let chosen {
            for extra in stored where extra.deviceID != chosen.deviceID {
                _ = try? lanStore.remove(deviceID: extra.deviceID)
            }
            lock.withLock {
                previewModeOverride = nil
                lanDirectDevicesState = [chosen]
            }
            await tunnels.registerLanDirectDevice(chosen)
        } else {
            lock.withLock {
                previewModeOverride = nil
                lanDirectDevicesState = []
            }
        }
        return recomputeLockedAndPublish(syncDomain: true).0
    }

    @discardableResult
    public func setCloudDevices(_ devices: [ListDevicesResponseDeviceRecord]) async -> LanTopologyMutationResult {
        applyCloudDevicesLocked(devices)
        return await reconcileRelayedPeersAndSyncTunnels()
    }

    @discardableResult
    public func setCloudDevicesSync(_ devices: [ListDevicesResponseDeviceRecord]) -> LanTopologyMutationResult {
        applyCloudDevicesLocked(devices)
        return reconcileRelayedPeers()
    }

    private func applyCloudDevicesLocked(_ devices: [ListDevicesResponseDeviceRecord]) {
        let validIDs = Set(devices.map(\.id))
        lock.withLock {
            previewModeOverride = nil
            for hostID in cloudRelayedPeersByHostState.keys where !validIDs.contains(hostID) {
                cloudRelayedPeersByHostState.removeValue(forKey: hostID)
                cloudLanListUnsupported.remove(hostID)
            }
            cloudDevicesState = devices
        }
    }

    @discardableResult
    public func upsertCloudDevice(_ device: ListDevicesResponseDeviceRecord) async -> LanTopologyMutationResult {
        lock.withLock {
            previewModeOverride = nil
            if let idx = cloudDevicesState.firstIndex(where: { $0.id == device.id }) {
                cloudDevicesState[idx] = device
            } else {
                cloudDevicesState.append(device)
            }
        }
        return await reconcileRelayedPeersAndSyncTunnels()
    }

    @discardableResult
    public func patchCloudDeviceModeHint(deviceID: String, modeHint: String) -> LanTopologySnapshot {
        let mutated: Bool = lock.withLock {
            guard let idx = cloudDevicesState.firstIndex(where: { $0.id == deviceID }),
                  cloudDevicesState[idx].modeHint != modeHint
            else { return false }
            cloudDevicesState[idx].modeHint = modeHint
            return true
        }
        return mutated ? recomputeLockedAndPublish(syncDomain: true).0 : snapshot
    }

    @discardableResult
    public func patchRelayedPeerAppearance(
        peerDeviceID: String,
        name: String? = nil,
        updateColor: Bool = false,
        color: String? = nil
    ) -> LanTopologySnapshot {
        let mutated: Bool = lock.withLock {
            var changed = false
            func patch(_ map: inout [String: [LanRelayedDeviceMeta]]) {
                for (hostID, list) in map {
                    var updated = list
                    var hostChanged = false
                    for i in updated.indices where updated[i].peerDeviceID == peerDeviceID {
                        if let name, updated[i].name != name { updated[i].name = name; hostChanged = true }
                        if updateColor, updated[i].color != color { updated[i].color = color; hostChanged = true }
                    }
                    if hostChanged { map[hostID] = updated; changed = true }
                }
            }
            patch(&lanRelayedPeersByHostState)
            patch(&cloudRelayedPeersByHostState)
            if var meta = lanRelayedPeersState[peerDeviceID] {
                if let name, meta.name != name { meta.name = name; changed = true }
                if updateColor, meta.color != color { meta.color = color; changed = true }
                lanRelayedPeersState[peerDeviceID] = meta
            }
            return changed
        }
        return mutated ? recomputeLockedAndPublish(syncDomain: true).0 : snapshot
    }

    @discardableResult
    public func removeCloudRelayedPeers(forHost hostDeviceID: String) async -> LanTopologyMutationResult {
        let had: Bool = lock.withLock {
            cloudLanListUnsupported.remove(hostDeviceID)
            return cloudRelayedPeersByHostState.removeValue(forKey: hostDeviceID) != nil
        }
        guard had else { return LanTopologyMutationResult(snapshot: snapshot) }
        return await reconcileRelayedPeersAndSyncTunnels()
    }

    @discardableResult
    public func removeCloudDevice(_ deviceID: String) async -> LanTopologyMutationResult {
        lock.withLock {
            cloudDevicesState.removeAll { $0.id == deviceID }
            cloudRelayedPeersByHostState.removeValue(forKey: deviceID)
            cloudLanListUnsupported.remove(deviceID)
        }
        return await reconcileRelayedPeersAndSyncTunnels()
    }

    @discardableResult
    public func patchCloudDeviceAppearance(
        deviceID: String,
        name: String? = nil,
        updateColor: Bool = false,
        color: String? = nil
    ) -> LanTopologySnapshot {
        let mutated: Bool = lock.withLock {
            guard let idx = cloudDevicesState.firstIndex(where: { $0.id == deviceID }) else { return false }
            var next = cloudDevicesState[idx]
            if let name { next.name = name }
            if updateColor { next.color = color }
            guard next != cloudDevicesState[idx] else { return false }
            cloudDevicesState[idx] = next
            return true
        }
        return mutated ? recomputeLockedAndPublish(syncDomain: true).0 : snapshot
    }

    @discardableResult
    public func replaceDirectRecordInMemory(_ record: LanDirectDeviceRecord) -> LanTopologySnapshot {
        lock.withLock {
            previewModeOverride = nil
            lanDirectDevicesState = [record]
        }
        return recomputeLockedAndPublish(syncDomain: true).0
    }

    @discardableResult
    public func updateDirectPeerAppearance(
        deviceID: String,
        name: String? = nil,
        color: String? = nil,
        updateColor: Bool = false,
        endpoints: [LanEndpointSpec]? = nil
    ) async -> LanDirectDeviceRecord? {
        guard let updated = lanStore.updateAppearance(
            deviceID: deviceID,
            name: name,
            color: color,
            updateColor: updateColor,
            endpoints: endpoints
        ) else { return nil }
        replaceDirectRecordInMemory(updated)
        await tunnels.registerLanDirectDevice(updated)
        return updated
    }

    /// Persists a newly paired direct LAN computer (single-primary-host invariant) and optionally verifies its tunnel.
    @discardableResult
    public func upsertPairedPeer(
        _ record: LanDirectDeviceRecord,
        winningEndpoint: LanEndpointSpec?,
        verifyTunnel: Bool = true
    ) async -> LanTopologyMutationResult {
        guard !effectiveIsSignedInCloud() else {
            return LanTopologyMutationResult(snapshot: snapshot, errorMessage: "当前已登录云端账号")
        }
        var removedIDs = Set<String>()
        for old in snapshot.lanDirectDevices where old.deviceID != record.deviceID {
            peerScopes.dispose(for: old.deviceID)
            let oldRelayed: [LanRelayedDeviceMeta] = lock.withLock {
                lanDirectPresenceState.removeValue(forKey: old.deviceID)
                lanDirectStatusState.removeValue(forKey: old.deviceID)
                return lanRelayedPeersByHostState.removeValue(forKey: old.deviceID) ?? []
            }
            for peer in oldRelayed {
                removedIDs.insert(peer.peerDeviceID)
                await tunnels.unregisterLanRelayedPeer(deviceID: peer.peerDeviceID)
            }
            removedIDs.insert(old.deviceID)
            _ = try? lanStore.remove(deviceID: old.deviceID)
            await tunnels.unregisterLanDirectDevice(deviceID: old.deviceID)
        }
        try? lanStore.upsert(record)
        await tunnels.registerLanDirectDevice(record)

        lock.withLock {
            previewModeOverride = nil
            lanDirectDevicesState = [record]
            if let winningEndpoint {
                lanDirectStatusState[record.deviceID] = LanDirectConnectionStatus(
                    activeEndpoint: LanCrypto.formatEndpointHostPort(host: winningEndpoint.host, port: winningEndpoint.port),
                    activeEndpointKind: winningEndpoint.kind,
                    latencyMs: nil,
                    lastError: nil
                )
            }
        }
        let (initialSnap, changed) = recomputeLockedAndPublish(syncDomain: true)
        guard verifyTunnel else {
            return LanTopologyMutationResult(snapshot: initialSnap, removedDeviceIDs: removedIDs, devicesChanged: changed)
        }
        do {
            try await invokeOpenPeerTunnel(deviceID: record.deviceID, forceRefresh: true)
            lock.withLock {
                lanDirectPresenceState[record.deviceID] = "online"
                var st = lanDirectStatusState[record.deviceID] ?? LanDirectConnectionStatus()
                st.lastError = nil
                lanDirectStatusState[record.deviceID] = st
            }
            let (snap, snapChanged) = recomputeLockedAndPublish(syncDomain: true)
            return LanTopologyMutationResult(snapshot: snap, removedDeviceIDs: removedIDs, devicesChanged: changed || snapChanged)
        } catch {
            let msg = error.localizedDescription
            lock.withLock {
                lanDirectPresenceState[record.deviceID] = "offline"
                var st = lanDirectStatusState[record.deviceID] ?? LanDirectConnectionStatus()
                st.lastError = msg
                lanDirectStatusState[record.deviceID] = st
            }
            let (snap, snapChanged) = recomputeLockedAndPublish(syncDomain: true)
            return LanTopologyMutationResult(snapshot: snap, removedDeviceIDs: removedIDs, devicesChanged: changed || snapChanged, errorMessage: msg)
        }
    }

    @discardableResult
    public func removeDirectPeer(_ deviceID: String) async -> LanTopologyMutationResult {
        peerScopes.dispose(for: deviceID)
        let (oldRelayed, hadDirect): ([LanRelayedDeviceMeta], Bool) = lock.withLock {
            let existed = lanDirectDevicesState.contains(where: { $0.deviceID == deviceID })
            lanDirectDevicesState.removeAll { $0.deviceID == deviceID }
            lanDirectPresenceState.removeValue(forKey: deviceID)
            lanDirectStatusState.removeValue(forKey: deviceID)
            return (lanRelayedPeersByHostState.removeValue(forKey: deviceID) ?? [], existed)
        }
        var removed = Set<String>()
        if hadDirect { removed.insert(deviceID) }
        for peer in oldRelayed {
            removed.insert(peer.peerDeviceID)
            await tunnels.unregisterLanRelayedPeer(deviceID: peer.peerDeviceID)
        }
        _ = try? lanStore.remove(deviceID: deviceID)
        await tunnels.unregisterLanDirectDevice(deviceID: deviceID)
        let res = await reconcileRelayedPeersAndSyncTunnels()
        return LanTopologyMutationResult(
            snapshot: res.snapshot,
            removedDeviceIDs: removed.union(res.removedDeviceIDs),
            devicesChanged: res.devicesChanged || hadDirect
        )
    }

    @discardableResult
    public func clearAllDirectPeers() async -> LanTopologyMutationResult {
        peerScopes.disposeAll()
        let (directIDs, relayedIDs): ([String], [String]) = lock.withLock {
            let d = lanDirectDevicesState.map(\.deviceID)
            let r = Array(lanRelayedPeersState.keys)
            lanDirectDevicesState = []
            lanDirectPresenceState = [:]
            lanDirectStatusState = [:]
            lanRelayedPeersByHostState = [:]
            cloudRelayedPeersByHostState = [:]
            lanRelayedPeersState = [:]
            return (d, r)
        }
        for id in directIDs { await tunnels.unregisterLanDirectDevice(deviceID: id) }
        for id in relayedIDs { await tunnels.unregisterLanRelayedPeer(deviceID: id) }
        try? lanStore.clearAll()
        await tunnels.closeAll()
        let (snap, changed) = recomputeLockedAndPublish(syncDomain: true)
        return LanTopologyMutationResult(snapshot: snap, removedDeviceIDs: Set(directIDs).union(relayedIDs), devicesChanged: changed)
    }

    @discardableResult
    public func setPinnedEndpoint(deviceID: String, endpointKey: String?) async -> LanDirectDeviceRecord? {
        guard let updated = lanStore.setPinnedEndpoint(deviceID: deviceID, endpointKey: endpointKey) else { return nil }
        await tunnels.registerLanDirectDevice(updated)
        replaceDirectRecordInMemory(updated)
        await tunnels.invalidate(deviceID: deviceID)
        return updated
    }

    @discardableResult
    public func addCustomEndpoint(deviceID: String, rawAddress: String) async throws -> LanDirectDeviceRecord? {
        guard let parsed = LanCrypto.parseEndpointString(rawAddress, defaultPort: LanConstants.defaultPort, kind: .custom) else {
            throw LanError(.invalidEndpoints, "请输入合法的地址，例如 192.168.1.42:17420 或 100.88.1.9:17420。")
        }
        guard let updated = lanStore.addCustomEndpoint(deviceID: deviceID, endpoint: parsed) else { return nil }
        await tunnels.registerLanDirectDevice(updated)
        replaceDirectRecordInMemory(updated)
        return updated
    }

    @discardableResult
    public func removeCustomEndpoint(deviceID: String, endpointKey: String) async -> LanDirectDeviceRecord? {
        guard let updated = lanStore.removeEndpoint(deviceID: deviceID, endpointKey: endpointKey) else { return nil }
        await tunnels.registerLanDirectDevice(updated)
        replaceDirectRecordInMemory(updated)
        return updated
    }

    public func connectAllDirectPeers(forceRefresh: Bool = false) async {
        guard !isSuspended(), !effectiveIsSignedInCloud() else { return }
        let targets = snapshot.lanDirectDevices.map(\.deviceID)
        guard !targets.isEmpty else { return }
        let boundAccount = activeAccountScope()
        var tasks: [Task<Void, Never>] = []
        for deviceID in targets {
            guard let peerScope = peerScopes.replace(for: deviceID, under: boundAccount, name: "lan-peer:\(deviceID)") else { continue }
            if let task = try? peerScope.launch({ [weak self] in
                _ = await self?.connectDirectPeer(deviceID: deviceID, forceRefresh: forceRefresh, boundScope: peerScope)
            }) { tasks.append(task) }
        }
        for task in tasks { await task.value }
    }

    @discardableResult
    public func connectDirectPeer(
        deviceID: String,
        forceRefresh: Bool = false,
        boundScope: Scope? = nil
    ) async -> Bool {
        guard !isSuspended() else { return false }
        let activeScope: Scope
        if let boundScope {
            activeScope = boundScope
        } else {
            let parent = activeAccountScope()
            guard !parent.isDisposed,
                  let created = peerScopes.replace(for: deviceID, under: parent, name: "lan-peer:\(deviceID)")
            else { return false }
            activeScope = created
        }
        guard !activeScope.isDisposed,
              let record = snapshot.lanDirectDevices.first(where: { $0.deviceID == deviceID })
        else { return false }

        await tunnels.registerLanDirectDevice(record)
        guard !activeScope.isDisposed else { return false }
        do {
            try await activeScope.runCancellable {
                try await self.invokeOpenPeerTunnel(deviceID: deviceID, forceRefresh: forceRefresh)
            }
            guard !isStalePeerCallback(deviceID: deviceID, expectedScope: activeScope) else { return false }
            lock.withLock {
                lanDirectPresenceState[deviceID] = "online"
                var st = lanDirectStatusState[deviceID] ?? LanDirectConnectionStatus()
                st.lastError = nil
                lanDirectStatusState[deviceID] = st
            }
            _ = recomputeLockedAndPublish(syncDomain: true)
            _ = await refreshLanJumpPeers(hostDeviceID: deviceID)
            return !activeScope.isDisposed
        } catch {
            guard !isStalePeerCallback(deviceID: deviceID, expectedScope: activeScope) else { return false }
            let hosted: [LanRelayedDeviceMeta] = lock.withLock {
                lanDirectPresenceState[deviceID] = "offline"
                var st = lanDirectStatusState[deviceID] ?? LanDirectConnectionStatus()
                st.lastError = error.localizedDescription
                lanDirectStatusState[deviceID] = st
                return lanRelayedPeersByHostState[deviceID] ?? []
            }
            for peer in hosted { await tunnels.invalidate(deviceID: peer.peerDeviceID) }
            guard !isStalePeerCallback(deviceID: deviceID, expectedScope: activeScope) else { return false }
            _ = recomputeLockedAndPublish(syncDomain: true)
            return false
        }
    }

    public func handleDirectLanConnected(
        deviceID: String,
        winningEndpoint: LanEndpointSpec,
        discoveredEndpoints: [LanEndpointSpec],
        hello: LanHelloPayload,
        latencyMs: Int,
        expectedScope: Scope? = nil
    ) {
        guard !isStalePeerCallback(deviceID: deviceID, expectedScope: expectedScope) else { return }
        if let updated = lanStore.recordSuccessfulConnection(
            deviceID: deviceID,
            winningEndpoint: winningEndpoint,
            discoveredEndpoints: discoveredEndpoints,
            cloudDeviceID: hello.cloudDeviceID,
            name: hello.deviceName,
            color: hello.deviceColor,
            updateColor: true,
            nowISO: clock.nowISO8601()
        ) {
            lock.withLock { lanDirectDevicesState = [updated] }
        }
        lock.withLock {
            lanDirectPresenceState[deviceID] = "online"
            lanDirectStatusState[deviceID] = LanDirectConnectionStatus(
                activeEndpoint: LanCrypto.formatEndpointHostPort(host: winningEndpoint.host, port: winningEndpoint.port),
                activeEndpointKind: winningEndpoint.kind,
                latencyMs: latencyMs,
                lastError: nil
            )
        }
        _ = recomputeLockedAndPublish(syncDomain: true)
    }

    public func handleDirectLanFailed(deviceID: String, message: String, expectedScope: Scope? = nil) {
        guard !isSuspended(), !isStalePeerCallback(deviceID: deviceID, expectedScope: expectedScope),
              snapshot.isLanDirectDevice(deviceID)
        else { return }
        lock.withLock {
            lanDirectPresenceState[deviceID] = "offline"
            var st = lanDirectStatusState[deviceID] ?? LanDirectConnectionStatus()
            st.lastError = message
            lanDirectStatusState[deviceID] = st
        }
        _ = recomputeLockedAndPublish(syncDomain: true)
    }

    /// Queries `Device/lan_list_peers` on a DIRECT LAN host (strictly 1 hop; NEVER called on relayed peers).
    @discardableResult
    public func refreshLanJumpPeers(hostDeviceID: String) async -> LanTopologyMutationResult {
        let snap = snapshot
        guard !isSuspended(), snap.isLanDirectDevice(hostDeviceID), !snap.isLanRelayedDevice(hostDeviceID) else {
            return LanTopologyMutationResult(snapshot: snap)
        }
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else { return LanTopologyMutationResult(snapshot: snap) }
        let hostName = snap.lanDirectDevices.first(where: { $0.deviceID == hostDeviceID })?.name
            ?? resolveHostDisplayName(hostDeviceID)
        do {
            let result = try await invokeFetchLanJumpPeers(hostDeviceID: hostDeviceID)
            guard !boundAccount.isDisposed, snapshot.isLanDirectDevice(hostDeviceID) else {
                return LanTopologyMutationResult(snapshot: snapshot)
            }
            if !result.supported {
                let had = lock.withLock { lanRelayedPeersByHostState.removeValue(forKey: hostDeviceID) != nil }
                return had ? await reconcileRelayedPeersAndSyncTunnels() : LanTopologyMutationResult(snapshot: snapshot)
            }
            let metas = result.peers
                .filter { $0.allowRelay != false && !$0.peerDeviceID.isEmpty && $0.peerDeviceID != hostDeviceID }
                .map { LanRelayedDeviceMeta(peer: $0, hostDeviceIDOverride: hostDeviceID, hostNameOverride: hostName, viaCloud: false) }
            lock.withLock {
                if metas.isEmpty { lanRelayedPeersByHostState.removeValue(forKey: hostDeviceID) }
                else { lanRelayedPeersByHostState[hostDeviceID] = metas }
            }
            let reconciled = await reconcileRelayedPeersAndSyncTunnels()
            let onlineIDs = Set(
                reconciled.snapshot.lanRelayedPeers.values
                    .filter { !$0.viaCloud && $0.relayHostDeviceID == hostDeviceID && $0.status == "online" }
                    .map(\.peerDeviceID)
            )
            return LanTopologyMutationResult(
                snapshot: reconciled.snapshot,
                removedDeviceIDs: reconciled.removedDeviceIDs,
                newlyOnlineRelayedIDs: onlineIDs,
                devicesChanged: reconciled.devicesChanged
            )
        } catch {
            return LanTopologyMutationResult(snapshot: snapshot)
        }
    }

    /// Queries `Device/lan_list_peers` on owned online cloud hosts (strictly 1 hop; caches unsupported hosts).
    @discardableResult
    public func refreshCloudRelayedPeers(hostDeviceID: String? = nil) async -> LanTopologyMutationResult {
        guard !isSuspended(), effectiveIsSignedInCloud() else {
            return LanTopologyMutationResult(snapshot: snapshot)
        }
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else { return LanTopologyMutationResult(snapshot: snapshot) }
        let eligibleHosts: [ListDevicesResponseDeviceRecord] = lock.withLock {
            cloudDevicesState.filter { dev in
                if let hostDeviceID, dev.id != hostDeviceID { return false }
                guard !dev.isShared, !cloudLanListUnsupported.contains(dev.id), !currentSnapshot.isLanDevice(dev.id) else {
                    return false
                }
                return isCloudHostAccessible(dev)
            }
        }
        guard !eligibleHosts.isEmpty else { return LanTopologyMutationResult(snapshot: snapshot) }

        let collector = RefreshResultCollector()
        var tasks: [Task<Void, Never>] = []
        for host in eligibleHosts {
            guard let task = try? boundAccount.launch({ [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                let hostName = self.resolveHostDisplayName(host.id)
                let prevOnlineIDs = Set(
                    self.snapshot.lanRelayedPeers.values
                        .filter { $0.viaCloud && $0.relayHostDeviceID == host.id && $0.status == "online" }
                        .map(\.peerDeviceID)
                )
                do {
                    let result = try await self.invokeFetchLanJumpPeers(hostDeviceID: host.id)
                    guard !boundAccount.isDisposed, self.effectiveIsSignedInCloud() else { return }
                    if !result.supported {
                        let had: Bool = self.lock.withLock {
                            self.cloudLanListUnsupported.insert(host.id)
                            return self.cloudRelayedPeersByHostState.removeValue(forKey: host.id) != nil
                        }
                        if had {
                            let res = await self.reconcileRelayedPeersAndSyncTunnels()
                            collector.merge(removed: res.removedDeviceIDs, newlyOnline: [], changed: res.devicesChanged)
                        }
                        return
                    }
                    let nextList = result.peers
                        .filter { $0.allowRelay != false && !$0.peerDeviceID.isEmpty && $0.peerDeviceID != host.id }
                        .map { LanRelayedDeviceMeta(peer: $0, hostDeviceIDOverride: host.id, hostNameOverride: hostName, viaCloud: true) }
                    let changedList: Bool = self.lock.withLock {
                        guard (self.cloudRelayedPeersByHostState[host.id] ?? []) != nextList else { return false }
                        if nextList.isEmpty { self.cloudRelayedPeersByHostState.removeValue(forKey: host.id) }
                        else { self.cloudRelayedPeersByHostState[host.id] = nextList }
                        return true
                    }
                    guard changedList else { return }
                    let res = await self.reconcileRelayedPeersAndSyncTunnels()
                    let nextOnlineIDs = Set(
                        res.snapshot.lanRelayedPeers.values
                            .filter { $0.viaCloud && $0.relayHostDeviceID == host.id && $0.status == "online" }
                            .map(\.peerDeviceID)
                    )
                    collector.merge(removed: res.removedDeviceIDs, newlyOnline: nextOnlineIDs.subtracting(prevOnlineIDs), changed: res.devicesChanged)
                } catch {
                    // Keep last-known cloud-relayed peers on transient errors.
                }
            }) else { continue }
            tasks.append(task)
        }
        for task in tasks { await task.value }
        let merged = collector.snapshot()
        return LanTopologyMutationResult(
            snapshot: snapshot,
            removedDeviceIDs: merged.removed,
            newlyOnlineRelayedIDs: merged.newlyOnline,
            devicesChanged: merged.changed
        )
    }

    @discardableResult
    public func reconcileRelayedPeers() -> LanTopologyMutationResult {
        let (removed, _) = computeReconciledRelayedPeers()
        let (snap, changed) = recomputeLockedAndPublish(syncDomain: true)
        return LanTopologyMutationResult(snapshot: snap, removedDeviceIDs: removed, devicesChanged: changed)
    }

    @discardableResult
    public func reconcileRelayedPeersAndSyncTunnels() async -> LanTopologyMutationResult {
        let (removed, nextMap) = computeReconciledRelayedPeers()
        for removedID in removed { await tunnels.unregisterLanRelayedPeer(deviceID: removedID) }
        for meta in nextMap.values { await tunnels.registerLanRelayedPeer(meta) }
        let (snap, changed) = recomputeLockedAndPublish(syncDomain: true)
        return LanTopologyMutationResult(snapshot: snap, removedDeviceIDs: removed, devicesChanged: changed)
    }

    @discardableResult
    public func recomputeUnifiedDevices() -> LanTopologySnapshot {
        recomputeLockedAndPublish(syncDomain: true).0
    }

    @discardableResult
    public func applyPreviewSnapshot(
        modeOverride: AccountLifecycleStatus?,
        cloudDevices: [ListDevicesResponseDeviceRecord]? = nil,
        lanDirectDevices: [LanDirectDeviceRecord]? = nil,
        lanDirectPresence: [String: String]? = nil,
        lanDirectStatus: [String: LanDirectConnectionStatus]? = nil,
        lanRelayedPeersByHost: [String: [LanRelayedDeviceMeta]]? = nil,
        cloudRelayedPeersByHost: [String: [LanRelayedDeviceMeta]]? = nil,
        lanRelayedPeers: [String: LanRelayedDeviceMeta]? = nil
    ) -> LanTopologySnapshot {
        lock.withLock {
            previewModeOverride = modeOverride
            if let cloudDevices { cloudDevicesState = cloudDevices }
            if let lanDirectDevices { lanDirectDevicesState = lanDirectDevices }
            if let lanDirectPresence { lanDirectPresenceState = lanDirectPresence }
            if let lanDirectStatus { lanDirectStatusState = lanDirectStatus }
            if let lanRelayedPeersByHost { lanRelayedPeersByHostState = lanRelayedPeersByHost }
            if let cloudRelayedPeersByHost { cloudRelayedPeersByHostState = cloudRelayedPeersByHost }
            if let lanRelayedPeers { lanRelayedPeersState = lanRelayedPeers }
        }
        return recomputeLockedAndPublish(syncDomain: true).0
    }

    private func isSuspended() -> Bool {
        lock.withLock { suspendedState || (customSuspendedProvider?() == true) }
    }
    private func activeAccountScope() -> Scope { accountSession.currentAccountScope ?? appScope }
    private func effectiveStatus() -> AccountLifecycleStatus { lock.withLock { previewModeOverride } ?? accountSession.snapshot.status }
    private func effectiveIsSignedInCloud() -> Bool { effectiveStatus() == .signedIn }

    private func isCloudHostAccessible(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        deviceTrust.isAccessible(device, connectionKind: .cloud, lanDirectRevoked: false, lanRelayHostAccessible: true)
    }

    private func isCloudDeviceDowngraded(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        deviceTrust.isDowngraded(device, connectionKind: .cloud)
    }

    private func resolveHostDisplayName(_ hostDeviceID: String) -> String {
        if let resolved = lock.withLock({ customDisplayNameResolver })?(hostDeviceID), !resolved.isEmpty { return resolved }
        let snap = snapshot
        if let dev = snap.unifiedDevices.first(where: { $0.id == hostDeviceID }), !dev.name.isEmpty { return dev.name }
        if let peer = snap.lanDirectDevices.first(where: { $0.deviceID == hostDeviceID }), !peer.name.isEmpty { return peer.name }
        return hostDeviceID
    }

    private func computeReconciledRelayedPeers() -> (removedIDs: Set<String>, nextMap: [String: LanRelayedDeviceMeta]) {
        let status = effectiveStatus()
        let inputs = lock.withLock {
            (
                cloudDevicesState,
                lanDirectDevicesState,
                lanRelayedPeersByHostState,
                cloudRelayedPeersByHostState,
                customDisplayNameResolver
            )
        }
        let nextMap = LanTopologyProjector.reconcileRelayed(
            status: status,
            cloudDevices: inputs.0,
            lanDirectDevices: inputs.1,
            lanRelayedPeersByHost: inputs.2,
            cloudRelayedPeersByHost: inputs.3,
            displayNameResolver: inputs.4
        )
        return lock.withLock {
            let removedIDs = Set(lanRelayedPeersState.keys).subtracting(nextMap.keys)
            lanRelayedPeersState = nextMap
            return (removedIDs, nextMap)
        }
    }

    private func recomputeLockedAndPublish(syncDomain: Bool) -> (LanTopologySnapshot, Bool) {
        let status = effectiveStatus()
        let (projected, changed): (LanTopologyProjectionOutput, Bool) = lock.withLock {
            revisionState &+= 1
            let out = LanTopologyProjector.project(
                status: status,
                cloudDevices: cloudDevicesState,
                lanDirectDevices: lanDirectDevicesState,
                lanDirectStatus: lanDirectStatusState,
                lanDirectPresence: lanDirectPresenceState,
                lanRelayedPeersByHost: lanRelayedPeersByHostState,
                cloudRelayedPeersByHost: cloudRelayedPeersByHostState,
                lanRelayedPeers: lanRelayedPeersState,
                revision: revisionState,
                isCloudHostAccessible: isCloudHostAccessible,
                isCloudDeviceDowngraded: isCloudDeviceDowngraded
            )
            let diff = out.snapshot.unifiedDevices != currentSnapshot.unifiedDevices
            currentSnapshot = out.snapshot
            return (out, diff)
        }
        if syncDomain {
            deviceTopology.reconcileTopology(
                cloud: projected.cloudInputs,
                directLan: projected.directLanInputs,
                relayedLan: projected.relayedLanInputs,
                antiDetourBlocked: projected.antiDetourBlocked
            )
        }
        snapshotHub.emit(projected.snapshot)
        return (projected.snapshot, changed)
    }

    private func invokeOpenPeerTunnel(deviceID: String, forceRefresh: Bool) async throws {
        if let custom = openPeerTunnelHandler { try await custom(deviceID, forceRefresh); return }
        if forceRefresh { await tunnels.invalidate(deviceID: deviceID) }
        _ = try await tunnels.tunnel(for: deviceID)
    }

    private func invokeFetchLanJumpPeers(hostDeviceID: String) async throws -> LanPeersListResult {
        if let custom = fetchLanJumpPeersHandler { return try await custom(hostDeviceID) }
        return try await tunnels.listDeviceLanPeers(hostDeviceID: hostDeviceID, includeDisabled: false)
    }

    private func isStalePeerCallback(deviceID: String, expectedScope: Scope?) -> Bool {
        if let expectedScope, expectedScope.isDisposed { return true }
        let activePeer = peerScopes.scope(for: deviceID)
        if let activePeer, let expectedScope, activePeer !== expectedScope, expectedScope !== activeAccountScope() { return true }
        return activeAccountScope().isDisposed
    }
}
