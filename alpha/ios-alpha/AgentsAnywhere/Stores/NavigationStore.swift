// iOS SwiftUI/UIKit platform extension for pure Core `AAClientCore.NavigationStore`.
// Bridges `DeviceSettingsRequest` / `DeviceSettingsSection` (defined in `DeviceSettingsSheet.swift`)
// onto `NavigationStore`'s pure value properties without coupling Core to UI view types.

import AAClientCore
import Foundation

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
}
