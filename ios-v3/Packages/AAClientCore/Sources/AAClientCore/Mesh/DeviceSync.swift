// Cross-device realtime sync helpers, 1:1 aligned with `web-v3/lib/workbench/device-sync.ts`.
// Classifies `aa.v3.Control/watch_devices` upsert transitions, resolves trusted device labels
// preferring live control-plane names over frozen pairing-time hints, and enforces the canonical
// device display name fallback order (never putting `hostname` ahead of `device.name`).

import Foundation

public struct DeviceUpsertTransition: Equatable, Sendable {
    public var wentOffline: Bool
    public var cameOnline: Bool
    public var switchedToEncryptedUnpaired: Bool
    public var switchedToNormal: Bool
    public var shouldAutoReconnectEncrypted: Bool
    public var shouldRefreshNormalOnline: Bool
    public var appearanceChanged: Bool

    public init(
        wentOffline: Bool,
        cameOnline: Bool,
        switchedToEncryptedUnpaired: Bool,
        switchedToNormal: Bool,
        shouldAutoReconnectEncrypted: Bool,
        shouldRefreshNormalOnline: Bool,
        appearanceChanged: Bool
    ) {
        self.wentOffline = wentOffline
        self.cameOnline = cameOnline
        self.switchedToEncryptedUnpaired = switchedToEncryptedUnpaired
        self.switchedToNormal = switchedToNormal
        self.shouldAutoReconnectEncrypted = shouldAutoReconnectEncrypted
        self.shouldRefreshNormalOnline = shouldRefreshNormalOnline
        self.appearanceChanged = appearanceChanged
    }
}

public enum DeviceSync {
    public static func classifyDeviceUpsertTransition(
        previous: ListDevicesResponseDeviceRecord?,
        next: ListDevicesResponseDeviceRecord,
        hasTrust: Bool,
        isActivatedEncrypted: Bool
    ) -> DeviceUpsertTransition {
        let wentOffline = (previous?.presence == "online" && next.presence == "offline")
        let cameOnline = (previous?.presence != "online" && next.presence == "online")
        let switchedToEncryptedUnpaired =
            (previous?.modeHint != "encrypted" && next.modeHint == "encrypted" && !hasTrust)
        let switchedToNormal =
            (previous?.modeHint == "encrypted" && next.modeHint == "normal")
        let shouldAutoReconnectEncrypted =
            (cameOnline && next.modeHint == "encrypted" && hasTrust && isActivatedEncrypted)
        let shouldRefreshNormalOnline =
            (cameOnline && next.modeHint == "normal" && !hasTrust)
        let appearanceChanged: Bool = {
            guard let previous else { return false }
            return previous.name != next.name || previous.color != next.color
        }()

        return DeviceUpsertTransition(
            wentOffline: wentOffline,
            cameOnline: cameOnline,
            switchedToEncryptedUnpaired: switchedToEncryptedUnpaired,
            switchedToNormal: switchedToNormal,
            shouldAutoReconnectEncrypted: shouldAutoReconnectEncrypted,
            shouldRefreshNormalOnline: shouldRefreshNormalOnline,
            appearanceChanged: appearanceChanged
        )
    }

    /// Prefer the live device record's `name` over the frozen pairing-time `deviceNameHint`.
    public static func resolveTrustedDeviceLabel(
        trust: DeviceTrustRecord,
        devices: [ListDevicesResponseDeviceRecord]
    ) -> String {
        if let live = devices.first(where: { $0.id == trust.deviceID })?.name
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !live.isEmpty {
            return live
        }
        if let hint = trust.deviceNameHint?.trimmingCharacters(in: .whitespacesAndNewlines),
           !hint.isEmpty {
            return hint
        }
        return trust.deviceID
    }

    /// Strips a trailing `.local` / `.local.` mDNS suffix (case-insensitive).
    public static func stripLocalHostnameSuffix(_ hostname: String?) -> String {
        let trimmed = hostname?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty else { return "" }
        if let range = trimmed.range(of: #"\.local\.?$"#, options: [.regularExpression, .caseInsensitive]) {
            return String(trimmed[..<range.lowerBound])
        }
        return trimmed
    }

    /// Canonical device name fallback chain (strictly matching `resolveEmbedDeviceName` in `web-v3`):
    /// `settings.deviceName` -> `device.name` -> `status.deviceName` -> stripped `hostname` -> `deviceID`.
    public static func resolveDeviceDisplayName(
        settingsName: String? = nil,
        deviceName: String? = nil,
        statusName: String? = nil,
        hostname: String? = nil,
        deviceID: String
    ) -> String {
        if let s = settingsName?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty {
            return s
        }
        if let d = deviceName?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty {
            return d
        }
        if let st = statusName?.trimmingCharacters(in: .whitespacesAndNewlines), !st.isEmpty {
            return st
        }
        let cleanedHost = stripLocalHostnameSuffix(hostname)
        if !cleanedHost.isEmpty {
            return cleanedHost
        }
        return deviceID
    }
}
