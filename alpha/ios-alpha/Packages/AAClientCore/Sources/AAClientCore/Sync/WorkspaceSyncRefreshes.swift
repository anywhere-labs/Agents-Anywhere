// Control-plane device event handling, device transitions, metadata/project/session refreshes,
// and device appearance/telemetry updates for `WorkspaceSyncEngine`
// (1:1 symmetric with Android `:core/sync/WorkspaceSyncRefreshes.kt`).

import Foundation

public extension WorkspaceSyncEngine {
    // MARK: - Control Plane Device Events & Transitions

    func applyControlDevicesEvent(_ event: WatchDevicesEvent, boundScope: Scope? = nil) async {
        let activeScope = boundScope ?? activeAccountScope()
        guard !activeScope.isDisposed else { return }
        if snapshot.devicesError != nil {
            setDevicesError(nil)
        }
        switch event.type {
        case "snapshot":
            guard let rawList = event.devices else { return }
            let list = rawList.map { transformCloudDevice($0) }
            let prevMap = Dictionary(uniqueKeysWithValues: lanTopology.snapshot.cloudDevices.map { ($0.id, $0) })
            let validCloudIDs = Set(list.map(\.id))

            for (oldID, oldDev) in prevMap where !validCloudIDs.contains(oldID) {
                stopDeviceWatchers(for: oldID)
                clearDeviceState(deviceID: oldID)
                await transport.invalidateTunnel(deviceID: oldID, ifMatching: nil)
                await transport.deleteCachedSessionSlice(deviceID: oldID)
                guard !activeScope.isDisposed else { return }
                if oldDev.isShared {
                    try? trustStore.remove(deviceID: oldID)
                    emitEvent(.trustStateChanged)
                }
                emitEvent(.deviceRemoved(deviceID: oldID, wasShared: oldDev.isShared))
            }

            let snapshotRes = await lanTopology.setCloudDevices(list)
            guard !activeScope.isDisposed else { return }
            handleRemovedLanDevices(snapshotRes.removedDeviceIDs)
            let allValidIDs = Set(snapshotRes.snapshot.unifiedDevices.map(\.id))
            mutateAndPublish {
                devicesLoadedState = true
                mergerState.retainDevices(allValidIDs)
            }
            trustStore.syncDeviceNameHints(from: list)
            await transport.updateTunnelModeHints(list)
            scheduleDevicesPersist(snapshotRes.snapshot.cloudDevices)
            await transport.pruneCachedSessionSlices(keeping: allValidIDs)
            guard !activeScope.isDisposed else { return }

            if !prevMap.isEmpty {
                for dev in list {
                    await applyDeviceTransitionEffects(previous: prevMap[dev.id], next: dev, skipNormalRefresh: true)
                    guard !activeScope.isDisposed else { return }
                }
            }

            refreshAllSessions()
            syncDeviceWatchers()
            let boundAccount = activeAccountScope()
            for device in list where isDeviceAccessible(device) {
                launchOn(boundAccount) { [weak self] in
                    await self?.refreshDeviceMetadata(deviceID: device.id)
                }
            }
            emitEvent(.relayedPeersRefreshRequested(hostDeviceID: nil, isLanDirect: false))
            emitEvent(.liveActivitySyncRequested)
            emitEvent(.connectivityEpochBumped)

        case "upsert":
            guard let rawUpdated = event.device else { return }
            let updated = transformCloudDevice(rawUpdated)
            let previous = lanTopology.snapshot.cloudDevices.first(where: { $0.id == updated.id })
            let deviceRecordChanged = (previous != updated)
            let upsertRes = await lanTopology.upsertCloudDevice(updated)
            guard !activeScope.isDisposed else { return }
            handleRemovedLanDevices(upsertRes.removedDeviceIDs)
            trustStore.updateDeviceNameHint(deviceID: updated.id, name: updated.name)
            let modeChanged = previous?.modeHint != updated.modeHint
            let pubHintChanged = previous?.e2ePublicKeyHint != updated.e2ePublicKeyHint
            if modeChanged || pubHintChanged {
                await transport.updateTunnelModeHint(
                    deviceID: updated.id,
                    modeHint: updated.modeHint,
                    e2ePublicKeyHint: updated.e2ePublicKeyHint
                )
                guard !activeScope.isDisposed else { return }
            }
            if updated.modeHint == "encrypted" {
                emitEvent(.deviceEncryptedModeConfirmed(deviceID: updated.id))
            }
            if deviceRecordChanged {
                scheduleDevicesPersist(upsertRes.snapshot.cloudDevices)
            }

            await applyDeviceTransitionEffects(previous: previous, next: updated, skipNormalRefresh: false)
            guard !activeScope.isDisposed else { return }

            let becameOnline = (previous?.presence != "online" && updated.presence == "online")
            let needsMetadata = (previous == nil || becameOnline || modeChanged || snapshot.projectsByDevice[updated.id] == nil)
            let boundAccount = activeAccountScope()
            if needsMetadata && isDeviceAccessible(updated) {
                launchOn(boundAccount) { [weak self] in
                    await self?.refreshDeviceMetadata(deviceID: updated.id)
                }
                if !updated.isShared {
                    emitEvent(.relayedPeersRefreshRequested(hostDeviceID: updated.id, isLanDirect: false))
                }
            }
            syncDeviceWatchers()
            if becameOnline {
                emitEvent(.connectivityEpochBumped)
            }

        case "remove":
            guard let removedID = event.deviceID else { return }
            let removedWasShared = lanTopology.snapshot.cloudDevices.first(where: { $0.id == removedID })?.isShared == true
            stopDeviceWatchers(for: removedID)
            let removeRes = await lanTopology.removeCloudDevice(removedID)
            guard !activeScope.isDisposed else { return }
            handleRemovedLanDevices(removeRes.removedDeviceIDs)
            clearDeviceState(deviceID: removedID)
            await transport.invalidateTunnel(deviceID: removedID, ifMatching: nil)
            await transport.deleteCachedSessionSlice(deviceID: removedID)
            guard !activeScope.isDisposed else { return }
            if removedWasShared {
                try? trustStore.remove(deviceID: removedID)
                emitEvent(.trustStateChanged)
            }
            emitEvent(.deviceRemoved(deviceID: removedID, wasShared: removedWasShared))
            scheduleDevicesPersist(removeRes.snapshot.cloudDevices)
            emitEvent(.liveActivitySyncRequested)

        default:
            break
        }
    }

    func applyDeviceTransitionEffects(
        previous: ListDevicesResponseDeviceRecord?,
        next: ListDevicesResponseDeviceRecord,
        skipNormalRefresh: Bool
    ) async {
        let boundAccount = activeAccountScope()
        let hasTrust = deviceTrust.isPaired(next.id, connectionKind: .cloud)
        let transition = DeviceSync.classifyDeviceUpsertTransition(
            previous: previous,
            next: next,
            hasTrust: hasTrust,
            isActivatedEncrypted: hasTrust
        )

        if transition.wentOffline {
            stopDeviceWatchers(for: next.id)
            await transport.invalidateTunnel(deviceID: next.id, ifMatching: nil)
            if let hosted = lanTopology.snapshot.cloudRelayedPeersByHost[next.id] {
                for peer in hosted {
                    stopDeviceWatchers(for: peer.peerDeviceID)
                    await transport.invalidateTunnel(deviceID: peer.peerDeviceID, ifMatching: nil)
                }
            }
            guard !boundAccount.isDisposed else { return }
            mutateAndPublish {
                mergerState.apply(SessionMergeEvent(source: .clientTunnel, deviceID: next.id, status: "offline"))
            }
            emitEvent(.liveActivitySyncRequested)
        }

        if transition.switchedToEncryptedUnpaired {
            stopDeviceWatchers(for: next.id)
            await transport.invalidateTunnel(deviceID: next.id, ifMatching: nil)
            guard !boundAccount.isDisposed else { return }
            clearDeviceState(deviceID: next.id)
            await transport.deleteCachedSessionSlice(deviceID: next.id)
            guard !boundAccount.isDisposed else { return }
            let unpairRes = await lanTopology.removeCloudRelayedPeers(forHost: next.id)
            guard !boundAccount.isDisposed else { return }
            handleRemovedLanDevices(unpairRes.removedDeviceIDs)
            emitEvent(.liveActivitySyncRequested)
        }

        if transition.switchedToNormal {
            stopDeviceWatchers(for: next.id)
            await transport.invalidateTunnel(deviceID: next.id, ifMatching: nil)
            guard !boundAccount.isDisposed else { return }
            if hasTrust {
                clearDeviceState(deviceID: next.id)
                await transport.deleteCachedSessionSlice(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                let fallbackRes = await lanTopology.removeCloudRelayedPeers(forHost: next.id)
                guard !boundAccount.isDisposed else { return }
                handleRemovedLanDevices(fallbackRes.removedDeviceIDs)
                emitEvent(.liveActivitySyncRequested)
            }
        }

        if transition.shouldAutoReconnectEncrypted {
            stopDeviceWatchers(for: next.id)
            await transport.invalidateTunnel(deviceID: next.id, ifMatching: nil)
            guard !boundAccount.isDisposed else { return }
            launchOn(boundAccount) { [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshEncryptedDeviceSessions(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                if !next.isShared {
                    self.emitEvent(.relayedPeersRefreshRequested(hostDeviceID: next.id, isLanDirect: false))
                }
            }
        }

        if transition.shouldRefreshNormalOnline && !skipNormalRefresh {
            launchOn(boundAccount) { [weak self] in
                guard let self, !boundAccount.isDisposed else { return }
                await self.refreshDeviceSessionsDirect(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                await self.refreshDeviceMetadata(deviceID: next.id)
                guard !boundAccount.isDisposed else { return }
                if !next.isShared {
                    self.emitEvent(.relayedPeersRefreshRequested(hostDeviceID: next.id, isLanDirect: false))
                }
            }
        }

        if transition.appearanceChanged {
            mutateAndPublish {
                if var info = deviceInfoByIDState[next.id] {
                    info.deviceName = next.name
                    info.deviceColor = next.color
                    info.settings.deviceName = next.name
                    info.settings.deviceColor = next.color
                    deviceInfoByIDState[next.id] = info
                }
            }
            emitEvent(.liveActivitySyncRequested)
        }
    }

    // MARK: - Workspace Refreshes, Metadata & Appearance

    func refreshDeviceProjectsIfUnknownCwd(deviceID: String, cwd: String, agent: String) {
        guard !cwd.isEmpty else { return }
        let snap = snapshot
        let knownProjects = snap.projectsByDevice[deviceID] ?? []
        let inputs = knownProjects.map(SidebarProjectInput.init(record:))
        guard let resolvedCwd = SidebarTree.resolveProjectCwd(
            cwd,
            agent: agent,
            deviceScratchRoot: snap.deviceScratchRoots[deviceID],
            explicitManualCwds: SidebarTree.explicitProjectCwdSet(inputs)
        ) else { return }
        if !knownProjects.contains(where: { SidebarTree.projectCwdOf($0.cwd) == resolvedCwd }) {
            let boundAccount = activeAccountScope()
            launchOn(boundAccount) { [weak self] in
                await self?.refreshDeviceProjects(deviceID: deviceID)
            }
        }
    }

    func refreshEncryptedDeviceSessions(deviceID: String) async {
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else { return }
        do {
            let sessions = try await transport.getDeviceSessions(deviceID: deviceID)
            guard !boundAccount.isDisposed else { return }
            let items = sessions.map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            let projects = Array(Set(items.map(\.cwd).filter { !$0.isEmpty })).sorted()
            let slice = DeviceSessionSlice(projects: projects, sessions: items)
            let changed = mutateAndCheckSessionsChanged {
                mergerState.apply(SessionMergeEvent(source: .clientTunnel, deviceID: deviceID, status: "ok", value: slice))
            }
            emitEvent(.sessionsHydrated(deviceID: deviceID, sessions: items))
            await transport.saveCachedSessionSlice(slice, deviceID: deviceID)
            guard !boundAccount.isDisposed else { return }
            if changed {
                emitEvent(.liveActivitySyncRequested)
            }
        } catch {
            // Preserve offline cached slice if handshake/network fails.
        }
    }

    func refreshDeviceSessionsDirect(deviceID: String) async {
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else { return }
        do {
            let sessions = try await transport.getDeviceSessions(deviceID: deviceID)
            guard !boundAccount.isDisposed else { return }
            let items = sessions.map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            let projects = Array(Set(items.map(\.cwd).filter { !$0.isEmpty })).sorted()
            let slice = DeviceSessionSlice(projects: projects, sessions: items)
            mutateAndPublish {
                mergerState.apply(SessionMergeEvent(source: .clientTunnel, deviceID: deviceID, status: "ok", value: slice))
            }
            emitEvent(.sessionsHydrated(deviceID: deviceID, sessions: items))
            await transport.saveCachedSessionSlice(slice, deviceID: deviceID)
            emitEvent(.liveActivitySyncRequested)
        } catch {
            refreshAllSessions()
        }
    }

    func refreshAllDeviceProjects(force: Bool = true) {
        let nowMs = clock.nowMs()
        let shouldRun: Bool = lock.withLock {
            if !force && lastSidebarProjectsRefreshMs != Int64.min && nowMs - lastSidebarProjectsRefreshMs < 15_000 {
                return false
            }
            lastSidebarProjectsRefreshMs = nowMs
            return true
        }
        guard shouldRun else { return }
        let boundAccount = activeAccountScope()
        for device in lanTopology.snapshot.unifiedDevices where isDeviceAccessible(device) {
            launchOn(boundAccount) { [weak self] in
                await self?.refreshDeviceProjects(deviceID: device.id)
            }
        }
    }

    func refreshDeviceProjects(deviceID: String) async {
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else { return }
        let refreshToken: ProjectRefreshToken = lock.withLock { projectsStoreState.beginRefresh(deviceID: deviceID) }
        do {
            let projects = try await transport.listDeviceProjects(deviceID: deviceID)
            guard !boundAccount.isDisposed else { return }
            let applied: Bool = lock.withLock {
                projectsStoreState.applyRefreshSnapshot(refreshToken, projects: projects)
            }
            if applied { publishCurrentSnapshot() }
        } catch {
            // Keep existing project list on transient offline state.
        }
    }

    func refreshDeviceMetadata(deviceID: String) async {
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else { return }
        let refreshToken: ProjectRefreshToken = lock.withLock { projectsStoreState.beginRefresh(deviceID: deviceID) }
        do {
            let (info, projects, agents) = try await transport.fetchDeviceMetadata(deviceID: deviceID)
            guard !boundAccount.isDisposed else { return }
            let stillCurrent: Bool = lock.withLock { projectsStoreState.isCurrentDeviceLifecycle(refreshToken) }
            guard stillCurrent else { return }
            if let info {
                let watchInfo = DeviceWatchEventDeviceInfo(
                    deviceID: info.deviceID,
                    deviceName: info.deviceName,
                    deviceColor: info.deviceColor,
                    platform: info.platform,
                    arch: info.arch,
                    hostname: info.hostname,
                    osRelease: info.osRelease,
                    nodeVersion: info.nodeVersion,
                    uptimeSeconds: info.uptimeSeconds,
                    maxRpcFileBytes: info.maxRpcFileBytes,
                    connectorVersion: info.connectorVersion,
                    mode: info.mode,
                    allowMcp: info.allowMcp,
                    allowLocalMcp: info.allowLocalMcp,
                    allowCloudMcp: info.allowCloudMcp,
                    scratchRoot: info.scratchRoot,
                    settings: info.settings,
                    lanEndpoints: info.lanEndpoints,
                    lanRelayEnabled: info.lanRelayEnabled
                )
                applyDeviceInfoUpdate(deviceID: deviceID, info: watchInfo, propagateAppearanceToDeviceList: true)
                if snapshot.sortModeByDevice[deviceID] == .manual {
                    launchOn(boundAccount) { [weak self] in
                        await self?.refreshDeviceSessionsDirect(deviceID: deviceID)
                    }
                }
            }
            let appliedProjects: Bool = lock.withLock {
                projectsStoreState.applyRefreshSnapshot(refreshToken, projects: projects)
            }
            if appliedProjects { publishCurrentSnapshot() }
            if let agents {
                updateAgentUsageCapabilities(deviceID: deviceID, agents: agents)
            }
        } catch {
            // Keep existing metadata on transient offline state.
        }
    }

    func applyDeviceInfoUpdate(
        deviceID: String,
        info: DeviceWatchEventDeviceInfo,
        propagateAppearanceToDeviceList: Bool,
        fromSettingsUpdated: Bool = false
    ) {
        let prevRelayEnabled = snapshot.deviceInfoByID[deviceID]?.lanRelayEnabled
        let parsedMode: SessionSortMode = (info.settings.sortMode == "manual") ? .manual : .recent
        mutateAndPublish {
            deviceInfoByIDState[deviceID] = info
            deviceScratchRootsState[deviceID] = info.scratchRoot
            sortModeByDeviceState[deviceID] = parsedMode
        }
        let lanSnap = lanTopology.snapshot
        let boundAccount = activeAccountScope()
        if lanSnap.isLanDirectDevice(deviceID) {
            let namePatch = info.settings.deviceName ?? info.deviceName
            let colorPatch = info.deviceColor ?? info.settings.deviceColor
            let endpointsPatch = info.lanEndpoints
            launchOn(boundAccount) { [weak self] in
                _ = await self?.lanTopology.updateDirectPeerAppearance(
                    deviceID: deviceID,
                    name: namePatch,
                    color: colorPatch,
                    updateColor: true,
                    endpoints: endpointsPatch
                )
            }
            if fromSettingsUpdated || prevRelayEnabled != info.lanRelayEnabled {
                emitEvent(.relayedPeersRefreshRequested(hostDeviceID: deviceID, isLanDirect: true))
            }
        } else if accountSession.isSignedIn,
                  fromSettingsUpdated,
                  !lanSnap.isLanDevice(deviceID),
                  let host = lanSnap.cloudDevices.first(where: { $0.id == deviceID }),
                  !host.isShared
        {
            emitEvent(.relayedPeersRefreshRequested(hostDeviceID: deviceID, isLanDirect: false))
        }
        guard propagateAppearanceToDeviceList else { return }
        if let existing = lanSnap.unifiedDevices.first(where: { $0.id == deviceID }) {
            let explicitName = info.settings.deviceName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = (explicitName?.isEmpty == false ? explicitName : nil)
                ?? (!info.deviceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? info.deviceName : nil)
            let remoteColor = info.deviceColor ?? info.settings.deviceColor
            let effectiveColor = resolveEffectiveColor(device: existing, remoteColor: remoteColor)
            if existing.name != (resolvedName ?? existing.name) || existing.color != effectiveColor {
                if lanSnap.isLanRelayedDevice(deviceID) {
                    _ = lanTopology.patchRelayedPeerAppearance(
                        peerDeviceID: deviceID,
                        name: resolvedName,
                        updateColor: true,
                        color: effectiveColor
                    )
                } else if !lanSnap.isLanDirectDevice(deviceID) {
                    let updated = lanTopology.patchCloudDeviceAppearance(
                        deviceID: deviceID,
                        name: resolvedName,
                        updateColor: true,
                        color: effectiveColor
                    )
                    if accountSession.isSignedIn {
                        scheduleDevicesPersist(updated.cloudDevices)
                    }
                }
                trustStore.updateDeviceNameHint(deviceID: deviceID, name: resolvedName ?? existing.name)
                emitEvent(.deviceAppearanceChanged(deviceID: deviceID, name: resolvedName, color: effectiveColor))
                emitEvent(.liveActivitySyncRequested)
            }
        }
    }

    func updateDeviceAppearance(
        deviceID: String,
        name: String? = nil,
        updateColor: Bool = false,
        color: String? = nil
    ) async throws {
        let trimmedName = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveName = (trimmedName?.isEmpty == false) ? trimmedName : nil
        guard effectiveName != nil || updateColor else { return }
        mutateAndPublish {
            if var info = deviceInfoByIDState[deviceID] {
                if let effectiveName {
                    info.deviceName = effectiveName
                    info.settings.deviceName = effectiveName
                }
                if updateColor {
                    info.deviceColor = color
                    info.settings.deviceColor = color
                }
                deviceInfoByIDState[deviceID] = info
            }
        }
        let lanSnap = lanTopology.snapshot
        if lanSnap.isLanDirectDevice(deviceID) {
            _ = await lanTopology.updateDirectPeerAppearance(
                deviceID: deviceID,
                name: effectiveName,
                color: color,
                updateColor: updateColor
            )
        } else if lanSnap.isLanRelayedDevice(deviceID) {
            _ = lanTopology.patchRelayedPeerAppearance(
                peerDeviceID: deviceID,
                name: effectiveName,
                updateColor: updateColor,
                color: color
            )
        } else {
            _ = lanTopology.patchCloudDeviceAppearance(
                deviceID: deviceID,
                name: effectiveName,
                updateColor: updateColor,
                color: color
            )
        }
        if let effectiveName {
            trustStore.updateDeviceNameHint(deviceID: deviceID, name: effectiveName)
        }
        emitEvent(.liveActivitySyncRequested)
        if !lanSnap.isLanDevice(deviceID) && accountSession.isSignedIn {
            if let effectiveName {
                try await transport.renameControlDevice(deviceID: deviceID, name: effectiveName)
            }
            if updateColor {
                try await transport.setControlDeviceColor(deviceID: deviceID, color: color)
            }
        }
        if let dev = lanTopology.snapshot.unifiedDevices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) {
            if let effectiveName {
                try? await transport.updateDeviceSettingsName(deviceID: deviceID, name: effectiveName)
            }
            if updateColor {
                try? await transport.updateDeviceSettingsColor(deviceID: deviceID, color: color)
            }
        }
        await transport.saveCachedDevices(lanTopology.snapshot.unifiedDevices)
    }

    func updateDeviceTelemetry(deviceID: String, enabled: Bool) async throws -> DeviceSettings {
        let boundAccount = activeAccountScope()
        let updated = try await transport.updateDeviceTelemetry(deviceID: deviceID, enabled: enabled)
        guard !boundAccount.isDisposed else { return updated }
        mutateAndPublish {
            if var info = deviceInfoByIDState[deviceID] {
                info.settings.telemetryEnabled = updated.telemetryEnabled ?? enabled
                if let envDisabled = updated.telemetryEnvDisabled {
                    info.settings.telemetryEnvDisabled = envDisabled
                }
                deviceInfoByIDState[deviceID] = info
            }
        }
        return updated
    }

    func syncDynamicAgentIcons(deviceID: String, agents: [AgentsListResponseAgentInfo]) {
        let registrations = agents.map {
            DynamicAgentRegistration(
                agentID: $0.agentID,
                name: $0.name,
                iconHash: $0.iconHash
            )
        }
        let missingIDs = DynamicAgentMarkRegistry.shared.registerAgents(
            deviceID: deviceID,
            items: registrations
        )
        guard !missingIDs.isEmpty else { return }
        let boundAccount = activeAccountScope()
        guard !boundAccount.isDisposed else {
            DynamicAgentMarkRegistry.shared.failFetch(deviceID: deviceID, requestedIDs: missingIDs)
            return
        }
        let maxBatch = DynamicAgentMarkRegistry.maxBatchIDs
        launchOn(boundAccount) { [weak self] in
            guard let self else {
                DynamicAgentMarkRegistry.shared.failFetch(deviceID: deviceID, requestedIDs: missingIDs)
                return
            }
            var offset = 0
            while offset < missingIDs.count {
                let end = min(offset + maxBatch, missingIDs.count)
                let chunk = Array(missingIDs[offset..<end])
                offset = end
                if Task.isCancelled || boundAccount.isDisposed {
                    DynamicAgentMarkRegistry.shared.failFetch(deviceID: deviceID, requestedIDs: chunk)
                    continue
                }
                do {
                    let fetched = try await self.transport.getAgentIcons(deviceID: deviceID, agentIDs: chunk)
                    DynamicAgentMarkRegistry.shared.completeFetch(
                        deviceID: deviceID,
                        requestedIDs: chunk,
                        fetched: fetched
                    )
                } catch {
                    // Older Connectors without `get_agent_icons` or transient offline drops degrade cleanly.
                    DynamicAgentMarkRegistry.shared.failFetch(deviceID: deviceID, requestedIDs: chunk)
                }
            }
        }
    }

    func refreshNow() async {
        setDevicesError(nil)
        if accountSession.isSignedIn {
            startControlPlaneSync()
            refreshAllSessions()
            emitEvent(.relayedPeersRefreshRequested(hostDeviceID: nil, isLanDirect: false))
        }
        syncDeviceWatchers(forceRebuild: true)
        refreshAllDeviceProjects(force: true)
    }
}
