// Thin UI shell adapter for No-Login LAN / VPN Workbench & 1-Hop Jump Peer actions.
//
// All LAN topology state, per-peer child `Scope`s, direct probing, anti-detour deduplication,
// 1-hop relay reconciliation, and unified device projection live in pure Core
// `AppKernel.lanTopology` (`LanTopologyEngine`).

import AAClientCore
import Foundation
import MeshCall

@MainActor
extension AppModel {
    // MARK: - Snapshot Projection & Thin Read Queries

    func installLanTopologyObserver() {
        let weakBox = WeakAppModelBox(self)
        let rootScope = appScope
        let kernelRef = kernel
        kernel.lanTopology.setSuspended(isDebugLifecyclePreview)
        kernel.lanTopology.setDisplayNameResolver { deviceID in
            let dev = kernelRef.lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID })
            let info = kernelRef.workspaceSyncEngine.snapshot.deviceInfoByID[deviceID]
            return DeviceSync.resolveDeviceDisplayName(
                settingsName: info?.settings.deviceName,
                deviceName: dev?.name,
                statusName: info?.deviceName,
                hostname: info?.hostname,
                deviceID: deviceID
            )
        }
        _ = kernel.lanTopology.watch(scope: rootScope, emitCurrent: true) { snap in
            if Thread.isMainThread {
                MainActor.assumeIsolated {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.applyLanTopologySnapshot(snap)
                }
            } else {
                _ = try? rootScope.launchMainActor {
                    guard let model = weakBox.value, !model.appScope.isDisposed else { return }
                    model.applyLanTopologySnapshot(snap)
                }
            }
        }
    }

    func applyLanTopologySnapshot(_ snap: LanTopologySnapshot) {
        guard snap.revision >= lanRevision else { return }
        if cloudDevices != snap.cloudDevices { cloudDevices = snap.cloudDevices }
        if lanDirectDevices != snap.lanDirectDevices { lanDirectDevices = snap.lanDirectDevices }
        if lanDirectStatus != snap.lanDirectStatus { lanDirectStatus = snap.lanDirectStatus }
        if lanDirectPresence != snap.lanDirectPresence { lanDirectPresence = snap.lanDirectPresence }
        if lanRelayedPeersByHost != snap.lanRelayedPeersByHost { lanRelayedPeersByHost = snap.lanRelayedPeersByHost }
        if cloudRelayedPeersByHost != snap.cloudRelayedPeersByHost { cloudRelayedPeersByHost = snap.cloudRelayedPeersByHost }
        if lanRelayedPeers != snap.lanRelayedPeers { lanRelayedPeers = snap.lanRelayedPeers }
        if devices != snap.unifiedDevices { devices = snap.unifiedDevices }
        lanRevision = snap.revision
    }

    func cleanupRemovedLanDevices(_ removedIDs: Set<String>) {
        for removedID in removedIDs {
            stopDeviceSessionWatcher(deviceID: removedID)
            clearCachedDeviceState(deviceID: removedID)
        }
    }

    func deviceConnectionKind(_ deviceID: String) -> DeviceConnectionKind {
        _ = lanRevision
        return kernel.lanTopology.snapshot.deviceConnectionKind(deviceID) { [weak self] host in
            self?.isDeviceAccessible(host) ?? (host.presence == "online")
        }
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
            guard let host = cloudDevices.first(where: { $0.id == meta.relayHostDeviceID }), !host.isShared else {
                return false
            }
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
        kernel.lanTopology.snapshot.firstLevelKnownDeviceIDs()
    }

    var primaryLanHost: LanDirectDeviceRecord? {
        _ = lanRevision
        return lanDirectDevices.first
    }

    // MARK: - Thin Core Delegation & UI Workspace Lifecycle

    func hydratePersistedLanDevices() async {
        _ = await kernel.lanTopology.hydratePersistedPeers()
    }

    func enterLanWorkbench() async {
        isDebugLifecyclePreview = false
        let decision = accountSessionService.enterLanMode()
        applyAccountLifecycleTransition(decision.snapshot, action: decision.action)
        guard decision.snapshot.status == .lan else { return }
        await startLanOnlySession(boundAccount: accountSessionService.currentAccountScope)
    }

    func disconnectLanPrimaryHost() async {
        isDebugLifecyclePreview = false
        let decision = accountSessionService.exitLanMode()
        applyAccountLifecycleTransition(decision.snapshot, action: decision.action)
        for dev in devices {
            clearCachedDeviceState(deviceID: dev.id)
            await cache?.deleteSessionSlice(deviceID: dev.id)
        }
        let directIDs = lanDirectDevices.map(\.deviceID)
        for id in directIDs { try? trust.remove(deviceID: id) }
        _ = await kernel.lanTopology.clearAllDirectPeers()

        kernel.workspaceSyncEngine.resetForAccountScopeRotation()
        applyWorkspaceSyncSnapshot(kernel.workspaceSyncEngine.snapshot)
        sessionNotificationTracker.removeAll()
        notificationDedup.removeAll()
        interruptTracker.removeAll()
        showingSettings = false
        deviceSettingsTarget = nil
        showingLanConnectSheet = false
        destination = .newSession()
        notifyTrustStateChanged()
        let notifService = (try? appScope.require(PeripheralKeys.notification)) ?? notificationService
        _ = await notifService.dismissLiveActivity()
    }

    func startLanOnlySession(boundAccount: Scope? = nil) async {
        let activeAccount = boundAccount ?? accountScope
        guard isLanOnlyMode, !activeAccount.isDisposed else { return }
        await hydratePersistedLanDevices()
        guard !activeAccount.isDisposed else { return }
        let resources = kernel.bindAccountResources(
            accountID: nil,
            accountScopeKey: "lan-local",
            accountScope: activeAccount
        )
        let localCache = resources.cache
        self.cache = localCache
        self.subscriptionUsageStore.attachPersistence(resources.subscriptionUsagePersistence)
        await kernel.workspaceSyncEngine.hydrateOfflineCache(
            includeCloudDevices: false,
            boundAccount: activeAccount
        )
        guard !activeAccount.isDisposed else { return }
        applyWorkspaceSyncSnapshot(kernel.workspaceSyncEngine.snapshot)
        if pushEnabledByUser {
            onEnsureLocalNotificationPermission?()
        }
        await probeAndRefreshAllLanDirectDevices()
    }

    func replaceLanDirectRecordInMemory(_ record: LanDirectDeviceRecord) {
        _ = kernel.lanTopology.replaceDirectRecordInMemory(record)
    }

    func reconcileRelayedPeersAndSyncTunnels() async {
        let res = await kernel.lanTopology.reconcileRelayedPeersAndSyncTunnels()
        cleanupRemovedLanDevices(res.removedDeviceIDs)
    }

    func syncDeviceTopologyDomain() {
        _ = kernel.lanTopology.recomputeUnifiedDevices()
    }

    func addOrUpdatePairedLanDevice(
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
        for oldID in res.removedDeviceIDs {
            try? trust.remove(deviceID: oldID)
        }
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        notifyTrustStateChanged()

        if activateImmediately {
            isDebugLifecyclePreview = false
            let decision = accountSessionService.enterLanMode()
            applyAccountLifecycleTransition(decision.snapshot, action: decision.action)
            if cache == nil {
                await startLanOnlySession(boundAccount: accountSessionService.currentAccountScope)
            } else {
                await refreshLanDirectDevice(deviceID: record.deviceID)
            }
        }
    }

    func probeAndRefreshAllLanDirectDevices() async {
        await kernel.lanTopology.connectAllDirectPeers(forceRefresh: false)
        for host in lanDirectDevices where lanDirectPresence[host.deviceID] == "online" {
            await hydrateOnlineDirectHost(host.deviceID)
        }
        syncDeviceSessionWatchers()
    }

    func refreshLanDirectDevice(deviceID: String, boundScope: Scope? = nil) async {
        let activeScope = boundScope ?? accountScope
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
                stopDeviceSessionWatcher(deviceID: peer.peerDeviceID)
            }
        }
        syncDeviceSessionWatchers()
    }

    private func hydrateOnlineDirectHost(_ deviceID: String) async {
        let boundAccount = accountScope
        guard !boundAccount.isDisposed else { return }
        await refreshDeviceMetadata(deviceID: deviceID)
        guard !boundAccount.isDisposed else { return }
        await refreshEncryptedDeviceSessions(deviceID: deviceID)
        guard !boundAccount.isDisposed else { return }
        for peer in lanRelayedPeers.values where peer.relayHostDeviceID == deviceID && !peer.viaCloud && peer.status == "online" {
            let peerID = peer.peerDeviceID
            _ = try? boundAccount.launch { @MainActor [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: peerID)
                guard !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: peerID)
            }
        }
    }

    func refreshLanJumpPeers(hostDeviceID: String) async {
        let boundAccount = accountScope
        let res = await kernel.lanTopology.refreshLanJumpPeers(hostDeviceID: hostDeviceID)
        guard !boundAccount.isDisposed else { return }
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        syncDeviceSessionWatchers()
        for peerID in res.newlyOnlineRelayedIDs {
            _ = try? boundAccount.launch { @MainActor [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: peerID)
                guard !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: peerID)
            }
        }
    }

    func refreshCloudRelayedPeers(hostDeviceID: String? = nil) async {
        let boundAccount = accountScope
        let res = await kernel.lanTopology.refreshCloudRelayedPeers(hostDeviceID: hostDeviceID)
        guard !boundAccount.isDisposed else { return }
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        if res.devicesChanged || !res.newlyOnlineRelayedIDs.isEmpty {
            syncDeviceSessionWatchers()
        }
        for peerID in res.newlyOnlineRelayedIDs where deviceProjects[peerID] == nil || res.devicesChanged {
            _ = try? boundAccount.launch { @MainActor [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: peerID)
                guard !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: peerID)
            }
        }
    }

    func handleLanEndpointConnected(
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

    func handleLanConnectionFailed(deviceID: String, message: String) {
        kernel.lanTopology.handleDirectLanFailed(deviceID: deviceID, message: message)
    }

    func setLanPinnedEndpoint(deviceID: String, endpointKey: String?) async {
        guard await kernel.lanTopology.setPinnedEndpoint(deviceID: deviceID, endpointKey: endpointKey) != nil else { return }
        await refreshLanDirectDevice(deviceID: deviceID)
    }

    func addLanCustomEndpoint(deviceID: String, rawAddress: String) async throws {
        _ = try await kernel.lanTopology.addCustomEndpoint(deviceID: deviceID, rawAddress: rawAddress)
    }

    func removeLanCustomEndpoint(deviceID: String, endpointKey: String) async {
        _ = await kernel.lanTopology.removeCustomEndpoint(deviceID: deviceID, endpointKey: endpointKey)
    }

    func removeLanDirectDevice(deviceID: String) async {
        guard isLanDirectDevice(deviceID) else { return }
        await disconnectLanPrimaryHost()
    }
}
