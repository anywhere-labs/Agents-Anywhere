// Device metadata & CRUD, agent capabilities & subscription usage, sidebar queries, and session refreshes.

import AAClientCore
import Foundation
import MeshCall

@MainActor
extension AppModel {
    private static let isoFormatter = ISO8601DateFormatter()

    // MARK: - Optimistic Session Prepend & Reorder

    func prependSession(
        _ session: AAPSession,
        deviceID: String,
        previewTitle: String? = nil,
        forkedFromSessionID: String? = nil
    ) {
        let item = MergedSessionItem(aapSession: session, deviceID: deviceID)
        seedForkedOrCreatedSession(item, inheritedFrom: forkedFromSessionID)
        merger.prependSession(item, previewTitle: previewTitle)
        let nextMerged = merger.mergedSessions(sortMode: sortMode)
        if mergedSessions != nextMerged {
            mergedSessions = nextMerged
            syncLiveActivity()
        }
        scheduleSessionSliceCacheSave(deviceID: deviceID)
        refreshDeviceProjectsIfUnknownCwd(deviceID: deviceID, cwd: item.cwd, agent: item.agent)
    }

    func bumpSessionToFrontOnSend(deviceID: String, sessionID: String) {
        guard autoReorderSessionOnSend else { return }
        let nowISO = Self.isoFormatter.string(from: Date())
        merger.touchSession(deviceID: deviceID, sessionID: sessionID, updatedAt: nowISO)
        let nextMerged = merger.mergedSessions(sortMode: sortMode)
        if mergedSessions != nextMerged {
            mergedSessions = nextMerged
        }
    }

    // MARK: - Agent Capabilities & Subscription Usage

    /// Returns `true` when `agentID` on `deviceID` explicitly supports `subscription_usage`,
    /// `false` when known unsupported, or `nil` if agent metadata hasn't been fetched yet.
    func subscriptionUsageSupported(deviceID: String, agentID: String) -> Bool? {
        guard deviceAgentMetadataLoaded.contains(deviceID) else { return nil }
        return deviceUsageSupportedAgents[deviceID]?.contains(agentID) ?? false
    }

    func updateAgentUsageCapabilities(deviceID: String, agents: [AgentsListResponseAgentInfo]) {
        if deviceAgents[deviceID] != agents {
            deviceAgents[deviceID] = agents
        }
        let supported = Set(agents.filter(\.usageSupported).map(\.agentID))
        if deviceUsageSupportedAgents[deviceID] != supported {
            deviceUsageSupportedAgents[deviceID] = supported
        }
        deviceAgentMetadataLoaded.insert(deviceID)
    }

    func recordAgentUsageSupport(deviceID: String, agentID: String, supported: Bool) {
        var set = deviceUsageSupportedAgents[deviceID] ?? []
        if supported {
            set.insert(agentID)
        } else {
            set.remove(agentID)
        }
        if deviceUsageSupportedAgents[deviceID] != set {
            deviceUsageSupportedAgents[deviceID] = set
        }
        deviceAgentMetadataLoaded.insert(deviceID)
    }

    func ensureAgentUsageCapabilities(deviceID: String) async {
        guard !deviceAgentMetadataLoaded.contains(deviceID),
              let dev = devices.first(where: { $0.id == deviceID }),
              isDeviceAccessible(dev)
        else { return }
        do {
            let resp = try await tunnels.withAgentsClient(for: deviceID) { client in
                try await client.list()
            }
            updateAgentUsageCapabilities(deviceID: deviceID, agents: resp.agents)
        } catch {
            // Leave unknown on transient errors; sheet stays clean without spurious usage section.
        }
    }

    func loadSubscriptionUsage(deviceID: String, agentID: String, force: Bool = false) {
        guard !deviceID.isEmpty,
              !agentID.isEmpty,
              let dev = devices.first(where: { $0.id == deviceID }),
              dev.presence == "online",
              isDeviceAccessible(dev)
        else { return }
        let tunnelPool = tunnels
        let task = subscriptionUsageStore.load(deviceID: deviceID, agentID: agentID, force: force) { devID, agID, refresh in
            try await tunnelPool.withAgentsClient(for: devID) { client in
                try await client.subscriptionUsage(
                    agentID: agID,
                    refresh: refresh ? true : nil,
                    options: CallOptions(timeout: SubscriptionUsageLogic.rpcTimeout)
                )
            }
        }
        Task { @MainActor [weak self] in
            await task.value
            guard let self else { return }
            if let supported = self.subscriptionUsageStore.entry(deviceID: deviceID, agentID: agentID).supported {
                self.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: supported)
            }
        }
    }

    func clearCache() async {
        subscriptionUsageStore.clearAll()
        await cache?.clear()
    }

    // MARK: - Sidebar Session & Project Queries

    var visibleMergedSessions: [MergedSessionItem] {
        // Touch observed properties so SwiftUI views reading `visibleMergedSessions` stay reactive.
        let sessions = mergedSessions
        let projects = deviceProjects
        let scratch = deviceScratchRoots
        let key = (sessionsRevision, projectsRevision, scratchRootsRevision)
        if let cachedKey = cachedVisibleSessionsKey, cachedKey == key {
            return cachedVisibleSessions
        }
        let mappedProjects = projects.mapValues { records in
            records.map(SidebarProjectInput.init(record:))
        }
        let filtered = SidebarTree.filterVisibleSessions(
            sessions,
            projectsByDevice: mappedProjects,
            scratchRootByDevice: scratch
        )
        cachedVisibleSessionsKey = key
        cachedVisibleSessions = filtered
        return filtered
    }

    func visibleSessions(forDeviceIDs deviceIDs: [String]) -> [MergedSessionItem] {
        let idSet = Set(deviceIDs)
        var mappedProjects: [String: [SidebarProjectInput]] = [:]
        mappedProjects.reserveCapacity(idSet.count)
        for id in idSet {
            if let records = deviceProjects[id], !records.isEmpty {
                mappedProjects[id] = records.map(SidebarProjectInput.init(record:))
            }
        }
        return SidebarTree.filterVisibleSessions(
            mergedSessions.filter { idSet.contains($0.deviceID) },
            projectsByDevice: mappedProjects,
            scratchRootByDevice: deviceScratchRoots
        )
    }

    func hiddenItems(for deviceID: String) -> (hiddenProjects: [HiddenProjectEntry], hiddenSessions: [HiddenSessionEntry]) {
        let records = (deviceProjects[deviceID] ?? []).map(SidebarProjectInput.init(record:))
        return SidebarTree.collectHiddenItemsForDevice(
            deviceID: deviceID,
            sessions: mergedSessions,
            records: records,
            deviceScratchRoot: deviceScratchRoots[deviceID]
        )
    }

    func sidebarSections(
        deviceIDs: [String],
        filterDeviceID: String = "all",
        filterAgentID: String = "all",
        globalSortOverride: SessionSortMode? = nil
    ) -> (pinned: [ResolvedSidebarProject], regular: [ResolvedSidebarProject], recentTemporary: [MergedSessionItem]) {
        let idSet = Set(deviceIDs)
        var mappedProjects: [String: [SidebarProjectInput]] = [:]
        mappedProjects.reserveCapacity(idSet.count)
        for id in idSet {
            if let records = deviceProjects[id], !records.isEmpty {
                mappedProjects[id] = records.map(SidebarProjectInput.init(record:))
            }
        }
        return SidebarTree.buildProjects(
            deviceIDs: deviceIDs,
            sessions: mergedSessions.filter { idSet.contains($0.deviceID) },
            projectsByDevice: mappedProjects,
            sortModeByDevice: deviceSortModes,
            scratchRootByDevice: deviceScratchRoots,
            globalSortOverride: globalSortOverride,
            filterDeviceID: filterDeviceID,
            filterAgentID: filterAgentID,
            homeLabel: "主目录"
        )
    }

    var sidebarProjectGroups: [SidebarProjectGroup] {
        let sections = sidebarSections(deviceIDs: devices.map(\.id))
        return (sections.pinned + sections.regular).map { proj in
            SidebarProjectGroup(
                id: proj.id,
                projectID: proj.projectID,
                deviceID: proj.deviceID,
                name: proj.name,
                cwd: proj.cwd,
                pinned: proj.pinned
            )
        }
    }

    // MARK: - Device Metadata, CRUD & Direct Session Refreshes

    func refreshDeviceSessionsDirect(deviceID: String) async {
        do {
            let (sessions, _) = try await tunnels.withAAPSessions(for: deviceID) { sessionsClient in
                try await sessionsClient.getSessions(summaryOnly: true)
            }
            let items = sessions.map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            let projects = Array(Set(items.map(\.cwd).filter { !$0.isEmpty })).sorted()
            let slice = DeviceSessionSlice(projects: projects, sessions: items)
            merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: deviceID, status: "ok", value: slice))
            seedObservedSessionStates(items)
            await cache?.saveSessionSlice(slice, deviceID: deviceID)
            publishMergedSessionsFromMerger(syncLiveActivity: true)
        } catch {
            refreshSessionLists()
        }
    }

    func refreshEncryptedDeviceSessions(deviceID: String) async {
        do {
            let (sessions, _) = try await tunnels.withAAPSessions(for: deviceID) { sessionsClient in
                try await sessionsClient.getSessions(summaryOnly: true)
            }
            let items = sessions.map { MergedSessionItem(aapSession: $0, deviceID: deviceID) }
            let projects = Array(Set(items.map(\.cwd).filter { !$0.isEmpty })).sorted()
            let slice = DeviceSessionSlice(projects: projects, sessions: items)
            merger.apply(SessionMergeEvent(source: .clientTunnel, deviceID: deviceID, status: "ok", value: slice))
            seedObservedSessionStates(items)
            await cache?.saveSessionSlice(slice, deviceID: deviceID)
            let nextMerged = merger.mergedSessions(sortMode: sortMode)
            if mergedSessions != nextMerged {
                mergedSessions = nextMerged
                syncLiveActivity()
            }
        } catch {
            // Preserve offline cached slice if handshake/network fails.
        }
    }

    func renameDevice(deviceID: String, name: String) async throws {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            devices[idx].name = trimmed
        }
        if let idx = cloudDevices.firstIndex(where: { $0.id == deviceID }) {
            cloudDevices[idx].name = trimmed
        }
        if var info = deviceInfos[deviceID] {
            info.deviceName = trimmed
            info.settings.deviceName = trimmed
            deviceInfos[deviceID] = info
        }
        if isLanDirectDevice(deviceID) {
            if let updated = lanStore.updateAppearance(deviceID: deviceID, name: trimmed) {
                replaceLanDirectRecordInMemory(updated)
            }
        }
        trust.updateDeviceNameHint(deviceID: deviceID, name: trimmed)
        syncLiveActivity()
        if !isLanDevice(deviceID) && isSignedIn {
            _ = try await control.renameDevice(deviceID: deviceID, name: trimmed)
        }
        if let dev = devices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) {
            if let client = try? await tunnels.deviceClient(for: deviceID) {
                _ = try? await client.updateSettings(deviceName: trimmed)
            }
        }
        await cache?.saveDevices(devices)
    }

    func setDeviceColor(deviceID: String, color: String?) async throws {
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            devices[idx].color = color
        }
        if let idx = cloudDevices.firstIndex(where: { $0.id == deviceID }) {
            cloudDevices[idx].color = color
        }
        if var info = deviceInfos[deviceID] {
            info.deviceColor = color
            info.settings.deviceColor = color
            deviceInfos[deviceID] = info
        }
        if isLanDirectDevice(deviceID) {
            if let updated = lanStore.updateAppearance(deviceID: deviceID, color: color, updateColor: true) {
                replaceLanDirectRecordInMemory(updated)
            }
        }
        syncLiveActivity()
        if !isLanDevice(deviceID) && isSignedIn {
            _ = try await control.setDeviceColor(deviceID: deviceID, color: color)
        }
        if let dev = devices.first(where: { $0.id == deviceID }), isDeviceAccessible(dev) {
            // Send explicit `"device_color": null` when clearing color (generated Encodable omits nil).
            _ = try? await tunnels.invokeWhitelistedUnary(
                deviceID: deviceID,
                service: "aa.v3.Device",
                method: "update_settings",
                payload: .object(["device_color": color.map(JSONValue.string) ?? .null])
            )
        }
        await cache?.saveDevices(devices)
    }

    func deleteDevice(deviceID: String) async throws {
        if isLanDirectDevice(deviceID) {
            await removeLanDirectDevice(deviceID: deviceID)
            return
        }
        try await control.deleteDevice(deviceID: deviceID)
        stopDeviceSessionWatcher(deviceID: deviceID)
        cloudDevices.removeAll { $0.id == deviceID }
        cloudRelayedPeersByHost.removeValue(forKey: deviceID)
        await reconcileRelayedPeersAndSyncTunnels()
        rebuildUnifiedDevicesList()
        clearCachedDeviceState(deviceID: deviceID)
        try? trust.remove(deviceID: deviceID)
        await tunnels.invalidate(deviceID: deviceID)
        await cache?.deleteSessionSlice(deviceID: deviceID)
        switch destination {
        case .device(let currentID) where currentID == deviceID,
             .conversation(let currentID, _) where currentID == deviceID,
             .newSession(let currentID?, _, _) where currentID == deviceID:
            destination = .newSession()
        default:
            break
        }
        await cache?.saveDevices(cloudDevices)
        syncLiveActivity()
    }

    func clearCachedDeviceState(deviceID: String) {
        projectsStore.clearDevice(deviceID)
        deviceProjects.removeValue(forKey: deviceID)
        deviceSortModes.removeValue(forKey: deviceID)
        deviceScratchRoots.removeValue(forKey: deviceID)
        deviceInfos.removeValue(forKey: deviceID)
        devicePairedClientsRevision.removeValue(forKey: deviceID)
        deviceUsageSupportedAgents.removeValue(forKey: deviceID)
        deviceAgents.removeValue(forKey: deviceID)
        deviceAgentMetadataLoaded.remove(deviceID)
        subscriptionUsageStore.invalidateDevice(deviceID)
        sessionNotificationTracker.removeDevice(deviceID)
        merger.removeDevice(deviceID)
        publishMergedSessionsFromMerger()
    }

    func refreshDeviceMetadata(deviceID: String) async {
        let refreshToken = projectsStore.beginRefresh(deviceID: deviceID)
        do {
            let (info, projResp, agentsResp) = try await tunnels.withTunnel(for: deviceID) { pooled in
                let deviceClient = DeviceClient(pooled.rpc, instance: deviceID)
                let agentsClient = AgentsClient(pooled.rpc, instance: deviceID)
                async let infoTask = deviceClient.info()
                async let projectsTask = deviceClient.listProjects(includeArchived: true)
                async let agentsTask = agentsClient.list()
                return (try? await infoTask, try await projectsTask, try? await agentsTask)
            }
            guard projectsStore.isCurrentDeviceLifecycle(refreshToken) else { return }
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
                if deviceSortModes[deviceID] == .manual {
                    Task { await self.refreshDeviceSessionsDirect(deviceID: deviceID) }
                }
            }
            if projectsStore.applyRefreshSnapshot(refreshToken, projects: projResp.projects) {
                syncDeviceProjectsFromStore(deviceID: deviceID)
            }
            if let agentsResp {
                updateAgentUsageCapabilities(deviceID: deviceID, agents: agentsResp.agents)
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
        let prevRelayEnabled = deviceInfos[deviceID]?.lanRelayEnabled
        if deviceInfos[deviceID] != info {
            deviceInfos[deviceID] = info
        }
        if deviceScratchRoots[deviceID] != info.scratchRoot {
            deviceScratchRoots[deviceID] = info.scratchRoot
        }
        let parsedMode: SessionSortMode = (info.settings.sortMode == "manual") ? .manual : .recent
        if deviceSortModes[deviceID] != parsedMode {
            deviceSortModes[deviceID] = parsedMode
        }
        if isLanDirectDevice(deviceID) {
            if let updated = lanStore.updateAppearance(
                deviceID: deviceID,
                name: info.settings.deviceName ?? info.deviceName,
                color: info.deviceColor ?? info.settings.deviceColor,
                updateColor: true,
                endpoints: info.lanEndpoints
            ) {
                replaceLanDirectRecordInMemory(updated)
                Task { await self.tunnels.registerLanDirectDevice(updated) }
            }
            if fromSettingsUpdated || prevRelayEnabled != info.lanRelayEnabled {
                Task { await self.refreshLanJumpPeers(hostDeviceID: deviceID) }
            }
        } else if isSignedIn,
                  fromSettingsUpdated,
                  !isLanDevice(deviceID),
                  let host = cloudDevices.first(where: { $0.id == deviceID }),
                  !host.isShared {
            Task { await self.refreshCloudRelayedPeers(hostDeviceID: deviceID) }
        }
        guard propagateAppearanceToDeviceList else { return }
        if let idx = devices.firstIndex(where: { $0.id == deviceID }) {
            var updated = devices[idx]
            let explicitName = info.settings.deviceName?.trimmingCharacters(in: .whitespacesAndNewlines)
            let resolvedName = (explicitName?.isEmpty == false ? explicitName : nil)
                ?? (!info.deviceName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? info.deviceName : nil)
            if let resolvedName {
                updated.name = resolvedName
            }
            // Overwrite color unconditionally for owned devices (including `nil` when cleared),
            // while preserving any collaborator-local color override on shared devices.
            let remoteColor = info.deviceColor ?? info.settings.deviceColor
            if updated.isShared {
                remoteSharedDeviceColors[deviceID] = remoteColor
                updated.color = localSharedDeviceColors[deviceID] ?? remoteColor
            } else {
                updated.color = remoteColor
            }
            if devices[idx] != updated {
                devices[idx] = updated
                if let cloudIdx = cloudDevices.firstIndex(where: { $0.id == deviceID }) {
                    cloudDevices[cloudIdx] = updated
                }
                trust.updateDeviceNameHint(deviceID: deviceID, name: updated.name)
                if isSignedIn {
                    let snapshot = cloudDevices
                    Task { await self.cache?.saveDevices(snapshot) }
                }
                syncLiveActivity()
            }
        }
    }

    func refreshDevicesOnce() async {
        devicesError = nil
        if isSignedIn {
            startWatchingDevices()
            refreshSessionLists()
            Task { await self.refreshCloudRelayedPeers() }
        }
        if isLanOnlyMode && !lanDirectDevices.isEmpty {
            await probeAndRefreshAllLanDirectDevices()
        }
        syncDeviceSessionWatchers(forceRestart: true)
        refreshAllAccessibleDeviceProjects(force: true)
    }

    /// Lightweight refresh triggered when the user opens the sidebar drawer on compact layouts.
    func refreshSidebarMetadataIfStale() {
        guard hasActiveWorkspace, isAppInForeground else { return }
        syncDeviceSessionWatchers()
        refreshAllAccessibleDeviceProjects(force: false)
    }

    func refreshAllAccessibleDeviceProjects(force: Bool) {
        let now = Date()
        guard force || now.timeIntervalSince(lastSidebarProjectsRefreshAt) >= 15 else { return }
        lastSidebarProjectsRefreshAt = now
        for device in devices where isDeviceAccessible(device) {
            Task { await self.refreshDeviceProjects(deviceID: device.id) }
        }
    }
}
