// AppModel extension for No-Login LAN / VPN Workbench, Direct LAN Host Lifecycle,
// Anti-Detour Deduplication, and Strict 1-Hop Jump Peer Discovery (`docs/v3/lan-mode-spec.md`).

import AAClientCore
import Foundation
import MeshCall

@MainActor
extension AppModel {
    // MARK: - Device Connection Classification & Anti-Detour

    func deviceConnectionKind(_ deviceID: String) -> DeviceConnectionKind {
        _ = lanRevision
        if let record = lanDirectDevices.first(where: { $0.deviceID == deviceID }) {
            let status = lanDirectStatus[deviceID] ?? LanDirectConnectionStatus()
            let isOnline = lanDirectPresence[deviceID] == "online"
            return .lanDirect(record: record, status: status, isOnline: isOnline)
        }
        if let meta = lanRelayedPeers[deviceID] {
            let hostOnline = isRelayHostAccessible(meta: meta)
            return .lanRelayed(meta: meta, isHostOnline: hostOnline)
        }
        return .cloud
    }

    func isLanDirectDevice(_ deviceID: String) -> Bool {
        lanDirectDevices.contains(where: { $0.deviceID == deviceID })
    }

    func isLanRelayedDevice(_ deviceID: String) -> Bool {
        lanRelayedPeers[deviceID] != nil
    }

    func isCloudRelayedLanDevice(_ deviceID: String) -> Bool {
        _ = lanRevision
        return lanRelayedPeers[deviceID]?.viaCloud == true
    }

    func isLanDevice(_ deviceID: String) -> Bool {
        isLanDirectDevice(deviceID) || isLanRelayedDevice(deviceID)
    }

    func isRelayHostAccessible(meta: LanRelayedDeviceMeta) -> Bool {
        if meta.viaCloud {
            guard let host = cloudDevices.first(where: { $0.id == meta.relayHostDeviceID }),
                  !host.isShared
            else { return false }
            return isDeviceAccessible(host)
        }
        return lanDirectPresence[meta.relayHostDeviceID] == "online"
    }

    /// Serializes `devices` for the `aa.native/3` WebView bridge, enriching LAN direct and 1-hop
    /// relayed devices with `is_lan`, `lan_via_cloud`, `lan_relay_host_id`, and `lan_relay_host_name`.
    func devicesJsonForBridge() -> JSONValue? {
        _ = lanRevision
        return BridgeDeviceListSerializer.encode(
            devices: devices,
            directLanDevices: lanDirectDevices,
            directLanStatus: lanDirectStatus,
            relayedPeers: lanRelayedPeers
        )
    }

    func firstLevelKnownDeviceIDs() -> Set<String> {
        LanAntiDetour.firstLevelKnownIDs(
            cloudDevices: cloudDevices,
            directLanDevices: lanDirectDevices
        )
    }

    /// Single primary direct LAN host connected in mobile LAN-only mode.
    var primaryLanHost: LanDirectDeviceRecord? {
        _ = lanRevision
        return lanDirectDevices.first
    }

    // MARK: - No-Login LAN Workbench Lifecycle

    /// Hydrates strictly at most 1 persisted direct LAN primary host (pruning any legacy extras).
    func hydratePersistedLanDevices() async {
        let stored = lanStore.allDevices()
        if let chosen = stored.sorted(by: { lhs, rhs in
            let lKey = lhs.lastConnectedAt ?? lhs.addedAt
            let rKey = rhs.lastConnectedAt ?? rhs.addedAt
            return lKey > rKey
        }).first {
            for extra in stored where extra.deviceID != chosen.deviceID {
                _ = try? lanStore.remove(deviceID: extra.deviceID)
            }
            lanDirectDevices = [chosen]
            await tunnels.registerLanDirectDevice(chosen)
        } else {
            lanDirectDevices = []
        }
        rebuildUnifiedDevicesList()
    }

    /// Enters the local/LAN workbench without requiring cloud sign-in.
    func enterLanWorkbench() async {
        isDebugLifecyclePreview = false
        let decision = accountSessionService.enterLanMode()
        applyAccountLifecycleTransition(decision.snapshot, action: decision.action)
        guard decision.snapshot.status == .lan else { return }
        await startLanOnlySession(boundAccount: accountSessionService.currentAccountScope)
    }

    /// Disconnects the current primary LAN host, clears local LAN connection state & tunnels,
    /// and immediately returns to the sign-in welcome screen.
    func disconnectLanPrimaryHost() async {
        isDebugLifecyclePreview = false
        let decision = accountSessionService.exitLanMode()
        applyAccountLifecycleTransition(decision.snapshot, action: decision.action)
        for dev in devices {
            clearCachedDeviceState(deviceID: dev.id)
            await cache?.deleteSessionSlice(deviceID: dev.id)
        }
        let directIDs = lanDirectDevices.map(\.deviceID)
        for id in directIDs {
            try? trust.remove(deviceID: id)
            await tunnels.unregisterLanDirectDevice(deviceID: id)
        }
        for peerID in lanRelayedPeers.keys {
            await tunnels.unregisterLanRelayedPeer(deviceID: peerID)
        }
        try? lanStore.clearAll()
        await tunnels.closeAll()

        lanDirectDevices = []
        lanDirectPresence = [:]
        lanDirectStatus = [:]
        lanRelayedPeersByHost = [:]
        cloudRelayedPeersByHost = [:]
        lanRelayedPeers = [:]
        merger = SessionMerger()
        mergedSessions = []
        projectsStore.resetAll()
        deviceProjects = [:]
        sessionNotificationTracker.removeAll()
        notificationDedup.removeAll()
        interruptTracker.removeAll()
        devicesLoaded = false
        devicesError = nil
        showingSettings = false
        deviceSettingsTarget = nil
        showingLanConnectSheet = false
        destination = .newSession()
        lanRevision &+= 1
        notifyTrustStateChanged()
        rebuildUnifiedDevicesList()
        let notifService = (try? appScope.require(PeripheralKeys.notification)) ?? notificationService
        Task { _ = await notifService.dismissLiveActivity() }
    }

    func startLanOnlySession(boundAccount: Scope? = nil) async {
        let activeAccount = boundAccount ?? accountScope
        guard isLanOnlyMode, !activeAccount.isDisposed else { return }
        await hydratePersistedLanDevices()
        guard !activeAccount.isDisposed else { return }
        let activeCacheStorage = (try? appScope.require(PeripheralKeys.cacheStorage)) ?? cacheStorage
        let cacheNamespace = LocalCache.accountNamespace(for: "lan-local")
        let localCache = LocalCache(storage: activeCacheStorage, namespace: cacheNamespace)
        self.cache = localCache
        self.subscriptionUsageStore.attachPersistence(
            CacheStorageSubscriptionUsagePersistence(storage: activeCacheStorage, namespace: cacheNamespace)
        )
        let slices = await localCache.allSessionSlices(deviceIDs: devices.map(\.id))
        guard !activeAccount.isDisposed else { return }
        self.projectsStore.resetAll()
        self.deviceProjects = [:]
        self.merger = SessionMerger(initialCache: slices, localE2EEDevices: trust.pinnedDeviceIDs())
        let hydrated = merger.mergedSessions(sortMode: sortMode)
        self.seedObservedSessionStates(hydrated)
        self.mergedSessions = hydrated
        self.devicesLoaded = true
        self.devicesError = nil
        if pushEnabledByUser {
            onEnsureLocalNotificationPermission?()
        }
        await probeAndRefreshAllLanDirectDevices()
    }

    // MARK: - Unified Device List & Anti-Detour Reconciliation

    func replaceLanDirectRecordInMemory(_ record: LanDirectDeviceRecord) {
        // Mobile LAN mode connects to strictly 1 primary host at a time.
        lanDirectDevices = [record]
        lanRevision &+= 1
        rebuildUnifiedDevicesList()
    }

    @discardableResult
    private func computeReconciledRelayedPeers() -> (removedIDs: Set<String>, nextMap: [String: LanRelayedDeviceMeta]) {
        var nextMap: [String: LanRelayedDeviceMeta] = [:]

        if isSignedIn {
            let firstLevelIDs = LanAntiDetour.firstLevelKnownIDs(cloudDevices: cloudDevices, directLanDevices: [])
            var allRaw: [LanRelayedPeerInfo] = []
            for host in cloudDevices where !host.isShared {
                guard let hostPeers = cloudRelayedPeersByHost[host.id] else { continue }
                for meta in hostPeers where meta.allowRelay {
                    allRaw.append(LanRelayedPeerInfo(
                        peerDeviceID: meta.peerDeviceID,
                        cloudDeviceID: meta.cloudDeviceID,
                        name: meta.name,
                        deviceColor: meta.color,
                        platform: meta.platform,
                        e2ePublicKey: meta.e2ePublicKey,
                        status: meta.status,
                        lastError: meta.lastError,
                        relayHostDeviceID: host.id,
                        relayHostName: resolveDeviceDisplayName(deviceID: host.id),
                        allowRelay: meta.allowRelay,
                        activeEndpoint: meta.activeEndpoint,
                        activeEndpointKind: meta.activeEndpointKind
                    ))
                }
            }
            let filtered = LanAntiDetour.filterRelayedPeers(allRaw, firstLevelKnownIDs: firstLevelIDs)
            for peer in filtered {
                let liveHostName = resolveDeviceDisplayName(deviceID: peer.relayHostDeviceID)
                nextMap[peer.peerDeviceID] = LanRelayedDeviceMeta(
                    peer: peer,
                    hostDeviceIDOverride: peer.relayHostDeviceID,
                    hostNameOverride: liveHostName,
                    viaCloud: true
                )
            }
        } else if isLanOnlyMode {
            let firstLevelIDs = firstLevelKnownDeviceIDs()
            var allRaw: [LanRelayedPeerInfo] = []
            for (hostID, hostPeers) in lanRelayedPeersByHost {
                guard lanDirectDevices.contains(where: { $0.deviceID == hostID }) else { continue }
                for meta in hostPeers where meta.allowRelay {
                    allRaw.append(LanRelayedPeerInfo(
                        peerDeviceID: meta.peerDeviceID,
                        cloudDeviceID: meta.cloudDeviceID,
                        name: meta.name,
                        deviceColor: meta.color,
                        platform: meta.platform,
                        e2ePublicKey: meta.e2ePublicKey,
                        status: meta.status,
                        lastError: meta.lastError,
                        relayHostDeviceID: meta.relayHostDeviceID,
                        relayHostName: meta.relayHostName,
                        allowRelay: meta.allowRelay,
                        activeEndpoint: meta.activeEndpoint,
                        activeEndpointKind: meta.activeEndpointKind
                    ))
                }
            }
            let filtered = LanAntiDetour.filterRelayedPeers(allRaw, firstLevelKnownIDs: firstLevelIDs)
            for peer in filtered {
                let liveHostName = lanDirectDevices.first(where: { $0.deviceID == peer.relayHostDeviceID })?.name ?? peer.relayHostName
                nextMap[peer.peerDeviceID] = LanRelayedDeviceMeta(
                    peer: peer,
                    hostDeviceIDOverride: peer.relayHostDeviceID,
                    hostNameOverride: liveHostName,
                    viaCloud: false
                )
            }
        }

        let removedIDs = Set(lanRelayedPeers.keys).subtracting(nextMap.keys)
        if lanRelayedPeers != nextMap {
            lanRelayedPeers = nextMap
            lanRevision &+= 1
        }
        for removedID in removedIDs {
            stopDeviceSessionWatcher(deviceID: removedID)
            clearCachedDeviceState(deviceID: removedID)
        }
        return (removedIDs, nextMap)
    }

    func reconcileRelayedPeersAgainstFirstLevel() {
        let (removedIDs, nextMap) = computeReconciledRelayedPeers()
        for removedID in removedIDs {
            Task { await self.tunnels.unregisterLanRelayedPeer(deviceID: removedID) }
        }
        for meta in nextMap.values {
            Task { await self.tunnels.registerLanRelayedPeer(meta) }
        }
    }

    func reconcileRelayedPeersAndSyncTunnels() async {
        let (removedIDs, nextMap) = computeReconciledRelayedPeers()
        for removedID in removedIDs {
            await tunnels.unregisterLanRelayedPeer(deviceID: removedID)
        }
        for meta in nextMap.values {
            await tunnels.registerLanRelayedPeer(meta)
        }
    }

    /// Atomically reconciles Layer 4 `deviceTopologyService` with the current cloud, direct LAN,
    /// 1-hop relayed LAN, and E2EE downgrade state so active devices own mounted `CordisRpcPlugins`.
    func syncDeviceTopologyDomain() {
        let cloudInputs: [CloudDeviceInput] = isSignedIn
            ? cloudDevices.map { dev in
                CloudDeviceInput(
                    deviceID: dev.id,
                    online: dev.presence == "online" && isDeviceAccessible(dev)
                )
            }
            : []
        let directLanInputs: [DirectLanDeviceInput] = isLanOnlyMode
            ? lanDirectDevices.prefix(1).map { rec in
                DirectLanDeviceInput(
                    deviceID: rec.deviceID,
                    reachable: lanDirectPresence[rec.deviceID] == "online"
                )
            }
            : []
        let relayedLanInputs: [RelayedLanPeerInput] = lanRelayedPeers.values
            .filter { $0.allowRelay }
            .map { meta in
                RelayedLanPeerInput(
                    deviceID: meta.peerDeviceID,
                    relayHostID: meta.relayHostDeviceID,
                    reachable: meta.status == "online"
                )
            }
        let antiDetourBlocked = Set(cloudDevices.filter { isDeviceDowngraded($0) }.map(\.id))
        deviceTopologyService.reconcileTopology(
            cloud: cloudInputs,
            directLan: directLanInputs,
            relayedLan: relayedLanInputs,
            antiDetourBlocked: antiDetourBlocked
        )
    }

    func rebuildUnifiedDevicesList() {
        defer { syncDeviceTopologyDomain() }
        if isSignedIn {
            var combined = cloudDevices
            var firstLevelIDs = Set<String>(cloudDevices.map(\.id))

            // 1-hop Cloud-Account-relayed local direct peers hosted by owned cloud devices.
            let sortedCloudRelayed = lanRelayedPeers.values
                .filter { $0.viaCloud && $0.allowRelay }
                .sorted { lhs, rhs in
                    if lhs.relayHostDeviceID != rhs.relayHostDeviceID {
                        return lhs.relayHostDeviceID < rhs.relayHostDeviceID
                    }
                    return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
                }
            for meta in sortedCloudRelayed {
                if firstLevelIDs.contains(meta.peerDeviceID) { continue }
                if let cid = meta.cloudDeviceID, !cid.isEmpty, firstLevelIDs.contains(cid) { continue }
                guard let host = cloudDevices.first(where: { $0.id == meta.relayHostDeviceID && !$0.isShared }) else {
                    continue
                }
                firstLevelIDs.insert(meta.peerDeviceID)
                let hostOnline = host.presence == "online" && isDeviceAccessible(host)
                let peerOnline = hostOnline && (meta.status == "online")
                combined.append(ListDevicesResponseDeviceRecord(
                    id: meta.peerDeviceID,
                    name: meta.name,
                    color: meta.color,
                    platform: meta.platform,
                    connectorVersion: "3.0.0",
                    modeHint: "encrypted",
                    presence: peerOnline ? "online" : "offline",
                    createdAt: host.createdAt,
                    lastSeenAt: host.lastSeenAt,
                    e2ePublicKeyHint: meta.e2ePublicKey,
                    ownership: "owned"
                ))
            }

            if devices != combined {
                devices = combined
            }
            return
        }

        guard isLanOnlyMode else {
            if !devices.isEmpty {
                devices = []
            }
            return
        }

        var combined: [ListDevicesResponseDeviceRecord] = []
        var firstLevelIDs = Set<String>()

        // 1) Strictly 1 primary direct LAN host.
        if let rec = lanDirectDevices.first {
            firstLevelIDs.insert(rec.deviceID)
            if let cid = rec.cloudDeviceID, !cid.isEmpty { firstLevelIDs.insert(cid) }

            let presence = lanDirectPresence[rec.deviceID] ?? "offline"
            let nowISO = rec.lastConnectedAt ?? rec.addedAt
            combined.append(ListDevicesResponseDeviceRecord(
                id: rec.deviceID,
                name: rec.name,
                color: rec.color,
                platform: rec.platform,
                connectorVersion: "3.0.0",
                modeHint: "encrypted",
                presence: presence,
                createdAt: rec.addedAt,
                lastSeenAt: nowISO,
                e2ePublicKeyHint: rec.e2ePublicKey,
                ownership: "owned"
            ))
        }

        // 2) Strictly 1-hop relayed peers hosted by the primary LAN host (anti-detour deduped).
        let sortedRelayed = lanRelayedPeers.values
            .filter { !$0.viaCloud && $0.allowRelay }
            .sorted { lhs, rhs in
                if lhs.relayHostDeviceID != rhs.relayHostDeviceID {
                    return lhs.relayHostDeviceID < rhs.relayHostDeviceID
                }
                return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
            }
        for meta in sortedRelayed {
            if firstLevelIDs.contains(meta.peerDeviceID) { continue }
            if let cid = meta.cloudDeviceID, !cid.isEmpty, firstLevelIDs.contains(cid) { continue }
            let hostOnline = lanDirectPresence[meta.relayHostDeviceID] == "online"
            let peerOnline = hostOnline && (meta.status == "online")
            combined.append(ListDevicesResponseDeviceRecord(
                id: meta.peerDeviceID,
                name: meta.name,
                color: meta.color,
                platform: meta.platform,
                connectorVersion: "3.0.0",
                modeHint: "encrypted",
                presence: peerOnline ? "online" : "offline",
                createdAt: "",
                lastSeenAt: "",
                e2ePublicKeyHint: meta.e2ePublicKey,
                ownership: "owned"
            ))
        }

        if devices != combined {
            devices = combined
        }
    }

    // MARK: - Pairing, Probing & 1-Hop Jump Peer Discovery

    func addOrUpdatePairedLanDevice(
        _ record: LanDirectDeviceRecord,
        winningEndpoint: LanEndpointSpec?,
        activateImmediately: Bool = false
    ) async {
        guard !isSignedIn else { return }

        // Single-primary-host enforcement: replace any previously paired direct LAN host cleanly.
        let previousHosts = lanDirectDevices.filter { $0.deviceID != record.deviceID }
        for old in previousHosts {
            lanPeerScopes.dispose(for: old.deviceID)
            stopDeviceSessionWatcher(deviceID: old.deviceID)
            for peer in lanRelayedPeersByHost.removeValue(forKey: old.deviceID) ?? [] {
                stopDeviceSessionWatcher(deviceID: peer.peerDeviceID)
                clearCachedDeviceState(deviceID: peer.peerDeviceID)
                await tunnels.unregisterLanRelayedPeer(deviceID: peer.peerDeviceID)
            }
            _ = try? lanStore.remove(deviceID: old.deviceID)
            try? trust.remove(deviceID: old.deviceID)
            await tunnels.unregisterLanDirectDevice(deviceID: old.deviceID)
            lanDirectPresence.removeValue(forKey: old.deviceID)
            lanDirectStatus.removeValue(forKey: old.deviceID)
            clearCachedDeviceState(deviceID: old.deviceID)
        }
        try? lanStore.upsert(record)

        await tunnels.registerLanDirectDevice(record)
        replaceLanDirectRecordInMemory(record)
        notifyTrustStateChanged()

        if let winningEndpoint {
            lanDirectStatus[record.deviceID] = LanDirectConnectionStatus(
                activeEndpoint: LanCrypto.formatEndpointHostPort(host: winningEndpoint.host, port: winningEndpoint.port),
                activeEndpointKind: winningEndpoint.kind,
                latencyMs: nil,
                lastError: nil
            )
        }

        if activateImmediately {
            isDebugLifecyclePreview = false
            let decision = accountSessionService.enterLanMode()
            applyAccountLifecycleTransition(decision.snapshot, action: decision.action)
            lanDirectPresence[record.deviceID] = "online"
            reconcileRelayedPeersAgainstFirstLevel()
            rebuildUnifiedDevicesList()

            if cache == nil {
                await startLanOnlySession(boundAccount: accountSessionService.currentAccountScope)
            } else {
                await refreshLanDirectDevice(deviceID: record.deviceID)
            }
        } else {
            // Keep SignInView + LanConnectSheet mounted so the user sees the connection result screen
            // and explicitly taps 「进入工作台」 (matching cloud sign-in's `activateImmediately: false`).
            do {
                _ = try await tunnels.tunnel(for: record.deviceID)
                lanDirectPresence[record.deviceID] = "online"
                if var status = lanDirectStatus[record.deviceID] {
                    status.lastError = nil
                    lanDirectStatus[record.deviceID] = status
                }
            } catch {
                lanDirectPresence[record.deviceID] = "offline"
                var status = lanDirectStatus[record.deviceID] ?? LanDirectConnectionStatus()
                status.lastError = error.localizedDescription
                lanDirectStatus[record.deviceID] = status
            }
        }
    }

    func probeAndRefreshAllLanDirectDevices() async {
        let targets = lanDirectDevices.map(\.deviceID)
        guard !targets.isEmpty else { return }
        let boundAccount = accountScope
        var launched: [Task<Void, Never>] = []
        for deviceID in targets {
            guard let peerScope = lanPeerScopes.replace(
                for: deviceID,
                under: boundAccount,
                name: "lan-peer:\(deviceID)"
            ) else { continue }
            if let task = try? peerScope.launch({ @MainActor [weak self] in
                await self?.refreshLanDirectDevice(deviceID: deviceID, boundScope: peerScope)
            }) {
                launched.append(task)
            }
        }
        for task in launched {
            await task.value
        }
    }

    func refreshLanDirectDevice(deviceID: String, boundScope: Scope? = nil) async {
        let activeScope = boundScope ?? accountScope
        guard !activeScope.isDisposed else { return }
        guard let record = lanDirectDevices.first(where: { $0.deviceID == deviceID }) else { return }
        await tunnels.registerLanDirectDevice(record)
        guard !activeScope.isDisposed else { return }
        do {
            _ = try await tunnels.tunnel(for: deviceID)
            guard !activeScope.isDisposed else { return }
            lanDirectPresence[deviceID] = "online"
            if var status = lanDirectStatus[deviceID] {
                status.lastError = nil
                lanDirectStatus[deviceID] = status
            }
            lanRevision &+= 1
            rebuildUnifiedDevicesList()
            await refreshDeviceMetadata(deviceID: deviceID)
            guard !activeScope.isDisposed else { return }
            await refreshEncryptedDeviceSessions(deviceID: deviceID)
            guard !activeScope.isDisposed else { return }
            await refreshLanJumpPeers(hostDeviceID: deviceID)
            guard !activeScope.isDisposed else { return }
            syncDeviceSessionWatchers()
        } catch {
            guard !activeScope.isDisposed else { return }
            lanDirectPresence[deviceID] = "offline"
            var status = lanDirectStatus[deviceID] ?? LanDirectConnectionStatus()
            status.lastError = error.localizedDescription
            lanDirectStatus[deviceID] = status
            // Mark any relayed peers hosted by this offline jump host as offline immediately.
            if let hosted = lanRelayedPeersByHost[deviceID] {
                for peer in hosted {
                    stopDeviceSessionWatcher(deviceID: peer.peerDeviceID)
                    await tunnels.invalidate(deviceID: peer.peerDeviceID)
                }
            }
            guard !activeScope.isDisposed else { return }
            lanRevision &+= 1
            rebuildUnifiedDevicesList()
        }
    }

    /// Queries `Device/lan_list_peers` on a DIRECT LAN host A (strictly 1 hop; NEVER called on relayed peers).
    func refreshLanJumpPeers(hostDeviceID: String) async {
        // Hard 1-hop invariant: never query `lan_list_peers` on a relayed device.
        guard isLanDirectDevice(hostDeviceID), !isLanRelayedDevice(hostDeviceID) else { return }
        let boundAccount = accountScope
        let hostName = lanDirectDevices.first(where: { $0.deviceID == hostDeviceID })?.name ?? resolveDeviceDisplayName(deviceID: hostDeviceID)
        do {
            let result = try await tunnels.listDeviceLanPeers(hostDeviceID: hostDeviceID, includeDisabled: false)
            guard !boundAccount.isDisposed else { return }
            if !result.supported {
                if lanRelayedPeersByHost.removeValue(forKey: hostDeviceID) != nil {
                    await reconcileRelayedPeersAndSyncTunnels()
                    guard !boundAccount.isDisposed else { return }
                    rebuildUnifiedDevicesList()
                }
                return
            }
            let metas = result.peers
                .filter { $0.allowRelay != false }
                .map { LanRelayedDeviceMeta(peer: $0, hostDeviceIDOverride: hostDeviceID, hostNameOverride: hostName, viaCloud: false) }
            lanRelayedPeersByHost[hostDeviceID] = metas
            await reconcileRelayedPeersAndSyncTunnels()
            guard !boundAccount.isDisposed else { return }
            rebuildUnifiedDevicesList()
            syncDeviceSessionWatchers()

            // Eagerly hydrate projects and sessions for online relayed peers.
            for peer in lanRelayedPeers.values where peer.relayHostDeviceID == hostDeviceID && !peer.viaCloud && peer.status == "online" {
                let peerID = peer.peerDeviceID
                _ = try? boundAccount.launch { @MainActor [weak self] in
                    guard let self, !boundAccount.isDisposed else { return }
                    await self.refreshDeviceMetadata(deviceID: peerID)
                    guard !boundAccount.isDisposed else { return }
                    await self.refreshEncryptedDeviceSessions(deviceID: peerID)
                }
            }
        } catch {
            // Keep last-known relayed list on transient blips so UI reflects jump status gracefully.
        }
    }

    /// Queries `Device/lan_list_peers` on owned online cloud hosts when signed in (strictly 1 hop;
    /// NEVER called on shared devices, offline/unpaired hosts, or relayed peers). Silently degrades
    /// to empty when talking to older `<= 3.0.0-beta.8` Connectors.
    func refreshCloudRelayedPeers(hostDeviceID: String? = nil) async {
        guard isSignedIn else { return }
        let boundAccount = accountScope
        let eligibleHosts = cloudDevices.filter { dev in
            if let hostDeviceID, dev.id != hostDeviceID { return false }
            guard !dev.isShared, !isLanDevice(dev.id) else { return false }
            return isDeviceAccessible(dev)
        }
        guard !eligibleHosts.isEmpty else { return }

        var tasks: [Task<Void, Never>] = []
        for host in eligibleHosts {
            guard let task = try? boundAccount.launch({ @MainActor [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                let hostName = self.resolveDeviceDisplayName(deviceID: host.id)
                let prevOnlineIDs = Set(
                    self.lanRelayedPeers.values
                        .filter { $0.viaCloud && $0.relayHostDeviceID == host.id && $0.status == "online" }
                        .map(\.peerDeviceID)
                )
                do {
                    let result = try await self.tunnels.listDeviceLanPeers(
                        hostDeviceID: host.id,
                        includeDisabled: false
                    )
                    guard !boundAccount.isDisposed else { return }
                    if !result.supported {
                        if self.cloudRelayedPeersByHost.removeValue(forKey: host.id) != nil {
                            await self.reconcileRelayedPeersAndSyncTunnels()
                            guard !boundAccount.isDisposed else { return }
                            self.rebuildUnifiedDevicesList()
                            self.syncDeviceSessionWatchers()
                        }
                        return
                    }
                    let nextList = result.peers
                        .filter { $0.allowRelay != false }
                        .map {
                            LanRelayedDeviceMeta(
                                peer: $0,
                                hostDeviceIDOverride: host.id,
                                hostNameOverride: hostName,
                                viaCloud: true
                            )
                        }
                    let existing = self.cloudRelayedPeersByHost[host.id] ?? []
                    if existing == nextList {
                        return
                    }
                    if nextList.isEmpty {
                        self.cloudRelayedPeersByHost.removeValue(forKey: host.id)
                    } else {
                        self.cloudRelayedPeersByHost[host.id] = nextList
                    }
                    await self.reconcileRelayedPeersAndSyncTunnels()
                    guard !boundAccount.isDisposed else { return }
                    self.rebuildUnifiedDevicesList()
                    self.syncDeviceSessionWatchers()

                    for peer in self.lanRelayedPeers.values
                    where peer.viaCloud && peer.relayHostDeviceID == host.id && peer.status == "online" {
                        let peerID = peer.peerDeviceID
                        if !prevOnlineIDs.contains(peerID) || self.deviceProjects[peerID] == nil {
                            _ = try? boundAccount.launch { @MainActor [weak self] in
                                guard let self, !boundAccount.isDisposed else { return }
                                await self.refreshDeviceMetadata(deviceID: peerID)
                                guard !boundAccount.isDisposed else { return }
                                await self.refreshEncryptedDeviceSessions(deviceID: peerID)
                            }
                        }
                    }
                } catch {
                    // Keep last-known cloud-relayed peers on transient errors.
                }
            }) else { continue }
            tasks.append(task)
        }
        for task in tasks {
            await task.value
        }
    }

    // MARK: - Tunnel Pool Callbacks

    func handleLanEndpointConnected(
        deviceID: String,
        winningEndpoint: LanEndpointSpec,
        discoveredEndpoints: [LanEndpointSpec],
        hello: LanHelloPayload,
        latencyMs: Int
    ) {
        if let updated = lanStore.recordSuccessfulConnection(
            deviceID: deviceID,
            winningEndpoint: winningEndpoint,
            discoveredEndpoints: discoveredEndpoints,
            cloudDeviceID: hello.cloudDeviceID,
            name: hello.deviceName,
            color: hello.deviceColor,
            updateColor: true,
            nowISO: clockService.nowISO8601()
        ) {
            replaceLanDirectRecordInMemory(updated)
        }
        lanDirectPresence[deviceID] = "online"
        lanDirectStatus[deviceID] = LanDirectConnectionStatus(
            activeEndpoint: LanCrypto.formatEndpointHostPort(host: winningEndpoint.host, port: winningEndpoint.port),
            activeEndpointKind: winningEndpoint.kind,
            latencyMs: latencyMs,
            lastError: nil
        )
        lanRevision &+= 1
        rebuildUnifiedDevicesList()
    }

    func handleLanConnectionFailed(deviceID: String, message: String) {
        guard isLanDirectDevice(deviceID) else { return }
        lanDirectPresence[deviceID] = "offline"
        var status = lanDirectStatus[deviceID] ?? LanDirectConnectionStatus()
        status.lastError = message
        lanDirectStatus[deviceID] = status
        lanRevision &+= 1
        rebuildUnifiedDevicesList()
    }

    // MARK: - Endpoint Pinning & Direct LAN Device Removal

    func setLanPinnedEndpoint(deviceID: String, endpointKey: String?) async {
        guard let updated = lanStore.setPinnedEndpoint(deviceID: deviceID, endpointKey: endpointKey) else { return }
        await tunnels.registerLanDirectDevice(updated)
        replaceLanDirectRecordInMemory(updated)
        await tunnels.invalidate(deviceID: deviceID)
        await refreshLanDirectDevice(deviceID: deviceID)
    }

    func addLanCustomEndpoint(deviceID: String, rawAddress: String) async throws {
        guard let parsed = LanCrypto.parseEndpointString(rawAddress, defaultPort: LanConstants.defaultPort, kind: .custom) else {
            throw LanError(.invalidEndpoints, "请输入合法的地址，例如 192.168.1.42:17420 或 100.88.1.9:17420。")
        }
        guard let updated = lanStore.addCustomEndpoint(deviceID: deviceID, endpoint: parsed) else { return }
        await tunnels.registerLanDirectDevice(updated)
        replaceLanDirectRecordInMemory(updated)
    }

    func removeLanCustomEndpoint(deviceID: String, endpointKey: String) async {
        guard let updated = lanStore.removeEndpoint(deviceID: deviceID, endpointKey: endpointKey) else { return }
        await tunnels.registerLanDirectDevice(updated)
        replaceLanDirectRecordInMemory(updated)
    }

    func removeLanDirectDevice(deviceID: String) async {
        guard isLanDirectDevice(deviceID) else { return }
        await disconnectLanPrimaryHost()
    }

    #if DEBUG
    /// Seeds in-memory-only (never written to Keychain/disk) sample LAN or cloud-account 1-hop relay
    /// devices for visual Simulator QA (`AA_DEBUG_LAN_PREVIEW=...`).
    func seedDebugLanPreviewData(mode: String) {
        if mode == "cloud_relay_sidebar"
            || mode == "cloud_relay_device"
            || mode == "cloud_relay_settings"
            || mode == "cloud_relay_host_lan_settings" {
            applyDebugLifecyclePreview(scopeLabel: "cloud:debug-preview")
            devicesLoaded = true
            devicesError = nil
            let nowISO = ISO8601DateFormatter().string(from: Date())
            let cloudHost = ListDevicesResponseDeviceRecord(
                id: "cloud-debug-mac-studio",
                name: "Mac Studio（办公室）",
                color: "emerald",
                platform: "macos",
                connectorVersion: "3.0.0-beta.8",
                modeHint: "normal",
                presence: "online",
                createdAt: nowISO,
                lastSeenAt: nowISO,
                ownership: "owned"
            )
            let cloudRelayedPeer = LanRelayedDeviceMeta(
                peerDeviceID: "cloud-relay-gpu-4090",
                name: "GPU Server 4090",
                color: "violet",
                platform: "linux",
                status: "online",
                relayHostDeviceID: cloudHost.id,
                relayHostName: cloudHost.name,
                activeEndpoint: "10.0.4.18:17420",
                activeEndpointKind: "lan",
                viaCloud: true,
                allowRelay: true
            )
            let offlineRelayedPeer = LanRelayedDeviceMeta(
                peerDeviceID: "cloud-relay-nas-box",
                name: "机房 NAS 节点",
                color: "blue",
                platform: "linux",
                status: "offline",
                relayHostDeviceID: cloudHost.id,
                relayHostName: cloudHost.name,
                activeEndpoint: "10.0.4.22:17420",
                activeEndpointKind: "lan",
                viaCloud: true,
                allowRelay: true
            )
            cloudDevices = [cloudHost]
            lanDirectDevices = []
            lanDirectPresence = [:]
            lanDirectStatus = [:]
            lanRelayedPeersByHost = [:]
            cloudRelayedPeersByHost = [cloudHost.id: [cloudRelayedPeer, offlineRelayedPeer]]
            lanRelayedPeers = [
                cloudRelayedPeer.peerDeviceID: cloudRelayedPeer,
                offlineRelayedPeer.peerDeviceID: offlineRelayedPeer,
            ]
            lanRevision &+= 1
            rebuildUnifiedDevicesList()

            if mode == "cloud_relay_device" {
                destination = .device(deviceID: cloudRelayedPeer.peerDeviceID)
            } else if mode == "cloud_relay_settings" {
                destination = .device(deviceID: cloudRelayedPeer.peerDeviceID)
                deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: cloudRelayedPeer.peerDeviceID,
                    initialSection: .general
                )
            }
            return
        }

        applyDebugLifecyclePreview(scopeLabel: "lan")
        devicesLoaded = true
        let directHost = LanDirectDeviceRecord(
            deviceID: "lan-debug-mac-studio",
            name: "Mac Studio（机房）",
            color: "emerald",
            platform: "darwin",
            e2ePublicKey: "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo",
            endpoints: [
                LanEndpointSpec(host: "192.168.10.42", port: 17420, kind: "lan"),
                LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn"),
                LanEndpointSpec(host: "mac-studio.local", port: 17420, kind: "mdns"),
            ],
            lastGoodEndpoint: "192.168.10.42:17420",
            pinnedEndpoint: nil
        )
        let relayedPeer = LanRelayedDeviceMeta(
            peerDeviceID: "lan-debug-gpu-box",
            name: "GPU Server 4090",
            color: "violet",
            platform: "linux",
            status: "online",
            relayHostDeviceID: directHost.deviceID,
            relayHostName: directHost.name,
            activeEndpoint: "10.0.4.18:17420",
            activeEndpointKind: "lan"
        )
        lanDirectDevices = [directHost]
        lanDirectPresence = [directHost.deviceID: "online"]
        lanDirectStatus = [
            directHost.deviceID: LanDirectConnectionStatus(
                activeEndpoint: "192.168.10.42:17420",
                activeEndpointKind: "lan",
                latencyMs: 3,
                lastError: nil
            )
        ]
        if mode == "single_host_only" {
            lanRelayedPeersByHost = [:]
            lanRelayedPeers = [:]
        } else {
            lanRelayedPeersByHost = [directHost.deviceID: [relayedPeer]]
            lanRelayedPeers = [relayedPeer.peerDeviceID: relayedPeer]
        }
        lanRevision &+= 1
        rebuildUnifiedDevicesList()

        if mode == "device_direct" {
            destination = .device(deviceID: directHost.deviceID)
        } else if mode == "device_relay" {
            destination = .device(deviceID: relayedPeer.peerDeviceID)
        }
    }
    #endif
}
