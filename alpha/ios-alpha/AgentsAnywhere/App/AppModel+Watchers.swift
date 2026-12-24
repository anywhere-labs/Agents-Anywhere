// Real-time control-plane device watch, session-list fan-out, and per-device live tunnel streams.

import AAClientCore
import Foundation
import MeshCall

@MainActor
extension AppModel {
    // MARK: - Live Streams & Offline Hydration

    func startConnectedSession() async {
        self.projectsStore.resetAll()
        self.deviceProjects = [:]
        await tunnels.setClientUserName(currentUser?.displayName)
        Task { [weak self] in
            guard let self else { return }
            if let fresh = try? await self.auth.refreshCurrentUser(force: false) {
                self.currentUser = fresh
                await self.tunnels.setClientUserName(fresh.displayName)
            }
        }
        if let uid = currentUser?.id {
            let localCache = LocalCache.forAccount(uid)
            self.cache = localCache
            let cacheDirectory = await localCache.directory
            self.subscriptionUsageStore.attachPersistence(
                FileSubscriptionUsagePersistence(directory: cacheDirectory)
            )
            Task(priority: .utility) {
                await localCache.clearConversationSnapshots()
            }
            let cachedDevices = await localCache.devices().map { applyingLocalSharedColor($0) }
            if !cachedDevices.isEmpty {
                self.cloudDevices = cachedDevices.filter { !isLanDevice($0.id) }
                self.rebuildUnifiedDevicesList()
                let slices = await localCache.allSessionSlices(deviceIDs: self.devices.map(\.id))
                self.merger = SessionMerger(initialCache: slices, localE2EEDevices: trust.pinnedDeviceIDs())
                let hydrated = merger.mergedSessions(sortMode: sortMode)
                self.seedObservedSessionStates(hydrated)
                self.mergedSessions = hydrated
            }
        }

        await syncPushRegistration(ensureSystemPermission: true)
        Task { [weak self] in
            await self?.hydratePushPreferences()
        }
        startWatchingDevices()
    }

    func startWatchingDevices() {
        devicesWatchTask?.cancel()
        devicesWatchTask = Task { [weak self] in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled {
                guard let self, self.isSignedIn else { return }
                do {
                    let stream = try await self.control.watchDevices()
                    for try await event in stream {
                        if Task.isCancelled { return }
                        backoffSeconds = 1.0
                        await self.applyDeviceWatchEvent(event)
                    }
                    // Stream ended cleanly (e.g. server restart / proxy idle close): reconnect with backoff.
                    if Task.isCancelled { return }
                    await self.control.close()
                } catch {
                    if Task.isCancelled { return }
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

    private func applyDeviceWatchEvent(_ event: WatchDevicesEvent) async {
        if devicesError != nil { devicesError = nil }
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
                rebuildUnifiedDevicesList()
                let allValidIDs = Set(devices.map(\.id))
                if !devicesLoaded { devicesLoaded = true }
                merger.retainDevices(allValidIDs)
                trust.syncDeviceNameHints(from: list)
                await tunnels.updateModeHints(list)
                await cache?.saveDevices(cloudDevices)
                await cache?.pruneSessionSlices(keeping: allValidIDs)

                if !prevMap.isEmpty {
                    for dev in list {
                        await applyDeviceTransitionEffects(
                            previous: prevMap[dev.id],
                            next: dev,
                            skipNormalRefresh: true
                        )
                    }
                }

                refreshSessionLists()
                syncDeviceSessionWatchers()
                for device in list where isDeviceAccessible(device) {
                    Task { await self.refreshDeviceMetadata(deviceID: device.id) }
                }
                Task { await self.refreshCloudRelayedPeers() }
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
                }
                if updated.modeHint == "encrypted" {
                    dismissedNormalFallbackDeviceIDs.remove(updated.id)
                    if normalModeFallbackPromptDeviceID == updated.id {
                        normalModeFallbackPromptDeviceID = nil
                    }
                }
                if deviceRecordChanged {
                    await cache?.saveDevices(cloudDevices)
                }

                await applyDeviceTransitionEffects(
                    previous: previous,
                    next: updated,
                    skipNormalRefresh: false
                )

                let becameOnline = (previous?.presence != "online" && updated.presence == "online")
                let needsMetadataRefresh = (previous == nil || becameOnline || modeChanged || deviceProjects[updated.id] == nil)
                if needsMetadataRefresh && isDeviceAccessible(updated) {
                    Task { await self.refreshDeviceMetadata(deviceID: updated.id) }
                    if !updated.isShared {
                        Task { await self.refreshCloudRelayedPeers(hostDeviceID: updated.id) }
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
                rebuildUnifiedDevicesList()
                clearCachedDeviceState(deviceID: removedID)
                await tunnels.invalidate(deviceID: removedID)
                await cache?.deleteSessionSlice(deviceID: removedID)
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
    private func applyDeviceTransitionEffects(
        previous: ListDevicesResponseDeviceRecord?,
        next: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Bool
    ) async {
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
            clearCachedDeviceState(deviceID: next.id)
            await cache?.deleteSessionSlice(deviceID: next.id)
            if cloudRelayedPeersByHost.removeValue(forKey: next.id) != nil {
                await reconcileRelayedPeersAndSyncTunnels()
                rebuildUnifiedDevicesList()
            }
            syncLiveActivity()
        }

        if transition.switchedToNormal {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            if hasTrust {
                // Keep `trust` record intact so anti-downgrade protection & user confirmation modal trigger immediately,
                // while clearing any stale encrypted sessions/projects from memory and disk.
                clearCachedDeviceState(deviceID: next.id)
                await cache?.deleteSessionSlice(deviceID: next.id)
                if cloudRelayedPeersByHost.removeValue(forKey: next.id) != nil {
                    await reconcileRelayedPeersAndSyncTunnels()
                    rebuildUnifiedDevicesList()
                }
                syncLiveActivity()
            }
        }

        if transition.shouldAutoReconnectEncrypted {
            stopDeviceSessionWatcher(deviceID: next.id)
            await tunnels.invalidate(deviceID: next.id)
            Task {
                await self.refreshEncryptedDeviceSessions(deviceID: next.id)
                await self.refreshDeviceMetadata(deviceID: next.id)
                if !next.isShared {
                    await self.refreshCloudRelayedPeers(hostDeviceID: next.id)
                }
            }
        }

        if transition.shouldRefreshNormalOnline && !skipNormalRefresh {
            Task {
                await self.refreshDeviceSessionsDirect(deviceID: next.id)
                await self.refreshDeviceMetadata(deviceID: next.id)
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
        sessionsTask?.cancel()
        sessionsTask = Task { [weak self] in
            guard let self else { return }
            merger.localE2EEDevices = trust.pinnedDeviceIDs()
            if isSignedIn {
                do {
                    let stream = try await control.listSessions()
                    for try await result in stream {
                        // Preserve richer live `watch_sessions` slices (with `sort_key` and real-time status)
                        // once a device's direct session stream is already active.
                        if result.status == "ok",
                           deviceSessionWatchTasks[result.deviceID] != nil,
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

            for device in devices where isDeviceAccessible(device) && (device.modeHint == "encrypted" || isLanDevice(device.id)) {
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
        let targetIDs = Set(devices.filter { isDeviceAccessible($0) }.map(\.id))

        if forceRestart {
            stopAllDeviceSessionWatchers()
        } else {
            let activeIDs = Set(deviceSessionWatchTasks.keys).union(deviceWatchTasks.keys)
            for existingID in activeIDs where !targetIDs.contains(existingID) {
                stopDeviceSessionWatcher(deviceID: existingID)
            }
        }

        for deviceID in targetIDs {
            if deviceSessionWatchTasks[deviceID] == nil {
                startDeviceSessionWatcher(deviceID: deviceID)
            }
            if deviceWatchTasks[deviceID] == nil {
                startDeviceWatcher(deviceID: deviceID)
            }
        }
    }

    func stopDeviceSessionWatcher(deviceID: String) {
        deviceSessionWatchTasks.removeValue(forKey: deviceID)?.cancel()
        deviceWatchTasks.removeValue(forKey: deviceID)?.cancel()
    }

    func stopAllDeviceSessionWatchers() {
        for task in deviceSessionWatchTasks.values {
            task.cancel()
        }
        deviceSessionWatchTasks.removeAll()
        for task in deviceWatchTasks.values {
            task.cancel()
        }
        deviceWatchTasks.removeAll()
    }

    private func startDeviceWatcher(deviceID: String) {
        deviceWatchTasks[deviceID]?.cancel()
        deviceWatchTasks[deviceID] = Task { [weak self] in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled {
                guard let self, self.hasActiveWorkspace, self.isAppInForeground else { return }
                guard let dev = self.devices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else {
                    self.deviceWatchTasks.removeValue(forKey: deviceID)
                    return
                }

                let streamStartedAt = Date()
                let watchToken = self.projectsStore.beginWatchStream(deviceID: deviceID)
                var activeTunnel: DeviceTunnelPool.PooledTunnel?
                do {
                    let (pooled, stream) = try await self.tunnels.openDeviceWatchStream(for: deviceID)
                    activeTunnel = pooled
                    for try await event in stream {
                        if Task.isCancelled { return }
                        if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                            backoffSeconds = 1.0
                        }
                        self.applyDeviceStreamEvent(deviceID: deviceID, event: event, watchToken: watchToken)
                    }
                } catch {
                    if Task.isCancelled { return }
                    let classified = await self.tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        tunnelID: activeTunnel?.id,
                        wasEncrypted: activeTunnel?.info.encrypted,
                        pinnedPub: activeTunnel?.pinnedPub
                    )
                    if Self.isTerminalSessionWatchError(classified) {
                        // Older Connector without `aa.v3.Device/watch` (`method_not_found`) or revoked/unpaired/downgraded E2EE:
                        // stop cleanly without retry storms.
                        self.deviceWatchTasks.removeValue(forKey: deviceID)
                        return
                    }
                    if let failedTunnelID = activeTunnel?.id,
                       let mc = classified as? MeshCallError,
                       mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                    {
                        await self.tunnels.invalidate(deviceID: deviceID, ifMatching: failedTunnelID)
                    }
                }

                if Task.isCancelled { return }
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
                    Task {
                        await self.tunnels.updateModeHint(
                            deviceID: deviceID,
                            modeHint: reportedMode,
                            e2ePublicKeyHint: updated.e2ePublicKeyHint
                        )
                        await self.applyDeviceTransitionEffects(
                            previous: previous,
                            next: updated,
                            skipNormalRefresh: false
                        )
                        self.syncDeviceSessionWatchers()
                    }
                }
                if prevSortMode != .manual && deviceSortModes[deviceID] == .manual {
                    Task { await self.refreshDeviceSessionsDirect(deviceID: deviceID) }
                }
            }
        case "paired_clients_updated":
            devicePairedClientsRevision[deviceID, default: 0] &+= 1
        default:
            break
        }
    }

    private func startDeviceSessionWatcher(deviceID: String) {
        deviceSessionWatchTasks[deviceID]?.cancel()
        deviceSessionWatchTasks[deviceID] = Task { [weak self] in
            var backoffSeconds: Double = 1.0
            while !Task.isCancelled {
                guard let self, self.hasActiveWorkspace, self.isAppInForeground else { return }
                guard let dev = self.devices.first(where: { $0.id == deviceID }),
                      self.isDeviceAccessible(dev)
                else {
                    self.deviceSessionWatchTasks.removeValue(forKey: deviceID)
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
                        if Task.isCancelled { return }
                        if Date().timeIntervalSince(streamStartedAt) >= 10.0 {
                            backoffSeconds = 1.0
                        }
                        self.applySessionWatchEvent(deviceID: deviceID, event: event)
                    }
                } catch {
                    if Task.isCancelled { return }
                    let classified = await self.tunnels.classifyStreamError(
                        deviceID: deviceID,
                        error: error,
                        tunnelID: activeTunnel?.id,
                        wasEncrypted: activeTunnel?.info.encrypted,
                        pinnedPub: activeTunnel?.pinnedPub
                    )
                    if Self.isTerminalSessionWatchError(classified) {
                        self.deviceSessionWatchTasks.removeValue(forKey: deviceID)
                        return
                    }
                    if let failedTunnelID = activeTunnel?.id,
                       let mc = classified as? MeshCallError,
                       mc.code == .unavailable || mc.code == .unauthenticated || mc.code == .deadlineExceeded
                    {
                        await self.tunnels.invalidate(deviceID: deviceID, ifMatching: failedTunnelID)
                    }
                }

                if Task.isCancelled { return }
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
        sessionCacheSaveTasks[deviceID]?.cancel()
        sessionCacheSaveTasks[deviceID] = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled, let self, let slice = self.merger.slices[deviceID] else { return }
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
            Task { await self.refreshDeviceProjects(deviceID: deviceID) }
        }
    }
}
