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

    // MARK: - No-Login LAN Workbench Lifecycle

    func hydratePersistedLanDevices() async {
        let stored = lanStore.allDevices()
        lanDirectDevices = stored
        for record in stored {
            await tunnels.registerLanDirectDevice(record)
        }
        rebuildUnifiedDevicesList()
    }

    /// Enters the local/LAN workbench without requiring cloud sign-in.
    func enterLanWorkbench() async {
        isLanWorkbenchActive = true
        if !isSignedIn {
            await startLanOnlySession()
        }
    }

    /// Exits no-login LAN mode back to the welcome/sign-in screen while preserving saved LAN pairings.
    func exitLanWorkbench() async {
        guard !isSignedIn else { return }
        for task in lanProbeTasks.values { task.cancel() }
        lanProbeTasks.removeAll()
        for dev in devices {
            stopDeviceSessionWatcher(deviceID: dev.id)
        }
        await tunnels.closeAll()
        lanDirectPresence = [:]
        lanDirectStatus = [:]
        lanRelayedPeersByHost = [:]
        lanRelayedPeers = [:]
        isLanWorkbenchActive = false
        destination = .newSession()
        rebuildUnifiedDevicesList()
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
        if let idx = lanDirectDevices.firstIndex(where: { $0.deviceID == record.deviceID }) {
            lanDirectDevices[idx] = record
        } else {
            lanDirectDevices.append(record)
        }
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
        let cloudIDSet = Set(cloudDevices.map(\.id))
        var combined: [ListDevicesResponseDeviceRecord] = cloudDevices

        // 1) Direct LAN hosts (deduped against cloud devices by both `deviceID` and `cloudDeviceID`).
        var firstLevelIDs = cloudIDSet
        for rec in lanDirectDevices {
            if cloudIDSet.contains(rec.deviceID) { continue }
            if let cid = rec.cloudDeviceID, !cid.isEmpty, cloudIDSet.contains(cid) { continue }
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

        // 2) Strictly 1-hop relayed peers (anti-detour: never duplicate any first-level device).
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
        if !isSignedIn && !isLanWorkbenchActive {
            isLanWorkbenchActive = true
        }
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

        if !isSignedIn && cache == nil {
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
        lanProbeTasks.removeValue(forKey: deviceID)?.cancel()
        stopDeviceSessionWatcher(deviceID: deviceID)
        let hostedPeerIDs = (lanRelayedPeersByHost.removeValue(forKey: deviceID) ?? []).map(\.peerDeviceID)
        for peerID in hostedPeerIDs {
            stopDeviceSessionWatcher(deviceID: peerID)
            clearCachedDeviceState(deviceID: peerID)
            await cache?.deleteSessionSlice(deviceID: peerID)
            if case .device(let active) = destination, active == peerID {
                destination = .newSession()
            } else if case .conversation(let active, _) = destination, active == peerID {
                destination = .newSession()
            }
        }
        _ = try? lanStore.remove(deviceID: deviceID)
        try? trust.remove(deviceID: deviceID)
        await tunnels.unregisterLanDirectDevice(deviceID: deviceID)
        lanDirectDevices.removeAll { $0.deviceID == deviceID }
        lanDirectPresence.removeValue(forKey: deviceID)
        lanDirectStatus.removeValue(forKey: deviceID)
        clearCachedDeviceState(deviceID: deviceID)
        await cache?.deleteSessionSlice(deviceID: deviceID)
        reconcileRelayedPeersAgainstFirstLevel()
        rebuildUnifiedDevicesList()
        notifyTrustStateChanged()

        if case .device(let active) = destination, active == deviceID {
            destination = .newSession()
        } else if case .conversation(let active, _) = destination, active == deviceID {
            destination = .newSession()
        }
        syncLiveActivity()
    }

    #if DEBUG
    /// Seeds in-memory-only (never written to Keychain/disk) sample direct LAN + 1-hop relayed
    /// devices for visual Simulator QA (`AA_DEBUG_LAN_PREVIEW=...`).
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
        if !lanDirectDevices.contains(where: { $0.deviceID == directHost.deviceID }) {
            lanDirectDevices.append(directHost)
        }
        lanDirectPresence[directHost.deviceID] = "online"
        lanDirectStatus[directHost.deviceID] = LanDirectConnectionStatus(
            activeEndpoint: "192.168.10.42:17420",
            activeEndpointKind: "lan",
            latencyMs: 3,
            lastError: nil
        )
        lanRelayedPeersByHost[directHost.deviceID] = [relayedPeer]
        lanRelayedPeers[relayedPeer.peerDeviceID] = relayedPeer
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
