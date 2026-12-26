// iOS SwiftUI/UIKit platform extension for pure Core `AAClientCore.NavigationStore`.
// Bridges `DeviceSettingsRequest` / `DeviceSettingsSection` (defined in `DeviceSettingsSheet.swift`)
// and cross-store navigation helpers without coupling Core to UI view types.

import AAClientCore
import Foundation

typealias MainDestination = AAClientCore.MainDestination
typealias RevokedRepairPrompt = AAClientCore.RevokedRepairPrompt
typealias NavigationStore = AAClientCore.NavigationStore

@MainActor
extension NavigationStore {
    var deviceSettingsTarget: DeviceSettingsRequest? {
        get {
            guard let deviceID = deviceSettingsDeviceID else { return nil }
            let section = deviceSettingsSectionWire.flatMap(DeviceSettingsSection.init(rawValue:))
            return DeviceSettingsRequest(deviceID: deviceID, initialSection: section)
        }
        set {
            deviceSettingsDeviceID = newValue?.deviceID
            deviceSettingsSectionWire = newValue?.initialSection?.rawValue
        }
    }

    func activeNormalModeFallbackDevice(workspace: WorkspaceStore) -> ListDevicesResponseDeviceRecord? {
        let candidates = workspace.normalModeDowngradeDevices
        if let manualID = normalModeFallbackPromptDeviceID,
           let matched = candidates.first(where: { $0.id == manualID }) {
            return matched
        }
        return candidates.first(where: { !dismissedNormalFallbackDeviceIDs.contains($0.id) })
    }

    func confirmNormalModeFallback(deviceID: String, workspace: WorkspaceStore) async {
        guard !isConfirmingNormalFallback else { return }
        isConfirmingNormalFallback = true
        defer { isConfirmingNormalFallback = false }
        await workspace.confirmNormalModeFallback(deviceID: deviceID)
    }

    func handleDeepLinkURL(_ url: URL, workspace: WorkspaceStore) {
        handleDeepLinkURL(
            url,
            isSignedIn: workspace.isSignedIn,
            isLanOnlyMode: workspace.isLanOnlyMode,
            primaryLanHostName: workspace.primaryLanHost?.name
        )
    }

    func switchAccountForShareInvite(workspace: WorkspaceStore) async {
        let preserved = pendingShareInvite
        await workspace.signOut()
        pendingShareInvite = preserved
    }

    func resetLocalEncryptionVault(workspace: WorkspaceStore) async {
        resetVaultPrompts()
        await workspace.resetLocalEncryptionVault()
    }
}
