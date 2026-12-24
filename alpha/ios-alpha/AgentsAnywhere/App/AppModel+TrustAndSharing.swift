// E2EE trust vault, pairing & revocation handling, anti-downgrade fallback, and device sharing.

import AAClientCore
import Foundation

@MainActor
extension AppModel {
    // MARK: - Device Sharing & Collaborator-Local Colors

    func switchAccountForShareInvite() async {
        let preserved = pendingShareInvite
        await signOut()
        pendingShareInvite = preserved
    }

    func isSharedDevice(_ deviceID: String?) -> Bool {
        guard let deviceID, !deviceID.isEmpty else { return false }
        return devices.first(where: { $0.id == deviceID })?.isShared == true
    }

    func localSharedDeviceColor(for deviceID: String) -> String? {
        localSharedDeviceColors[deviceID]
    }

    func applyingLocalSharedColor(_ device: ListDevicesResponseDeviceRecord) -> ListDevicesResponseDeviceRecord {
        guard device.isShared else { return device }
        remoteSharedDeviceColors[device.id] = device.color
        guard let local = localSharedDeviceColors[device.id], !local.isEmpty else {
            return device
        }
        var copy = device
        copy.color = local
        return copy
    }

    /// Updates collaborator-local display color for a shared device without mutating remote owner settings.
    func setLocalSharedDeviceColor(_ colorID: String?, for deviceID: String) {
        let trimmed = colorID?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed, !trimmed.isEmpty {
            localSharedDeviceColors[deviceID] = trimmed
        } else {
            localSharedDeviceColors.removeValue(forKey: deviceID)
        }
        UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
        if let idx = devices.firstIndex(where: { $0.id == deviceID && $0.isShared }) {
            var updated = devices[idx]
            updated.color = localSharedDeviceColors[deviceID] ?? (remoteSharedDeviceColors[deviceID] ?? nil)
            if devices[idx] != updated {
                devices[idx] = updated
                let snapshot = devices
                Task { await self.cache?.saveDevices(snapshot) }
                syncLiveActivity()
            }
        }
    }

    /// Leaves a shared device as a collaborator, clearing local E2EE trust, caches, and local color preference.
    func leaveSharedDevice(deviceID: String) async throws {
        _ = try await auth.leaveSharedDevice(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        localSharedDeviceColors.removeValue(forKey: deviceID)
        remoteSharedDeviceColors.removeValue(forKey: deviceID)
        UserDefaults.standard.set(localSharedDeviceColors, forKey: Self.localSharedDeviceColorsKey)
        devices.removeAll { $0.id == deviceID }
        await cache?.saveDevices(devices)
        if case .device(let activeID) = destination, activeID == deviceID {
            destination = .newSession()
        } else if case .conversation(let activeID, _) = destination, activeID == deviceID {
            destination = .newSession()
        }
        syncLiveActivity()
    }

    // MARK: - E2EE Trust, Anti-Downgrade & Revocation

    func resetLocalEncryptionVault() async {
        stopAllDeviceSessionWatchers()
        try? trust.clearAll()
        _ = try? identity.regenerateKeyPair()
        await tunnels.closeAll()
        normalModeFallbackPromptDeviceID = nil
        dismissedNormalFallbackDeviceIDs = []
        revokedRepairPrompt = nil
        notifyTrustStateChanged()
        mergedSessions = merger.mergedSessions(sortMode: sortMode)
        syncDeviceSessionWatchers()
    }

    func notifyTrustStateChanged() {
        merger.localE2EEDevices = trust.pinnedDeviceIDs()
        trustRevision &+= 1
    }

    func lockBadge(for device: ListDevicesResponseDeviceRecord) -> LockBadge {
        _ = trustRevision
        return trust.lockBadge(for: device.id, modeHint: device.modeHint)
    }

    func isDevicePaired(_ deviceID: String) -> Bool {
        _ = trustRevision
        _ = lanRevision
        if isLanDirectDevice(deviceID) || isLanRelayedDevice(deviceID) {
            return true
        }
        return trust.record(for: deviceID)?.requireE2EE == true
    }

    func isDeviceDowngraded(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        #if DEBUG
        if debugDowngradedDeviceID == device.id { return true }
        #endif
        return device.modeHint == "normal" && isDevicePaired(device.id)
    }

    /// All devices currently advertising `normal` mode while this app still holds a pinned E2EE key.
    var normalModeDowngradeDevices: [ListDevicesResponseDeviceRecord] {
        _ = trustRevision
        return devices.filter {
            #if DEBUG
            if debugDowngradedDeviceID == $0.id { return true }
            #endif
            return $0.modeHint == "normal" && trust.record(for: $0.id)?.requireE2EE == true
        }
    }

    /// Active target for the conservative anti-downgrade confirmation alert:
    /// prefers an explicit manual click, otherwise auto-prompts the first non-dismissed downgraded device.
    var activeNormalModeFallbackDevice: ListDevicesResponseDeviceRecord? {
        let candidates = normalModeDowngradeDevices
        if let manualID = normalModeFallbackPromptDeviceID,
           let matched = candidates.first(where: { $0.id == manualID }) {
            return matched
        }
        return candidates.first(where: { !dismissedNormalFallbackDeviceIDs.contains($0.id) })
    }

    func requestNormalModeFallbackPrompt(deviceID: String) {
        dismissedNormalFallbackDeviceIDs.remove(deviceID)
        normalModeFallbackPromptDeviceID = deviceID
    }

    func dismissNormalModeFallbackPrompt(deviceID: String) {
        if normalModeFallbackPromptDeviceID == deviceID {
            normalModeFallbackPromptDeviceID = nil
        }
        dismissedNormalFallbackDeviceIDs.insert(deviceID)
    }

    func isDeviceAccessible(_ device: ListDevicesResponseDeviceRecord) -> Bool {
        if isLanRelayedDevice(device.id) {
            guard let meta = lanRelayedPeers[device.id] else { return false }
            let hostAccessible = isRelayHostAccessible(meta: meta)
            return hostAccessible && device.presence == "online"
        }
        if isLanDirectDevice(device.id) {
            return device.presence == "online" && isDevicePaired(device.id)
        }
        return device.presence == "online" && !isDeviceDowngraded(device) && (device.modeHint != "encrypted" || isDevicePaired(device.id))
    }

    func resolveTrustedDeviceLabel(for record: DeviceTrustRecord) -> String {
        DeviceSync.resolveTrustedDeviceLabel(trust: record, devices: devices)
    }

    func resolveDeviceDisplayName(deviceID: String) -> String {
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

    /// Unified teardown for unpairing, remote revocation, and confirmed standard-mode fallback.
    /// Mirrors `removeLocalDeviceTrust` in `web-v3/lib/state/workbench-provider.tsx`:
    /// closes the tunnel & all background streams, clears local E2EE pin, purges cached sessions/projects,
    /// and notifies all SwiftUI observers immediately.
    func removeLocalDeviceTrust(_ deviceID: String) async {
        stopDeviceSessionWatcher(deviceID: deviceID)
        try? trust.remove(deviceID: deviceID)
        await tunnels.invalidate(deviceID: deviceID)
        clearCachedDeviceState(deviceID: deviceID)
        await cache?.deleteSessionSlice(deviceID: deviceID)
        if cloudRelayedPeersByHost.removeValue(forKey: deviceID) != nil {
            await reconcileRelayedPeersAndSyncTunnels()
            rebuildUnifiedDevicesList()
        }
        if normalModeFallbackPromptDeviceID == deviceID {
            normalModeFallbackPromptDeviceID = nil
        }
        dismissedNormalFallbackDeviceIDs.remove(deviceID)
        notifyTrustStateChanged()
        syncLiveActivity()
    }

    func removeDevicePairing(_ deviceID: String) async {
        await removeLocalDeviceTrust(deviceID)
    }

    /// Invoked by `DeviceTunnelPool` when a remote encrypted device explicitly revokes this client's pairing
    /// (`client_revoked`, `client_not_paired`, or matching-pubkey Noise_IK refusal).
    /// Strictly refuses to clear pins for devices currently advertising `normal` mode (anti-downgrade guard).
    func handleRemoteClientRevoked(deviceID: String) async {
        guard !revokingDeviceIDs.contains(deviceID) else { return }
        guard isDevicePaired(deviceID) else { return }
        let dev = devices.first(where: { $0.id == deviceID })
        if let dev, dev.modeHint == "normal" {
            return
        }
        revokingDeviceIDs.insert(deviceID)
        defer { revokingDeviceIDs.remove(deviceID) }

        let displayName = dev?.name ?? resolveDeviceDisplayName(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        revokedRepairPrompt = RevokedRepairPrompt(id: deviceID, deviceName: displayName)
        showToast("「\(displayName)」已移除本端访问权限，请重新配对后再连接。", tone: "warning")
    }

    /// User explicitly confirmed "以标准保护重新连接" after an encrypted device switched back to standard protection.
    /// Clears the old E2EE pin & encrypted caches, then immediately reconnects in standard mode and refreshes data.
    func confirmNormalModeFallback(deviceID: String) async {
        guard !isConfirmingNormalFallback else { return }
        isConfirmingNormalFallback = true
        defer { isConfirmingNormalFallback = false }

        let displayName = resolveDeviceDisplayName(deviceID: deviceID)
        await removeLocalDeviceTrust(deviceID)
        await tunnels.updateModeHint(deviceID: deviceID, modeHint: "normal", e2ePublicKeyHint: nil)

        syncDeviceSessionWatchers(forceRestart: true)
        refreshSessionLists()
        if let dev = devices.first(where: { $0.id == deviceID }), dev.presence == "online" {
            Task {
                await self.refreshDeviceSessionsDirect(deviceID: deviceID)
                await self.refreshDeviceMetadata(deviceID: deviceID)
                await self.refreshCloudRelayedPeers(hostDeviceID: deviceID)
            }
        }
        connectivityEpoch &+= 1
        showToast("已更新「\(displayName)」的信任状态，并以标准保护重新连接。", tone: "success")
    }
}
