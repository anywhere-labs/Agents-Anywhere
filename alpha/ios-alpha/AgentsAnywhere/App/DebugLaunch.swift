// DEBUG-only launch automation hooks for Simulator E2E verification against local `server-v3` + `connector-v3`.
// Compiled out completely in Release builds.
//
// Supported environment variables (pass via `SIMCTL_CHILD_*` with `xcrun simctl launch`):
// - `AA_DEBUG_SERVER_URL` + `AA_DEBUG_EMAIL` + `AA_DEBUG_PASSWORD`: perform real local login on launch
// - `AA_DEBUG_ROUTE`: optional initial route (`new`, `drive`, `device:<id>`, `chat:<deviceID>:<sessionID>`)
// - `AA_DEBUG_OPEN_SIDEBAR=1`: open the slide-over sidebar drawer right after shell appears
// - `AA_DEBUG_OPEN_SETTINGS=1`: present AccountSettingsSheet right after login
// - `AA_DEBUG_OPEN_PAIRING=<deviceID>`: present SASPairingView right after login
// - `AA_DEBUG_APPEARANCE`: `light` | `dark` | `system`

#if DEBUG
import AAAppleNotificationSupport
import AAClientCore
import Foundation

@MainActor
enum DebugLaunch {
    private static var env: [String: String] { ProcessInfo.processInfo.environment }

    static var shouldOpenSidebarOnLaunch: Bool {
        env["AA_DEBUG_OPEN_SIDEBAR"] == "1"
    }

    static var shouldOpenOptionsSheetOnLaunch: Bool {
        env["AA_DEBUG_OPEN_OPTIONS"] == "1"
    }

    static var shouldSkipPushPrompt: Bool {
        env["AA_DEBUG_SKIP_PUSH_PROMPT"] == "1" || env["AA_DEBUG_SERVER_URL"] != nil
    }

    /// Returns `true` if a debug launch flow handled authentication bootstrap.
    static func apply(to model: AppModel) async -> Bool {
        if let rawAppearance = env["AA_DEBUG_APPEARANCE"],
           let parsed = AppAppearance(rawValue: rawAppearance) {
            model.appearance = parsed
        }
        if let rawPlacement = env["AA_DEBUG_NEW_COMPOSER"],
           let parsedPlacement = NewSessionComposerPlacement(rawValue: rawPlacement) {
            model.newSessionComposerPlacement = parsedPlacement
        }
        if let rawDetail = env["AA_DEBUG_CHAT_DETAIL"],
           let parsedDetail = ChatStepDetail(rawValue: rawDetail) {
            model.chatDetail = parsedDetail
        }
        if let updateVersion = env["AA_DEBUG_UPDATE_VERSION"], !updateVersion.isEmpty {
            model.applyDebugUpdatePreview(
                version: updateVersion,
                openSheet: env["AA_DEBUG_OPEN_UPDATE_SHEET"] == "1"
            )
        }
        if env["AA_DEBUG_SIGN_OUT"] == "1" {
            await model.signOut()
            scheduleSampleNotificationIfRequested()
            return true
        }
        scheduleSampleNotificationIfRequested()
        if let server = env["AA_DEBUG_SERVER_URL"], !server.isEmpty,
           let email = env["AA_DEBUG_EMAIL"], !email.isEmpty,
           let password = env["AA_DEBUG_PASSWORD"], !password.isEmpty {
            do {
                try await model.signInLocal(serverURL: server, email: email, password: password)
                applyPostAuthOptions(to: model)
                return true
            } catch {
                NSLog("[DebugLaunch] auto signInLocal failed: %@", error.localizedDescription)
                return false
            }
        }
        return false
    }

    static func applyPostAuthOptions(to model: AppModel) {
        if let route = env["AA_DEBUG_ROUTE"], !route.isEmpty {
            if route == "new" {
                model.destination = .newSession()
            } else if route == "first_chat" {
                Task { @MainActor in
                    for _ in 0..<40 {
                        if let first = model.visibleMergedSessions.first {
                            model.destination = .conversation(deviceID: first.deviceID, sessionID: first.sessionID)
                            return
                        }
                        try? await Task.sleep(for: .milliseconds(250))
                    }
                }
            } else if route == "drive" {
                model.destination = .drive(path: "/")
            } else if route == "orches" {
                model.destination = .orches
            } else if route.hasPrefix("device:") {
                model.destination = .device(deviceID: String(route.dropFirst("device:".count)))
            } else if route.hasPrefix("chat:") {
                let rest = String(route.dropFirst("chat:".count))
                let parts = rest.split(separator: ":", maxSplits: 1).map(String.init)
                if parts.count == 2 {
                    model.destination = .conversation(deviceID: parts[0], sessionID: parts[1])
                }
            }
        }
        if env["AA_DEBUG_OPEN_SETTINGS"] == "1" {
            model.showingSettings = true
        }
        if let updateVersion = env["AA_DEBUG_UPDATE_VERSION"], !updateVersion.isEmpty {
            model.applyDebugUpdatePreview(
                version: updateVersion,
                openSheet: env["AA_DEBUG_OPEN_UPDATE_SHEET"] == "1"
            )
        }
        if let devSettingsSpec = env["AA_DEBUG_OPEN_DEVICE_SETTINGS"], !devSettingsSpec.isEmpty {
            let parts = devSettingsSpec.split(separator: ":", maxSplits: 1).map(String.init)
            let section = parts.count > 1 ? DeviceSettingsSection(rawValue: parts[1]) : nil
            model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: parts[0], initialSection: section)
        }
        if let pairID = env["AA_DEBUG_OPEN_PAIRING"], !pairID.isEmpty {
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(600))
                if let dev = model.devices.first(where: { $0.id == pairID }) {
                    model.pairingDeviceTarget = dev
                }
            }
        }
    }

    private static func scheduleSampleNotificationIfRequested() {
        guard let sample = env["AA_DEBUG_POST_SAMPLE_NOTIFICATION"], !sample.isEmpty else { return }
        let style: NotificationDecorationStyle = env["AA_DEBUG_NOTIFICATION_STYLE"] == "attachment"
            ? .attachmentThumbnail
            : (env["AA_DEBUG_NOTIFICATION_STYLE"] == "communication" ? .communicationIntent : .automatic)
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(900))
            if sample == "encrypted" {
                try? await LocalNotificationDispatcher.postSessionAlert(
                    title: "Agents Anywhere",
                    body: "加密设备有新动态，请打开应用查看。",
                    deviceID: "dev_e2ee_studio",
                    sessionID: nil,
                    eventType: "approval",
                    encryptedDevice: true,
                    agentID: "claude",
                    deviceColor: "violet",
                    soundEnabled: false,
                    forceForegroundBanner: true,
                    style: style
                )
            } else {
                // Format: `<agent>:<color>:<title>:<body>` or default `claude:emerald`
                let parts = sample.split(separator: ":", maxSplits: 3).map(String.init)
                let agent = parts.count >= 1 ? parts[0] : "claude"
                let color = parts.count >= 2 ? parts[1] : "emerald"
                let title = parts.count >= 3 ? parts[2] : "回复已完成"
                let body = parts.count >= 4 ? parts[3] : "\(SessionAgentIcon.displayName(for: agent)) · Mac Studio"
                try? await LocalNotificationDispatcher.postSessionAlert(
                    title: title,
                    body: body,
                    deviceID: "dev_mac_studio",
                    sessionID: "\(agent):sess_demo",
                    eventType: "activity",
                    encryptedDevice: false,
                    agentID: agent,
                    deviceColor: color,
                    soundEnabled: false,
                    forceForegroundBanner: true,
                    style: style
                )
            }
        }
    }
}

@MainActor
extension AppModel {
    /// Seeds in-memory-only (never written to Keychain/disk) sample LAN or cloud-account 1-hop relay
    /// devices for visual Simulator QA (`AA_DEBUG_LAN_PREVIEW=...`).
    func seedDebugLanPreviewData(mode: String) {
        if mode == "cloud_relay_sidebar"
            || mode == "cloud_relay_device"
            || mode == "cloud_relay_settings"
            || mode == "cloud_relay_host_lan_settings" {
            applyDebugLifecyclePreview(scopeLabel: "cloud:debug-preview")
            kernel.workspaceSyncEngine.setDevicesLoaded(true, error: nil)
            applyWorkspaceSyncSnapshot(kernel.workspaceSyncEngine.snapshot)
            let nowISO = clockService.nowISO8601()
            let cloudHost = ListDevicesResponseDeviceRecord(
                id: "cloud-debug-mac-studio",
                name: "Mac Studio（办公室）",
                color: "emerald",
                platform: "macos",
                connectorVersion: "3.0.0-beta.8",
                modeHint: "normal",
                presence: "online",
                createdAt: nowISO,
                lastSeenAt: nowISO,
                ownership: "owned"
            )
            let cloudRelayedPeer = LanRelayedDeviceMeta(
                peerDeviceID: "cloud-relay-gpu-4090",
                name: "GPU Server 4090",
                color: "violet",
                platform: "linux",
                status: "online",
                relayHostDeviceID: cloudHost.id,
                relayHostName: cloudHost.name,
                activeEndpoint: "10.0.4.18:17420",
                activeEndpointKind: "lan",
                viaCloud: true,
                allowRelay: true
            )
            let offlineRelayedPeer = LanRelayedDeviceMeta(
                peerDeviceID: "cloud-relay-nas-box",
                name: "机房 NAS 节点",
                color: "blue",
                platform: "linux",
                status: "offline",
                relayHostDeviceID: cloudHost.id,
                relayHostName: cloudHost.name,
                activeEndpoint: "10.0.4.22:17420",
                activeEndpointKind: "lan",
                viaCloud: true,
                allowRelay: true
            )
            _ = kernel.lanTopology.applyPreviewSnapshot(
                modeOverride: .signedIn,
                cloudDevices: [cloudHost],
                lanDirectDevices: [],
                lanDirectPresence: [:],
                lanDirectStatus: [:],
                lanRelayedPeersByHost: [:],
                cloudRelayedPeersByHost: [cloudHost.id: [cloudRelayedPeer, offlineRelayedPeer]],
                lanRelayedPeers: [
                    cloudRelayedPeer.peerDeviceID: cloudRelayedPeer,
                    offlineRelayedPeer.peerDeviceID: offlineRelayedPeer,
                ]
            )
            if mode == "cloud_relay_device" {
                destination = .device(deviceID: cloudRelayedPeer.peerDeviceID)
            } else if mode == "cloud_relay_settings" {
                destination = .device(deviceID: cloudRelayedPeer.peerDeviceID)
                deviceSettingsTarget = DeviceSettingsRequest(
                    deviceID: cloudRelayedPeer.peerDeviceID,
                    initialSection: .general
                )
            }
            return
        }

        applyDebugLifecyclePreview(scopeLabel: "lan")
        kernel.workspaceSyncEngine.setDevicesLoaded(true, error: nil)
        applyWorkspaceSyncSnapshot(kernel.workspaceSyncEngine.snapshot)
        let directHost = LanDirectDeviceRecord(
            deviceID: "lan-debug-mac-studio",
            name: "Mac Studio（机房）",
            color: "emerald",
            platform: "darwin",
            e2ePublicKey: "hSDwCYkwp1R0i33ctD73Wg2_Og0mOBr066SpjqqbTmo",
            endpoints: [
                LanEndpointSpec(host: "192.168.10.42", port: 17420, kind: "lan"),
                LanEndpointSpec(host: "100.88.1.9", port: 17420, kind: "vpn"),
                LanEndpointSpec(host: "mac-studio.local", port: 17420, kind: "mdns"),
            ],
            lastGoodEndpoint: "192.168.10.42:17420",
            pinnedEndpoint: nil
        )
        let relayedPeer = LanRelayedDeviceMeta(
            peerDeviceID: "lan-debug-gpu-box",
            name: "GPU Server 4090",
            color: "violet",
            platform: "linux",
            status: "online",
            relayHostDeviceID: directHost.deviceID,
            relayHostName: directHost.name,
            activeEndpoint: "10.0.4.18:17420",
            activeEndpointKind: "lan"
        )
        let byHost: [String: [LanRelayedDeviceMeta]] = mode == "single_host_only" ? [:] : [directHost.deviceID: [relayedPeer]]
        let relayedMap: [String: LanRelayedDeviceMeta] = mode == "single_host_only" ? [:] : [relayedPeer.peerDeviceID: relayedPeer]
        _ = kernel.lanTopology.applyPreviewSnapshot(
            modeOverride: .lan,
            cloudDevices: [],
            lanDirectDevices: [directHost],
            lanDirectPresence: [directHost.deviceID: "online"],
            lanDirectStatus: [
                directHost.deviceID: LanDirectConnectionStatus(
                    activeEndpoint: "192.168.10.42:17420",
                    activeEndpointKind: "lan",
                    latencyMs: 3,
                    lastError: nil
                )
            ],
            lanRelayedPeersByHost: byHost,
            cloudRelayedPeersByHost: [:],
            lanRelayedPeers: relayedMap
        )
        if mode == "device_direct" {
            destination = .device(deviceID: directHost.deviceID)
        } else if mode == "device_relay" {
            destination = .device(deviceID: relayedPeer.peerDeviceID)
        }
    }
}
#endif
