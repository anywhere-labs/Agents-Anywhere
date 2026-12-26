import Foundation
import MeshCall

/// LAN direct-peer, 1-hop jump-peer, and cloud-relayed-peer actions extracted from
/// `WorkspaceStore` to keep each pure Core Store file concise and single-purpose.
@MainActor
extension WorkspaceStore {
    public var primaryLanHost: LanDirectDeviceRecord? {
        _ = lanRevision
        return lanDirectDevices.first
    }

    public func deviceConnectionKind(_ deviceID: String) -> LanDeviceConnectionKind {
        _ = lanRevision
        return kernel.lanTopology.snapshot.deviceConnectionKind(deviceID) { [weak self] host in
            self?.isDeviceAccessible(host) ?? (host.presence == "online")
        }
    }

    public func isLanDirectDevice(_ deviceID: String) -> Bool {
        lanDirectDevices.contains(where: { $0.deviceID == deviceID })
    }

    public func isLanRelayedDevice(_ deviceID: String) -> Bool {
        lanRelayedPeers[deviceID] != nil
    }

    public func isCloudRelayedLanDevice(_ deviceID: String) -> Bool {
        _ = lanRevision
        return lanRelayedPeers[deviceID]?.viaCloud == true
    }

    public func isLanDevice(_ deviceID: String) -> Bool {
        isLanDirectDevice(deviceID) || isLanRelayedDevice(deviceID)
    }

    public func firstLevelKnownDeviceIDs() -> Set<String> {
        kernel.lanTopology.snapshot.firstLevelKnownDeviceIDs()
    }

    public func isRelayHostAccessible(meta: LanRelayedDeviceMeta) -> Bool {
        if meta.viaCloud {
            guard let host = cloudDevices.first(where: { $0.id == meta.relayHostDeviceID }), !host.isShared else {
                return false
            }
            return isDeviceAccessible(host)
        }
        return lanDirectPresence[meta.relayHostDeviceID] == "online"
    }

    public func devicesJsonForBridge() -> JSONValue? {
        _ = lanRevision
        return BridgeDeviceListSerializer.encode(
            devices: devices,
            directLanDevices: lanDirectDevices,
            directLanStatus: lanDirectStatus,
            relayedPeers: lanRelayedPeers
        )
    }

    public func cleanupRemovedLanDevices(_ removedIDs: Set<String>) {
        for removedID in removedIDs {
            kernel.workspaceSyncEngine.stopDeviceWatchers(for: removedID)
            clearCachedDeviceState(deviceID: removedID)
        }
    }

    public func hydratePersistedLanDevices() async {
        _ = await kernel.lanTopology.hydratePersistedPeers()
    }

    public func enterLanWorkbench() async {
        isDebugLifecyclePreview = false
        _ = await kernel.accountLifecycle.enterLanMode(autoStartSession: true)
    }

    public func disconnectLanPrimaryHost() async {
        isDebugLifecyclePreview = false
        for dev in devices { subscriptionUsageStore.invalidateDevice(dev.id) }
        await kernel.accountLifecycle.exitLanMode(clearTrust: true)
        notifyTrustStateChanged()
    }

    public func startLanOnlySession(boundAccount: Scope? = nil) async {
        await kernel.accountLifecycle.startLanOnlySession(boundAccount: boundAccount)
    }

    public func replaceLanDirectRecordInMemory(_ record: LanDirectDeviceRecord) {
        _ = kernel.lanTopology.replaceDirectRecordInMemory(record)
    }

    public func syncDeviceTopologyDomain() {
        _ = kernel.lanTopology.recomputeUnifiedDevices()
    }

    public func reconcileRelayedPeersAndSyncTunnels() async {
        let res = await kernel.lanTopology.reconcileRelayedPeersAndSyncTunnels()
        cleanupRemovedLanDevices(res.removedDeviceIDs)
    }

    public func addOrUpdatePairedLanDevice(
        _ record: LanDirectDeviceRecord,
        winningEndpoint: LanEndpointSpec?,
        activateImmediately: Bool = false
    ) async {
        guard !isSignedIn else { return }
        let res = await kernel.lanTopology.upsertPairedPeer(
            record,
            winningEndpoint: winningEndpoint,
            verifyTunnel: !activateImmediately
        )
        for oldID in res.removedDeviceIDs { try? kernel.trustStore.remove(deviceID: oldID) }
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        notifyTrustStateChanged()
        if activateImmediately {
            isDebugLifecyclePreview = false
            let wasCached = (cache != nil)
            _ = await kernel.accountLifecycle.enterLanMode(autoStartSession: !wasCached)
            if wasCached { await refreshLanDirectDevice(deviceID: record.deviceID) }
        }
    }

    public func probeAndRefreshAllLanDirectDevices() async {
        await kernel.lanTopology.connectAllDirectPeers(forceRefresh: false)
        for host in lanDirectDevices where lanDirectPresence[host.deviceID] == "online" {
            await hydrateOnlineDirectHost(host.deviceID)
        }
        syncDeviceSessionWatchers()
    }

    public func refreshLanDirectDevice(deviceID: String, boundScope: Scope? = nil) async {
        let activeScope = boundScope ?? kernel.accountScope
        guard !activeScope.isDisposed else { return }
        let online = await kernel.lanTopology.connectDirectPeer(
            deviceID: deviceID,
            forceRefresh: false,
            boundScope: boundScope
        )
        guard !activeScope.isDisposed else { return }
        if online {
            await hydrateOnlineDirectHost(deviceID)
        } else {
            for peer in lanRelayedPeersByHost[deviceID] ?? [] {
                kernel.workspaceSyncEngine.stopDeviceWatchers(for: peer.peerDeviceID)
            }
        }
        syncDeviceSessionWatchers()
    }

    private func hydrateOnlineDirectHost(_ deviceID: String) async {
        let boundAccount = kernel.accountScope
        guard !boundAccount.isDisposed else { return }
        await refreshDeviceMetadata(deviceID: deviceID)
        guard !boundAccount.isDisposed else { return }
        await refreshEncryptedDeviceSessions(deviceID: deviceID)
        guard !boundAccount.isDisposed else { return }
        for peer in lanRelayedPeers.values where peer.relayHostDeviceID == deviceID && !peer.viaCloud && peer.status == "online" {
            let peerID = peer.peerDeviceID
            _ = try? boundAccount.launchMainActor { [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: peerID)
                guard !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: peerID)
            }
        }
    }

    public func refreshLanJumpPeers(hostDeviceID: String) async {
        let boundAccount = kernel.accountScope
        let res = await kernel.lanTopology.refreshLanJumpPeers(hostDeviceID: hostDeviceID)
        guard !boundAccount.isDisposed else { return }
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        syncDeviceSessionWatchers()
        for peerID in res.newlyOnlineRelayedIDs {
            _ = try? boundAccount.launchMainActor { [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: peerID)
                guard !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: peerID)
            }
        }
    }

    public func refreshCloudRelayedPeers(hostDeviceID: String? = nil) async {
        let boundAccount = kernel.accountScope
        let res = await kernel.lanTopology.refreshCloudRelayedPeers(hostDeviceID: hostDeviceID)
        guard !boundAccount.isDisposed else { return }
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        if res.devicesChanged || !res.newlyOnlineRelayedIDs.isEmpty { syncDeviceSessionWatchers() }
        for peerID in res.newlyOnlineRelayedIDs where deviceProjects[peerID] == nil || res.devicesChanged {
            _ = try? boundAccount.launchMainActor { [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: peerID)
                guard !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: peerID)
            }
        }
    }

    public func handleLanEndpointConnected(
        deviceID: String,
        winningEndpoint: LanEndpointSpec,
        discoveredEndpoints: [LanEndpointSpec],
        hello: LanHelloPayload,
        latencyMs: Int
    ) {
        kernel.lanTopology.handleDirectLanConnected(
            deviceID: deviceID,
            winningEndpoint: winningEndpoint,
            discoveredEndpoints: discoveredEndpoints,
            hello: hello,
            latencyMs: latencyMs
        )
    }

    public func handleLanConnectionFailed(deviceID: String, message: String) {
        kernel.lanTopology.handleDirectLanFailed(deviceID: deviceID, message: message)
    }

    public func setLanPinnedEndpoint(deviceID: String, endpointKey: String?) async {
        guard await kernel.lanTopology.setPinnedEndpoint(deviceID: deviceID, endpointKey: endpointKey) != nil else { return }
        await refreshLanDirectDevice(deviceID: deviceID)
    }

    public func addLanCustomEndpoint(deviceID: String, rawAddress: String) async throws {
        _ = try await kernel.lanTopology.addCustomEndpoint(deviceID: deviceID, rawAddress: rawAddress)
    }

    public func removeLanCustomEndpoint(deviceID: String, endpointKey: String) async {
        _ = await kernel.lanTopology.removeCustomEndpoint(deviceID: deviceID, endpointKey: endpointKey)
    }

    public func removeLanDirectDevice(deviceID: String) async {
        guard isLanDirectDevice(deviceID) else { return }
        await disconnectLanPrimaryHost()
    }
}
