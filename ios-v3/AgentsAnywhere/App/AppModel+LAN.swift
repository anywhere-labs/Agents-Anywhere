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
            let hostOnline = lanDirectPresence[meta.relayHostDeviceID] == "online"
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

    func isLanDevice(_ deviceID: String) -> Bool {
        isLanDirectDevice(deviceID) || isLanRelayedDevice(deviceID)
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
        guard !isSignedIn else { return }
        isLanWorkbenchActive = true
        await startLanOnlySession()
    }

    /// Disconnects the current primary LAN host, clears local LAN connection state & tunnels,
    /// and immediately returns to the sign-in welcome screen.
    func disconnectLanPrimaryHost() async {
        for task in lanProbeTasks.values { task.cancel() }
        lanProbeTasks.removeAll()
        for dev in devices {
            stopDeviceSessionWatcher(deviceID: dev.id)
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
        lanRelayedPeers = [:]
        mergedSessions = []
        devicesLoaded = false
        devicesError = nil
        showingSettings = false
        deviceSettingsTarget = nil
        showingLanConnectSheet = false
        destination = .newSession()
        isLanWorkbenchActive = false
        lanRevision &+= 1
        notifyTrustStateChanged()
        rebuildUnifiedDevicesList()
        syncLiveActivity()
    }

    func startLanOnlySession() async {
        await hydratePersistedLanDevices()
        let localCache = LocalCache.forAccount("lan-local")
        self.cache = localCache
        let cacheDirectory = await localCache.directory
        self.subscriptionUsageStore.attachPersistence(
            FileSubscriptionUsagePersistence(directory: cacheDirectory)
        )
        let slices = await localCache.allSessionSlices(deviceIDs: devices.map(\.id))
        self.merger = SessionMerger(initialCache: slices, localE2EEDevices: trust.pinnedDeviceIDs())
        let hydrated = merger.mergedSessions(sortMode: sortMode)
        self.mergedSessions = hydrated
        self.devicesLoaded = true
        self.devicesError = nil
        await probeAndRefreshAllLanDirectDevices()
    }

    // MARK: - Unified Device List & Anti-Detour Reconciliation

    func replaceLanDirectRecordInMemory(_ record: LanDirectDeviceRecord) {
        // Mobile LAN mode connects to strictly 1 primary host at a time.
        lanDirectDevices = [record]
        lanRevision &+= 1
        rebuildUnifiedDevicesList()
    }

    func reconcileRelayedPeersAgainstFirstLevel() {
        let firstLevelIDs = firstLevelKnownDeviceIDs()
        var allRaw: [LanRelayedPeerInfo] = []
        for (hostID, hostPeers) in lanRelayedPeersByHost {
            guard lanDirectDevices.contains(where: { $0.deviceID == hostID }) else { continue }
            for meta in hostPeers {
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
                    allowRelay: true,
                    activeEndpoint: meta.activeEndpoint,
                    activeEndpointKind: meta.activeEndpointKind
                ))
            }
        }
        let filtered = LanAntiDetour.filterRelayedPeers(allRaw, firstLevelKnownIDs: firstLevelIDs)
        var nextMap: [String: LanRelayedDeviceMeta] = [:]
        for peer in filtered {
            let liveHostName = lanDirectDevices.first(where: { $0.deviceID == peer.relayHostDeviceID })?.name ?? peer.relayHostName
            nextMap[peer.peerDeviceID] = LanRelayedDeviceMeta(peer: peer, hostNameOverride: liveHostName)
        }
        let removedIDs = Set(lanRelayedPeers.keys).subtracting(nextMap.keys)
        lanRelayedPeers = nextMap
        lanRevision &+= 1

        for removedID in removedIDs {
            stopDeviceSessionWatcher(deviceID: removedID)
            clearCachedDeviceState(deviceID: removedID)
            Task { await self.tunnels.unregisterLanRelayedPeer(deviceID: removedID) }
        }
        for meta in nextMap.values {
            Task { await self.tunnels.registerLanRelayedPeer(meta) }
        }
    }

    func rebuildUnifiedDevicesList() {
        // Signed-in cloud accounts exclusively use cloud devices; LAN mode is a standalone signed-out mode.
        if isSignedIn {
            if devices != cloudDevices {
                devices = cloudDevices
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
        let sortedRelayed = lanRelayedPeers.values.sorted { lhs, rhs in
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
        winningEndpoint: LanEndpointSpec?
    ) async {
        guard !isSignedIn else { return }

        // Single-primary-host enforcement: replace any previously paired direct LAN host cleanly.
        let previousHosts = lanDirectDevices.filter { $0.deviceID != record.deviceID }
        for old in previousHosts {
            lanProbeTasks.removeValue(forKey: old.deviceID)?.cancel()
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

        isLanWorkbenchActive = true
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
        lanDirectPresence[record.deviceID] = "online"
        reconcileRelayedPeersAgainstFirstLevel()
        rebuildUnifiedDevicesList()

        if cache == nil {
            await startLanOnlySession()
        } else {
            await refreshLanDirectDevice(deviceID: record.deviceID)
        }
    }

    func probeAndRefreshAllLanDirectDevices() async {
        let targets = lanDirectDevices.map(\.deviceID)
        guard !targets.isEmpty else { return }
        let tasks = targets.map { deviceID in
            Task { @MainActor [weak self] in
                await self?.refreshLanDirectDevice(deviceID: deviceID)
            }
        }
        for task in tasks {
            await task.value
        }
    }

    func refreshLanDirectDevice(deviceID: String) async {
        guard let record = lanDirectDevices.first(where: { $0.deviceID == deviceID }) else { return }
        await tunnels.registerLanDirectDevice(record)
        do {
            _ = try await tunnels.tunnel(for: deviceID)
            lanDirectPresence[deviceID] = "online"
            if var status = lanDirectStatus[deviceID] {
                status.lastError = nil
                lanDirectStatus[deviceID] = status
            }
            lanRevision &+= 1
            rebuildUnifiedDevicesList()
            await refreshDeviceMetadata(deviceID: deviceID)
            await refreshEncryptedDeviceSessions(deviceID: deviceID)
            await refreshLanJumpPeers(hostDeviceID: deviceID)
            syncDeviceSessionWatchers()
        } catch {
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
            lanRevision &+= 1
            rebuildUnifiedDevicesList()
        }
    }

    /// Queries `Device/lan_list_peers` on a DIRECT LAN host A (strictly 1 hop; NEVER called on relayed peers).
    func refreshLanJumpPeers(hostDeviceID: String) async {
        // Hard 1-hop invariant: never query `lan_list_peers` on a relayed device.
        guard isLanDirectDevice(hostDeviceID), !isLanRelayedDevice(hostDeviceID) else { return }
        let hostName = lanDirectDevices.first(where: { $0.deviceID == hostDeviceID })?.name ?? resolveDeviceDisplayName(deviceID: hostDeviceID)
        do {
            let response = try await tunnels.withDeviceClient(for: hostDeviceID) { client in
                try await client.lanListPeers()
            }
            let metas = response.peers.map { LanRelayedDeviceMeta(peer: $0, hostNameOverride: hostName) }
            lanRelayedPeersByHost[hostDeviceID] = metas
            reconcileRelayedPeersAgainstFirstLevel()
            rebuildUnifiedDevicesList()
            syncDeviceSessionWatchers()

            // Eagerly hydrate projects and sessions for online relayed peers.
            for peer in lanRelayedPeers.values where peer.relayHostDeviceID == hostDeviceID && peer.status == "online" {
                let peerID = peer.peerDeviceID
                Task {
                    await self.refreshDeviceMetadata(deviceID: peerID)
                    await self.refreshEncryptedDeviceSessions(deviceID: peerID)
                }
            }
        } catch let mc as MeshCallError where mc.code == .methodNotFound || mc.code == .permissionDenied {
            // Host has jump relay disabled or runs an older Connector without `lan_list_peers`.
            if lanRelayedPeersByHost.removeValue(forKey: hostDeviceID) != nil {
                reconcileRelayedPeersAgainstFirstLevel()
                rebuildUnifiedDevicesList()
            }
        } catch {
            // Keep last-known relayed list on transient blips so UI reflects jump status gracefully.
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
            updateColor: true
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
    /// Seeds in-memory-only (never written to Keychain/disk) sample single primary LAN host + optional
    /// 1-hop relayed peer for visual Simulator QA (`AA_DEBUG_LAN_PREVIEW=...`).
    func seedDebugLanPreviewData(mode: String) {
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
