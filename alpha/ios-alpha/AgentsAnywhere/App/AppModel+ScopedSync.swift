// AppModel extension for structured Cordis-Lite `Scope`-driven Control Plane sync,
// per-device `watch_sessions` / `Device/watch` streams, and debounced offline slice persistence.
//
// Scope tree owned here under `accountScope`:
// - `devicesWatchSlot`: `ControlPlaneClient.watchDevices()` stream
// - `sessionsSlot`: `ControlPlaneClient.listSessions()` + encrypted direct catch-up
// - `deviceTopologyService.deviceScope(for:)` (`device:<id>`): owns generated `CordisRpcPlugins`
//   plus per-device `sessionWatch`, `deviceWatch`, and debounced `cacheSave` child slots so
//   offline/removal/account reset disposes all of them atomically.

import AAClientCore
import Foundation
import MeshCall

final class AccountScopeObserverEntry: @unchecked Sendable {
    let ownerID: ObjectIdentifier
    weak var owner: AnyObject?
    let handler: @MainActor (Scope) -> Void
    private let lock = NSLock()
    private var disposer: Disposable?

    init(owner: AnyObject, handler: @escaping @MainActor (Scope) -> Void) {
        self.ownerID = ObjectIdentifier(owner)
        self.owner = owner
        self.handler = handler
    }

    func setDisposer(_ disposer: @escaping Disposable) {
        lock.withLock { self.disposer = disposer }
    }

    func dispose() {
        let fn = lock.withLock { () -> Disposable? in
            let current = disposer
            disposer = nil
            return current
        }
        fn?()
    }
}

private final class DeviceScopeSlots: Sendable {
    let sessionWatch = ScopedTaskSlot()
    let deviceWatch = ScopedTaskSlot()
    let cacheSave = ScopedTaskSlot()
}

private let deviceScopeSlotsKey = ServiceKey<DeviceScopeSlots>("device-slots")

@MainActor
extension AppModel {
    // MARK: - Account Scope Rotation & Scoped RPC Resolution

    /// Atomically tears down the current `accountScope` via `accountSessionService` (cascading to
    /// `deviceTopologyService` device scopes, LAN peer scopes, watchers, and attached bridge scopes)
    /// and forks a fresh `accountScope` under `appScope`.
    @discardableResult
    func resetAccountScope(_ label: String) -> Scope {
        devicesWatchSlot.clear()
        sessionsSlot.clear()
        lanPeerScopes.disposeAll()
        authSessionEpoch &+= 1
        return accountSessionService.rotateAccountScope(label)
    }

    func observeAccountScopeChanges(owner: AnyObject, _ handler: @escaping @MainActor (Scope) -> Void) {
        removeAccountScopeObserver(owner: owner)
        let entry = AccountScopeObserverEntry(owner: owner, handler: handler)
        let disposer = accountSessionService.onAccountScopeChanged { [weak self, weak entry] transition in
            guard let nextAccount = transition.accountScope else { return }
            let invoke: @MainActor () -> Void = {
                guard let entry else { return }
                guard entry.owner != nil else {
                    entry.dispose()
                    self?.accountScopeObserverEntries.removeAll { $0 === entry || $0.owner == nil }
                    return
                }
                entry.handler(nextAccount)
            }
            if Thread.isMainThread {
                MainActor.assumeIsolated { invoke() }
            } else {
                Task { @MainActor in invoke() }
            }
        }
        entry.setDisposer(disposer)
        accountScopeObserverEntries.append(entry)
    }

    func removeAccountScopeObserver(owner: AnyObject) {
        let targetID = ObjectIdentifier(owner)
        var remaining: [AccountScopeObserverEntry] = []
        remaining.reserveCapacity(accountScopeObserverEntries.count)
        for entry in accountScopeObserverEntries {
            if entry.owner == nil || entry.ownerID == targetID {
                entry.dispose()
            } else {
                remaining.append(entry)
            }
        }
        accountScopeObserverEntries = remaining
    }

    /// Resolves the mounted Cordis-Lite `DeviceClient` from `deviceTopologyService`, falling back
    /// to a `ScopedMeshCallRPC`-wrapped `TunnelDeviceRPC` bound to `accountScope` when `deviceID`
    /// is not yet in the active topology.
    func scopedDeviceClient(for deviceID: String) -> DeviceClient {
        if let mounted = deviceTopologyService.deviceClient(for: deviceID) {
            return mounted
        }
        return DeviceClient(
            ScopedMeshCallRPC(tunnels.deviceRPC(for: deviceID), scope: accountScope),
            instance: deviceID
        )
    }

    /// Resolves the mounted Cordis-Lite `AgentsClient` from `deviceTopologyService`, falling back
    /// to a `ScopedMeshCallRPC`-wrapped `TunnelDeviceRPC` bound to `accountScope`.
    func scopedAgentsClient(for deviceID: String) -> AgentsClient {
        if let mounted = deviceTopologyService.agentsClient(for: deviceID) {
            return mounted
        }
        return AgentsClient(
            ScopedMeshCallRPC(tunnels.deviceRPC(for: deviceID), scope: accountScope),
            instance: deviceID
        )
    }

    private func ensureDeviceScope(_ deviceID: String, under account: Scope) -> (scope: Scope, slots: DeviceScopeSlots)? {
        guard !account.isDisposed,
              let scope = deviceTopologyService.ensureDeviceScope(for: deviceID),
              scope.isLive
        else {
            return nil
        }
        if let existing = scope.get(deviceScopeSlotsKey) {
            return (scope, existing)
        }
        let slots = DeviceScopeSlots()
        _ = try? scope.provide(deviceScopeSlotsKey, slots)
        return (scope, slots)
    }

    // MARK: - Live Streams & Offline Hydration

    func startConnectedSession(boundAccount: Scope? = nil) async {
        let activeAccount = boundAccount ?? resetAccountScope("cloud:\(currentUser?.id ?? "unknown")")
        guard !activeAccount.isDisposed else { return }
        self.projectsStore.resetAll()
        self.deviceProjects = [:]
        await tunnels.setClientUserName(currentUser?.displayName)
        guard !activeAccount.isDisposed else { return }
        _ = try? activeAccount.launch { @MainActor [weak self] in
            guard let self, !activeAccount.isDisposed else { return }
            if let fresh = try? await self.auth.refreshCurrentUser(force: false),
               !activeAccount.isDisposed {
                self.currentUser = fresh
                await self.tunnels.setClientUserName(fresh.displayName)
            }
        }
        if let uid = currentUser?.id {
            let localCache = LocalCache.forAccount(uid)
            self.cache = localCache
            let cacheDirectory = await localCache.directory
            guard !activeAccount.isDisposed else { return }
            self.subscriptionUsageStore.attachPersistence(
                FileSubscriptionUsagePersistence(directory: cacheDirectory)
            )
            Task(priority: .utility) {
                await localCache.clearConversationSnapshots()
            }
            let cachedDevices = await localCache.devices().map { applyingLocalSharedColor($0) }
            guard !activeAccount.isDisposed else { return }
            if !cachedDevices.isEmpty {
                self.cloudDevices = cachedDevices.filter { !isLanDevice($0.id) }
                self.rebuildUnifiedDevicesList()
                let slices = await localCache.allSessionSlices(deviceIDs: self.devices.map(\.id))
                guard !activeAccount.isDisposed else { return }
                self.merger = SessionMerger(initialCache: slices, localE2EEDevices: trust.pinnedDeviceIDs())
                let hydrated = merger.mergedSessions(sortMode: sortMode)
                self.seedObservedSessionStates(hydrated)
                self.mergedSessions = hydrated
            }
        }

        await syncPushRegistration(ensureSystemPermission: true)
        guard !activeAccount.isDisposed else { return }
        _ = try? activeAccount.launch { @MainActor [weak self] in
            guard let self, !activeAccount.isDisposed else { return }
            await self.hydratePushPreferences()
        }
        startWatchingDevices()
    }

    func startWatchingDevices() {
        devicesWatchSlot.replace(under: accountScope, name: "devices-watch") { @MainActor [weak self] watchScope in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled && !watchScope.isDisposed {
                guard let self, self.isSignedIn, !watchScope.isDisposed else { return }
                do {
                    let stream = try await self.control.watchDevices()
                    for try await event in stream {
                        guard !Task.isCancelled, !watchScope.isDisposed else { return }
                        backoffSeconds = 1.0
                        await self.applyDeviceWatchEvent(event, boundScope: watchScope)
                    }
                    // Stream ended cleanly (e.g. server restart / proxy idle close): reconnect with backoff.
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    await self.control.close()
                } catch {
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    if !self.devicesLoaded {
                        self.devicesError = error.localizedDescription
                    }
                    await self.control.close()
                }
                let jitter = Double.random(in: 0...0.35)
                try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
                backoffSeconds = min(15.0, backoffSeconds * 2.0)
            }
        }
    }

    private func applyDeviceWatchEvent(_ event: WatchDevicesEvent, boundScope: Scope) async {
        guard !boundScope.isDisposed else { return }
        if devicesError != nil { devicesError = nil }
        let boundAccount = accountScope
        switch event.type {
        case "snapshot":
            if let rawList = event.devices {
                let list = rawList.map { applyingLocalSharedColor($0) }
                let prevMap = Dictionary(uniqueKeysWithValues: cloudDevices.map { ($0.id, $0) })
                let validCloudIDs = Set(list.map(\.id))

                for (oldID, oldDev) in prevMap where !validCloudIDs.contains(oldID) {
                    stopDeviceSessionWatcher(deviceID: oldID)
                    clearCachedDeviceState(deviceID: oldID)
                    cloudRelayedPeersByHost.removeValue(forKey: oldID)
                    await tunnels.invalidate(deviceID: oldID)
                    await cache?.deleteSessionSlice(deviceID: oldID)
                    guard !boundScope.isDisposed else { return }
                    if oldDev.isShared {
                        try? trust.remove(deviceID: oldID)
                        localSharedDeviceColors.removeValue(forKey: oldID)
                        remoteSharedDeviceColors.removeValue(forKey: oldID)
                        UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
                        notifyTrustStateChanged()
                    }
                    if case .device(let activeID) = destination, activeID == oldID {
                        destination = .newSession()
                    } else if case .conversation(let activeID, _) = destination, activeID == oldID {
                        destination = .newSession()
                    }
                }

                if cloudDevices != list { cloudDevices = list }
                await reconcileRelayedPeersAndSyncTunnels()
                guard !boundScope.isDisposed else { return }
                rebuildUnifiedDevicesList()
                let allValidIDs = Set(devices.map(\.id))
                if !devicesLoaded { devicesLoaded = true }
                merger.retainDevices(allValidIDs)
                trust.syncDeviceNameHints(from: list)
                await tunnels.updateModeHints(list)
                await cache?.saveDevices(cloudDevices)
                await cache?.pruneSessionSlices(keeping: allValidIDs)
                guard !boundScope.isDisposed else { return }

                if !prevMap.isEmpty {
                    for dev in list {
                        await applyDeviceTransitionEffects(
                            previous: prevMap[dev.id],
                            next: dev,
                            skipNormalRefresh: true
                        )
                        guard !boundScope.isDisposed else { return }
                    }
                }

                refreshSessionLists()
                syncDeviceSessionWatchers()
                for device in list where isDeviceAccessible(device) {
                    _ = try? boundAccount.launch { @MainActor [weak self] in
                        guard let self, !boundAccount.isDisposed else { return }
                        await self.refreshDeviceMetadata(deviceID: device.id)
                    }
                }
                _ = try? boundAccount.launch { @MainActor [weak self] in
                    guard let self, !boundAccount.isDisposed else { return }
                    await self.refreshCloudRelayedPeers()
                }
                syncLiveActivity()
                connectivityEpoch &+= 1
            }
        case "upsert":
            if let rawUpdated = event.device {
                let updated = applyingLocalSharedColor(rawUpdated)
                let previous = cloudDevices.first(where: { $0.id == updated.id })
                let deviceRecordChanged: Bool
                if let idx = cloudDevices.firstIndex(where: { $0.id == updated.id }) {
                    deviceRecordChanged = (cloudDevices[idx] != updated)
                    if deviceRecordChanged { cloudDevices[idx] = updated }
                } else {
                    deviceRecordChanged = true
                    cloudDevices.append(updated)
                }
                await reconcileRelayedPeersAndSyncTunnels()
                guard !boundScope.isDisposed else { return }
                rebuildUnifiedDevicesList()
                trust.updateDeviceNameHint(deviceID: updated.id, name: updated.name)
                let modeChanged = previous?.modeHint != updated.modeHint
                let pubHintChanged = previous?.e2ePublicKeyHint != updated.e2ePublicKeyHint
                if modeChanged || pubHintChanged {
                    await tunnels.updateModeHint(
                        deviceID: updated.id,
                        modeHint: updated.modeHint,
                        e2ePublicKeyHint: updated.e2ePublicKeyHint
                    )
                    guard !boundScope.isDisposed else { return }
                }
                if updated.modeHint == "encrypted" {
                    dismissedNormalFallbackDeviceIDs.remove(updated.id)
                    if normalModeFallbackPromptDeviceID == updated.id {
                        normalModeFallbackPromptDeviceID = nil
                    }
                }
                if deviceRecordChanged {
                    await cache?.saveDevices(cloudDevices)
                    guard !boundScope.isDisposed else { return }
                }

                await applyDeviceTransitionEffects(
                    previous: previous,
                    next: updated,
                    skipNormalRefresh: false
                )
                guard !boundScope.isDisposed else { return }

                let becameOnline = (previous?.presence != "online" && updated.presence == "online")
                let needsMetadataRefresh = (previous == nil || becameOnline || modeChanged || deviceProjects[updated.id] == nil)
                if needsMetadataRefresh && isDeviceAccessible(updated) {
                    _ = try? boundAccount.launch { @MainActor [weak self] in
                        guard let self, !boundAccount.isDisposed else { return }
                        await self.refreshDeviceMetadata(deviceID: updated.id)
                    }
                    if !updated.isShared {
                        _ = try? boundAccount.launch { @MainActor [weak self] in
                            guard let self, !boundAccount.isDisposed else { return }
                            await self.refreshCloudRelayedPeers(hostDeviceID: updated.id)
                        }
                    }
                }
                syncDeviceSessionWatchers()
                if becameOnline {
                    connectivityEpoch &+= 1
                }
            }
        case "remove":
            if let removedID = event.deviceID {
                let removedWasShared = cloudDevices.first(where: { $0.id == removedID })?.isShared == true
                stopDeviceSessionWatcher(deviceID: removedID)
                cloudDevices.removeAll { $0.id == removedID }
                cloudRelayedPeersByHost.removeValue(forKey: removedID)
                await reconcileRelayedPeersAndSyncTunnels()
                guard !boundScope.isDisposed else { return }
                rebuildUnifiedDevicesList()
                clearCachedDeviceState(deviceID: removedID)
                await tunnels.invalidate(deviceID: removedID)
                await cache?.deleteSessionSlice(deviceID: removedID)
                guard !boundScope.isDisposed else { return }
                if removedWasShared {
                    try? trust.remove(deviceID: removedID)
                    localSharedDeviceColors.removeValue(forKey: removedID)
                    remoteSharedDeviceColors.removeValue(forKey: removedID)
                    UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
                    notifyTrustStateChanged()
                }
                if case .device(let activeID) = destination, activeID == removedID {
                    destination = .newSession()
                } else if case .conversation(let activeID, _) = destination, activeID == removedID {
                    destination = .newSession()
                }
                await cache?.saveDevices(cloudDevices)
                syncLiveActivity()
            }
        default:
            break
        }
    }

    /// Mirrors `applyDeviceTransitionEffects` in `web-v3/lib/state/workbench-provider.tsx`.
    func applyDeviceTransitionEffects(
        previous: ListDevicesResponseDeviceRecord?,
        next: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Bool
    ) async {
        let boundAccount = accountScope
        let hasTrust = isDevicePaired(next.id)
        let transition = DeviceSync.classifyDeviceUpsertTransition(
            previous: previous,
            next: next,
            hasTrust: hasTrust,
            // Paired encrypted devices on iOS stay auto-activated in foreground so reconnect is seamless.
            isActivatedEncrypted: hasTrust
        )

        if transition.wentOffline {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            if let hosted = cloudRelayedPeersByHost[next.id] {
                for peer in hosted {
                    stopDeviceSessionWatcher(deviceID: peer.peerDeviceID)
                    await tunnels.invalidate(deviceID: peer.peerDeviceID)
                }
            }
            guard !boundAccount.isDisposed else { return }
            merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: next.id, status: "offline"))
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
            }
            syncLiveActivity()
        }

        if transition.switchedToEncryptedUnpaired {
            // Strict E2EE zero-plaintext-residual invariant: drop all plaintext sessions, projects & offline cache.
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            guard !boundAccount.isDisposed else { return }
            clearCachedDeviceState(deviceID: next.id)
            await cache?.deleteSessionSlice(deviceID: next.id)
            guard !boundAccount.isDisposed else { return }
            if cloudRelayedPeersByHost.removeValue(forKey: next.id) != nil {
                await reconcileRelayedPeersAndSyncTunnels()
                guard !boundAccount.isDisposed else { return }
                rebuildUnifiedDevicesList()
            }
            syncLiveActivity()
        }

        if transition.switchedToNormal {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            guard !boundAccount.isDisposed else { return }
            if hasTrust {
                // Keep `trust` record intact so anti-downgrade protection & user confirmation modal trigger immediately,
                // while clearing any stale encrypted sessions/projects from memory and disk.
                clearCachedDeviceState(deviceID: next.id)
                await cache?.deleteSessionSlice(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                if cloudRelayedPeersByHost.removeValue(forKey: next.id) != nil {
                    await reconcileRelayedPeersAndSyncTunnels()
                    guard !boundAccount.isDisposed else { return }
                    rebuildUnifiedDevicesList()
                }
                syncLiveActivity()
            }
        }

        if transition.shouldAutoReconnectEncrypted {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            guard !boundAccount.isDisposed else { return }
            _ = try? boundAccount.launch { @MainActor [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                if !next.isShared {
                    await self.refreshCloudRelayedPeers(hostDeviceID: next.id)
                }
            }
        }

        if transition.shouldRefreshNormalOnline && !skipNormalRefresh {
            _ = try? boundAccount.launch { @MainActor [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceSessionsDirect(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                if !next.isShared {
                    await self.refreshCloudRelayedPeers(hostDeviceID: next.id)
                }
            }
        }

        if transition.appearanceChanged {
            if var info = deviceInfos[next.id] {
                info.deviceName = next.name
                info.deviceColor = next.color
                info.settings.deviceName = next.name
                info.settings.deviceColor = next.color
                deviceInfos[next.id] = info
            }
            syncLiveActivity()
        }
    }

    func refreshSessionLists() {
        sessionsSlot.replace(under: accountScope, name: "sessions-list") { @MainActor [weak self] listScope in
            guard let self, !listScope.isDisposed else { return }
            merger.localE2EEDevices = trust.pinnedDeviceIDs()
            if isSignedIn {
                do {
                    let stream = try await control.listSessions()
                    for try await result in stream {
                        guard !Task.isCancelled, !listScope.isDisposed else { return }
                        // Preserve richer live `watch_sessions` slices (with `sort_key` and real-time status)
                        // once a device's direct session stream is already active.
                        let hasActiveSessionWatch = deviceTopologyService.deviceScope(for: result.deviceID)?
                            .get(deviceScopeSlotsKey)?.sessionWatch.isActive == true
                        if result.status == "ok",
                           hasActiveSessionWatch,
                           merger.hasLiveTunnelSlice(for: result.deviceID)
                        {
                            continue
                        }
                        let slice = result.value.map { payload in
                            DeviceSessionSlice(
                                projects: payload.projects ?? [],
                                sessions: (payload.sessions ?? []).map { MergedSessionItem(summary: $0) }
                            )
                        }
                        merger.apply(
                            SessionMergeEvent(
                                source: .controlPlane,
                                deviceID: result.deviceID,
                                status: result.status,
                                value: slice,
                                errorCode: result.error?.code,
                                errorMessage: result.error?.message
                            )
                        )
                        if result.status == "ok", let slice {
                            seedObservedSessionStates(slice.sessions)
                            await cache?.saveSessionSlice(slice, deviceID: result.deviceID)
                            guard !Task.isCancelled, !listScope.isDisposed else { return }
                        }
                        let nextMerged = merger.mergedSessions(sortMode: sortMode)
                        if mergedSessions != nextMerged {
                            mergedSessions = nextMerged
                            syncLiveActivity()
                        }
                    }
                } catch {
                    // Keep cached slices intact on transient control-plane failures.
                }
            }

            guard !Task.isCancelled, !listScope.isDisposed else { return }
            for device in devices where isDeviceAccessible(device) && (device.modeHint == "encrypted" || isLanDevice(device.id)) {
                guard !Task.isCancelled, !listScope.isDisposed else { return }
                await refreshEncryptedDeviceSessions(deviceID: device.id)
            }
        }
    }

    // MARK: - Live Per-Device `watch_sessions` Subscriptions (1:1 with Web / Desktop v3)

    /// Reconciles live per-device `aap.v1.Sessions/watch_sessions` and `aa.v3.Device/watch` streams
    /// against the current set of online accessible devices. Streams stay active while the workspace
    /// is active (signed-in cloud or LAN-only mode) and in the foreground.
    func syncDeviceSessionWatchers(forceRestart: Bool = false) {
        guard hasActiveWorkspace, isAppInForeground else {
            stopAllDeviceSessionWatchers()
            return
        }
        syncDeviceTopologyDomain()
        let targetIDs = Set(devices.filter { isDeviceAccessible($0) }.map(\.id))

        if forceRestart {
            stopAllDeviceSessionWatchers()
        }

        let boundAccount = accountScope
        for deviceID in targetIDs {
            guard let (deviceScope, slots) = ensureDeviceScope(deviceID, under: boundAccount) else { continue }
            if !slots.sessionWatch.isActive {
                startDeviceSessionWatcher(deviceID: deviceID, deviceScope: deviceScope, slot: slots.sessionWatch)
            }
            if !slots.deviceWatch.isActive {
                startDeviceWatcher(deviceID: deviceID, deviceScope: deviceScope, slot: slots.deviceWatch)
            }
        }
    }

    func stopDeviceSessionWatcher(deviceID: String) {
        deviceTopologyService.disposeDeviceScope(for: deviceID)
    }

    func stopAllDeviceSessionWatchers() {
        deviceTopologyService.disposeAllDeviceScopes()
    }

    private func startDeviceWatcher(deviceID: String, deviceScope: Scope, slot: ScopedTaskSlot) {
        slot.replace(under: deviceScope, name: "device-watch:\(deviceID)") { @MainActor [weak self] watchScope in
            var backoffSeconds: Double = 1.0
            let scopedClient = (try? scopeDeviceRpcPlugins(watchScope, deviceID: deviceID).device)
                ?? deviceScope.get(RpcKeys.device)
            while !Task.isCancelled && !watchScope.isDisposed {
                guard let self, self.hasActiveWorkspace, self.isAppInForeground, !watchScope.isDisposed else { return }
                guard let dev = self.devices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else {
                    return
                }

                let streamStartedAt = Date()
                let watchToken = self.projectsStore.beginWatchStream(deviceID: deviceID)
                do {
                    let deviceClient = scopedClient ?? self.scopedDeviceClient(for: deviceID)
                    let stream = try await deviceClient.watch()
                    for try await event in stream {
                        guard !Task.isCancelled, !watchScope.isDisposed else { return }
                        if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                            backoffSeconds = 1.0
                        }
                        self.applyDeviceStreamEvent(deviceID: deviceID, event: event, watchToken: watchToken)
                    }
                } catch {
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    let classified = await self.tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error
                    )
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    if Self.isTerminalSessionWatchError(classified) {
                        // Older Connector without `aa.v3.Device/watch` (`method_not_found`) or revoked/unpaired/downgraded E2EE:
                        // stop cleanly without retry storms.
                        return
                    }
                    if let mc = classified as? MeshCallError,
                       mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                    {
                        await self.tunnels.invalidate(deviceID: deviceID)
                    }
                }

                guard !Task.isCancelled, !watchScope.isDisposed else { return }
                if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                    backoffSeconds = 1.0
                }
                let jitter = Double.random(in: 0...0.35)
                try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
                backoffSeconds = min(30.0, backoffSeconds * 2.0)
            }
        }
    }

    private func applyDeviceStreamEvent(
        deviceID: String,
        event: DeviceWatchEvent,
        watchToken: ProjectWatchStreamToken
    ) {
        guard projectsStore.isCurrentDeviceLifecycle(watchToken) else { return }
        let boundAccount = accountScope
        switch event.type {
        case "snapshot":
            if let projects = event.projects,
               projectsStore.applyWatchSnapshot(watchToken, projects: projects) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
            if let info = event.info {
                applyDeviceInfoUpdate(deviceID: deviceID, info: info, propagateAppearanceToDeviceList: true)
            }
        case "projects_updated":
            if let projects = event.projects,
               projectsStore.applyWatchProjectsUpdated(watchToken, projects: projects) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
        case "settings_updated":
            if let info = event.info {
                let prevSortMode = deviceSortModes[deviceID]
                let prevMode = devices.first(where: { $0.id == deviceID })?.modeHint
                applyDeviceInfoUpdate(
                    deviceID: deviceID,
                    info: info,
                    propagateAppearanceToDeviceList: true,
                    fromSettingsUpdated: true
                )
                if let reportedMode = info.mode,
                   (reportedMode == "normal" || reportedMode == "encrypted"),
                   let idx = devices.firstIndex(where: { $0.id == deviceID }),
                   prevMode != reportedMode {
                    let previous = devices[idx]
                    var updated = previous
                    updated.modeHint = reportedMode
                    devices[idx] = updated
                    _ = try? boundAccount.launch { @MainActor [weak self] in
                        guard let self, !boundAccount.isDisposed else { return }
                        await self.tunnels.updateModeHint(
                            deviceID: deviceID,
                            modeHint: reportedMode,
                            e2ePublicKeyHint: updated.e2ePublicKeyHint
                        )
                        guard !boundAccount.isDisposed else { return }
                        await self.applyDeviceTransitionEffects(
                            previous: previous,
                            next: updated,
                            skipNormalRefresh: false
                        )
                        guard !boundAccount.isDisposed else { return }
                        self.syncDeviceSessionWatchers()
                    }
                }
                if prevSortMode != .manual && deviceSortModes[deviceID] == .manual {
                    _ = try? boundAccount.launch { @MainActor [weak self] in
                        guard let self, !boundAccount.isDisposed else { return }
                        await self.refreshDeviceSessionsDirect(deviceID: deviceID)
                    }
                }
            }
        case "paired_clients_updated":
            devicePairedClientsRevision[deviceID, default: 0] &+= 1
        default:
            break
        }
    }

    private func startDeviceSessionWatcher(deviceID: String, deviceScope: Scope, slot: ScopedTaskSlot) {
        slot.replace(under: deviceScope, name: "sessions-watch:\(deviceID)") { @MainActor [weak self] watchScope in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled && !watchScope.isDisposed {
                guard let self, self.hasActiveWorkspace, self.isAppInForeground, !watchScope.isDisposed else { return }
                guard let dev = self.devices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else {
                    return
                }

                let streamStartedAt = Date()
                var activeTunnel: DeviceTunnelPool.PooledTunnel?
                do {
                    let (pooled, stream) = try await self.tunnels.openSessionsWatchStream(
                        for: deviceID,
                        summaryOnly: true
                    )
                    activeTunnel = pooled
                    for try await event in stream {
                        guard !Task.isCancelled, !watchScope.isDisposed else { return }
                        if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                            backoffSeconds = 1.0
                        }
                        self.applySessionWatchEvent(deviceID: deviceID, event: event)
                    }
                } catch {
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    let classified = await self.tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        tunnelID: activeTunnel?.id,
                        wasEncrypted: activeTunnel?.info.encrypted,
                        pinnedPub: activeTunnel?.pinnedPub
                    )
                    guard !Task.isCancelled, !watchScope.isDisposed else { return }
                    if Self.isTerminalSessionWatchError(classified) {
                        return
                    }
                    if let failedTunnelID = activeTunnel?.id,
                       let mc = classified as? MeshCallError,
                       mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                    {
                        await self.tunnels.invalidate(deviceID: deviceID, ifMatching: failedTunnelID)
                    }
                }

                guard !Task.isCancelled, !watchScope.isDisposed else { return }
                if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                    backoffSeconds = 1.0
                }
                let jitter = Double.random(in: 0...0.35)
                try? await Task.sleep(nanoseconds: UInt64((backoffSeconds + jitter) * 1_000_000_000))
                backoffSeconds = min(30.0, backoffSeconds * 2.0)
            }
        }
    }

    private static func isTerminalSessionWatchError(_ error: Error) -> Bool {
        if let mc = error as? MeshCallError, mc.code == .methodNotFound {
            return true
        }
        if let pairing = error as? PairingError {
            return pairing.code.isTerminalWatchError
        }
        return false
    }

    private func applySessionWatchEvent(deviceID: String, event: AAPSessionsWatchEvent) {
        let changed = merger.applyWatchEvent(deviceID: deviceID, event: event)
        var didSyncLiveActivity = false
        if changed {
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
            }
            scheduleSessionSliceCacheSave(deviceID: deviceID)
        }
        switch event.type {
        case "sessions_snapshot", "snapshot":
            if let slice = merger.slices[deviceID] {
                seedObservedSessionStates(slice.sessions, deviceID: deviceID)
            }
        case "session_upsert":
            if let session = event.session {
                let mergedItem = MergedSessionItem(aapSession: session, deviceID: deviceID)
                didSyncLiveActivity = evaluateLiveSessionUpsert(deviceID: deviceID, session: mergedItem)
                refreshDeviceProjectsIfUnknownCwd(
                    deviceID: deviceID,
                    cwd: session.cwd ?? "",
                    agent: session.agent.id
                )
            }
        case "session_deleted", "session_delete":
            if let sessionID = event.sessionID {
                removeObservedSessionState(deviceID: deviceID, sessionID: sessionID)
            }
        default:
            break
        }
        if changed && !didSyncLiveActivity {
            syncLiveActivity()
        }
    }

    func scheduleSessionSliceCacheSave(deviceID: String) {
        let boundAccount = accountScope
        if let (deviceScope, slots) = ensureDeviceScope(deviceID, under: boundAccount) {
            slots.cacheSave.replace(under: deviceScope, name: "cache-save:\(deviceID)") { @MainActor [weak self] saveScope in
                try? await Task.sleep(for: .milliseconds(600))
                guard !Task.isCancelled, !saveScope.isDisposed, let self, let slice = self.merger.slices[deviceID] else { return }
                await self.cache?.saveSessionSlice(slice, deviceID: deviceID)
            }
            return
        }
        guard !boundAccount.isDisposed else { return }
        _ = try? boundAccount.launch { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled, !boundAccount.isDisposed, let self, let slice = self.merger.slices[deviceID] else { return }
            await self.cache?.saveSessionSlice(slice, deviceID: deviceID)
        }
    }

    func refreshDeviceProjectsIfUnknownCwd(deviceID: String, cwd: String, agent: String) {
        guard !cwd.isEmpty else { return }
        let knownProjects = deviceProjects[deviceID] ?? []
        let inputs = knownProjects.map(SidebarProjectInput.init(record:))
        guard let resolvedCwd = SidebarTree.resolveProjectCwd(
            cwd,
            agent: agent,
            deviceScratchRoot: deviceScratchRoots[deviceID],
            explicitManualCwds: SidebarTree.explicitProjectCwdSet(inputs)
        ) else { return }
        let alreadyKnown = knownProjects.contains {
            SidebarTree.projectCwdOf($0.cwd) == resolvedCwd
        }
        if !alreadyKnown {
            let boundAccount = accountScope
            _ = try? boundAccount.launch { @MainActor [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceProjects(deviceID: deviceID)
            }
        }
    }

    func refreshEncryptedDeviceSessions(deviceID: String) async {
        let boundAccount = accountScope
        do {
            let (sessions, _) = try await tunnels.withAAPSessions(for: deviceID) { sessionsClient in
                try await sessionsClient.getSessions(summaryOnly: true)
            }
            guard !boundAccount.isDisposed else { return }
            let items = sessions.map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            let projects = Array(Set(items.map(\.cwd).filter { !$0.isEmpty })).sorted()
            let slice = DeviceSessionSlice(projects: projects, sessions: items)
            merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: deviceID, status: "ok", value: slice))
            seedObservedSessionStates(items)
            await cache?.saveSessionSlice(slice, deviceID: deviceID)
            guard !boundAccount.isDisposed else { return }
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
                syncLiveActivity()
            }
        } catch {
            // Preserve offline cached slice if handshake/network fails.
        }
    }
}
