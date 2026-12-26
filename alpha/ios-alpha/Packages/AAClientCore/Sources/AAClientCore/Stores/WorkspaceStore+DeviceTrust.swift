import Foundation

/// Device E2EE trust, anti-downgrade fallback, remote revocation, shared-device appearance,
/// vault reset, and device deletion actions extracted from `WorkspaceStore`.
@MainActor
extension WorkspaceStore {
    public func isSharedDevice(_ deviceID: String?) -> Bool {
        guard let deviceID, !deviceID.isEmpty else { return false }
        return devices.first(where: { $0.id == deviceID })?.isShared == true
    }

    public func localSharedDeviceColor(for deviceID: String) -> String? {
        localSharedDeviceColors[deviceID]
    }

    public func applyingLocalSharedColor(_ device: ListDevicesResponseDeviceRecord) -> ListDevicesResponseDeviceRecord {
        guard device.isShared else { return device }
        remoteSharedDeviceColors[device.id] = device.color
        guard let local = localSharedDeviceColors[device.id], !local.isEmpty else { return device }
        var copy = device
        copy.color = local
        return copy
    }

    public func setLocalSharedDeviceColor(_ colorID: String?, for deviceID: String) {
        let trimmed = colorID?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed, !trimmed.isEmpty { localSharedDeviceColors[deviceID] = trimmed }
        else { localSharedDeviceColors.removeValue(forKey: deviceID) }
        kernel.currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, localSharedDeviceColors)
        if let dev = devices.first(where: { $0.id == deviceID && $0.isShared }) {
            let nextColor = localSharedDeviceColors[deviceID]
                ?? kernel.workspaceSyncEngine.remoteSharedDeviceColor(for: deviceID)
                ?? (remoteSharedDeviceColors[deviceID] ?? nil)
            if dev.color != nextColor {
                let snap = kernel.lanTopology.patchCloudDeviceAppearance(
                    deviceID: deviceID,
                    updateColor: true,
                    color: nextColor
                )
                _ = try? kernel.accountScope.launchMainActor { [weak self] in
                    await self?.cache?.saveDevices(snap.unifiedDevices)
                }
                onRequestLiveActivitySync?()
            }
        }
    }

    public func leaveSharedDevice(deviceID: String) async throws {
        _ = try await kernel.auth.leaveSharedDevice(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        localSharedDeviceColors.removeValue(forKey: deviceID)
        remoteSharedDeviceColors.removeValue(forKey: deviceID)
        kernel.workspaceSyncEngine.removeSharedDeviceColorState(for: deviceID)
        kernel.currentAccountConfig.set(ClientConfigKeys.workspaceSharedDeviceColors, localSharedDeviceColors)
        kernel.localConfig.scoped(prefix: "\(pickerUsagePrefix)\(deviceID)", scope: kernel.appScope).clearScoped()
        let res = await kernel.lanTopology.removeCloudDevice(deviceID)
        await cache?.saveDevices(res.snapshot.unifiedDevices)
        onClearDeviceDestination?(deviceID, false)
        onRequestLiveActivitySync?()
    }

    public func notifyTrustStateChanged() {
        kernel.workspaceSyncEngine.syncPinnedE2EEDevices(kernel.trustStore.pinnedDeviceIDs())
        trustRevision &+= 1
        syncDeviceTopologyDomain()
    }

    public func lockBadge(for device: ListDevicesResponseDeviceRecord) -> LockBadge {
        _ = trustRevision
        return kernel.trustStore.lockBadge(for: device.id, modeHint: device.modeHint)
    }

    private func trustConnectionKind(for deviceID: String) -> (kind: DeviceTrustConnectionKind, relayHostAccessible: Bool) {
        if isLanDirectDevice(deviceID) { return (.lanDirect, true) }
        if let meta = lanRelayedPeers[deviceID] { return (.lanRelayed, isRelayHostAccessible(meta: meta)) }
        return (.cloud, true)
    }

    public func isDevicePaired(_ deviceID: String) -> Bool {
        _ = trustRevision
        _ = lanRevision
        return kernel.deviceTrust.isPaired(deviceID, connectionKind: trustConnectionKind(for: deviceID).kind)
    }

    public func isDeviceDowngraded(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        _ = trustRevision
        _ = lanRevision
        #if DEBUG
        if debugDowngradedDeviceID == device.id { return true }
        #endif
        return kernel.deviceTrust.isDowngraded(device, connectionKind: trustConnectionKind(for: device.id).kind)
    }

    public var normalModeDowngradeDevices: [ListDevicesResponseDeviceRecord] {
        _ = trustRevision
        _ = lanRevision
        return devices.filter {
            #if DEBUG
            if debugDowngradedDeviceID == $0.id { return true }
            #endif
            return kernel.deviceTrust.isNormalDowngraded($0, connectionKind: trustConnectionKind(for: $0.id).kind)
        }
    }

    public func isDeviceAccessible(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        _ = trustRevision
        _ = lanRevision
        #if DEBUG
        if debugDowngradedDeviceID == device.id { return false }
        #endif
        let conn = trustConnectionKind(for: device.id)
        return kernel.deviceTrust.isAccessible(
            device,
            connectionKind: conn.kind,
            lanRelayHostAccessible: conn.relayHostAccessible
        )
    }

    public func resolveTrustedDeviceLabel(for record: DeviceTrustRecord) -> String {
        DeviceSync.resolveTrustedDeviceLabel(trust: record, devices: devices)
    }

    public func resolveDeviceDisplayName(deviceID: String) -> String {
        let dev = devices.first(where: { $0.id == deviceID })
        let info = deviceInfos[deviceID]
        return DeviceSync.resolveDeviceDisplayName(
            settingsName: info?.settings.deviceName,
            deviceName: dev?.name,
            statusName: info?.deviceName,
            hostname: info?.hostname,
            deviceID: deviceID
        )
    }

    public func removeLocalDeviceTrust(_ deviceID: String) async {
        stopDeviceSessionWatcher(deviceID: deviceID)
        try? kernel.trustStore.remove(deviceID: deviceID)
        await kernel.tunnels.invalidate(deviceID: deviceID)
        clearCachedDeviceState(deviceID: deviceID)
        await cache?.deleteSessionSlice(deviceID: deviceID)
        let removedRes = await kernel.lanTopology.removeCloudRelayedPeers(forHost: deviceID)
        cleanupRemovedLanDevices(removedRes.removedDeviceIDs)
        onClearNormalFallback?(deviceID)
        notifyTrustStateChanged()
        onRequestLiveActivitySync?()
    }

    public func handleRemoteClientRevoked(deviceID: String) async {
        guard !revokingDeviceIDs.contains(deviceID), isDevicePaired(deviceID) else { return }
        let dev = devices.first(where: { $0.id == deviceID })
        if let dev, dev.modeHint == "normal" { return }
        revokingDeviceIDs.insert(deviceID)
        defer { revokingDeviceIDs.remove(deviceID) }
        let displayName = dev?.name ?? resolveDeviceDisplayName(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        onRevokedRepairPrompt?(RevokedRepairPrompt(id: deviceID, deviceName: displayName))
        onShowToast?("「\(displayName)」已移除本端访问权限，请重新配对后再连接。", "warning")
    }

    public func confirmNormalModeFallback(deviceID: String) async {
        let displayName = resolveDeviceDisplayName(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        await kernel.tunnels.updateModeHint(deviceID: deviceID, modeHint: "normal", e2ePublicKeyHint: nil)
        syncDeviceSessionWatchers(forceRestart: true)
        refreshSessionLists()
        if let dev = devices.first(where: { $0.id == deviceID }), dev.presence == "online" {
            _ = try? kernel.accountScope.launchMainActor { [weak self] in
                guard let self else { return }
                await self.refreshDeviceSessionsDirect(deviceID: deviceID)
                await self.refreshDeviceMetadata(deviceID: deviceID)
                await self.refreshCloudRelayedPeers(hostDeviceID: deviceID)
            }
        }
        connectivityEpoch &+= 1
        onShowToast?("已更新「\(displayName)」的信任状态，并以标准保护重新连接。", "success")
    }

    public func resetLocalEncryptionVault() async {
        stopAllDeviceSessionWatchers()
        try? kernel.trustStore.clearAll()
        _ = try? kernel.identity.regenerateKeyPair()
        await kernel.tunnels.closeAll()
        notifyTrustStateChanged()
        syncDeviceSessionWatchers()
    }

    public func deleteDevice(deviceID: String) async throws {
        if isLanDirectDevice(deviceID) {
            await removeLanDirectDevice(deviceID: deviceID)
            return
        }
        try await kernel.control.deleteDevice(deviceID: deviceID)
        stopDeviceSessionWatcher(deviceID: deviceID)
        let res = await kernel.lanTopology.removeCloudDevice(deviceID)
        cleanupRemovedLanDevices(res.removedDeviceIDs)
        clearCachedDeviceState(deviceID: deviceID)
        try? kernel.trustStore.remove(deviceID: deviceID)
        await kernel.tunnels.invalidate(deviceID: deviceID)
        await cache?.deleteSessionSlice(deviceID: deviceID)
        onClearDeviceDestination?(deviceID, true)
        await cache?.saveDevices(cloudDevices)
        onRequestLiveActivitySync?()
    }
}
