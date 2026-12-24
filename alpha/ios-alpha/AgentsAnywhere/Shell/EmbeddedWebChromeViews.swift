// Native SwiftUI chrome views hosted by `EmbeddedWebPageViewController` (recovery banners, top wordmark, account avatar).

import AAClientCore
import SwiftUI
import UIKit

struct DeviceRecoveryBannerOverlay: View {
    @Bindable var appModel: AppModel
    let deviceID: String
    let onRegionsChanged: ([CGRect]) -> Void

    @Environment(\.colorScheme) private var colorScheme

    private var device: ListDevicesResponseDeviceRecord? {
        appModel.devices.first(where: { $0.id == deviceID })
    }

    private var connectionKind: DeviceConnectionKind {
        appModel.deviceConnectionKind(deviceID)
    }

    private var isDowngraded: Bool {
        device.map { appModel.isDeviceDowngraded($0) } ?? false
    }

    private var isUnpairedEncrypted: Bool {
        guard let dev = device, !connectionKind.isLan else { return false }
        return dev.modeHint == "encrypted" && !appModel.isDevicePaired(dev.id)
    }

    private var deviceColor: Color {
        DevicePalette.resolve(deviceID: deviceID, customColorID: device?.color).color(for: colorScheme)
    }

    var body: some View {
        ZStack {
            switch connectionKind {
            case .lanDirect(let record, let status, let isOnline):
                if !isOnline {
                    HStack(spacing: 8) {
                        Image(systemName: "wifi.slash")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(Color.secondary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("本地直连 · 当前离线")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if let ep = status.activeEndpoint ?? record.lastGoodEndpoint {
                                Text("上次连接 \(ep)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        Spacer(minLength: 4)
                        Button("重试") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            Task { await appModel.refreshLanDirectDevice(deviceID: deviceID) }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                        .buttonStyle(.plain)
                        Button("断开") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            appModel.deviceSettingsTarget = DeviceSettingsRequest(
                                deviceID: deviceID,
                                initialSection: .general
                            )
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 16)
                }

            case .lanRelayed(let meta, let isHostOnline):
                let peerOnline = isHostOnline && (meta.status == "online")
                if !peerOnline {
                    HStack(spacing: 8) {
                        Image(systemName: meta.viaCloud ? "point.3.connected.trianglepath.dotted" : "wifi.slash")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(isHostOnline ? Color.secondary : Color.orange)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("经由「\(meta.relayHostName)」中转连接")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Text(!isHostOnline ? "中转主机当前离线" : "目标设备当前离线")
                                .font(.caption2)
                                .foregroundStyle(isHostOnline ? Color.secondary : Color.orange)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        if meta.viaCloud {
                            Button("本地直连设置") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                appModel.deviceSettingsTarget = DeviceSettingsRequest(
                                    deviceID: meta.relayHostDeviceID,
                                    initialSection: .lan
                                )
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .buttonStyle(.plain)
                        } else {
                            Button("链路详情") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                appModel.deviceSettingsTarget = DeviceSettingsRequest(
                                    deviceID: deviceID,
                                    initialSection: .lanRelay
                                )
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 16)
                }

            case .cloud:
                if isDowngraded {
                    HStack(spacing: 8) {
                        AppSymbol("exclamationmark.shield", size: 15)
                            .foregroundStyle(.orange)
                        Text("已切回标准保护并拦截")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Button("以标准保护重新连接") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            appModel.requestNormalModeFallbackPrompt(deviceID: deviceID)
                        }
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.orange)
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 18)
                } else if isUnpairedEncrypted, let dev = device {
                    HStack(spacing: 8) {
                        AppSymbol("lock", size: 14)
                            .foregroundStyle(.secondary)
                        Text("端到端加密设备未配对")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if dev.presence == "online" {
                            Button("核对安全码并连接") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                appModel.pairingDeviceTarget = dev
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.primary)
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 18)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .coordinateSpace(.named(ChromeRegion.space))
        .onPreferenceChange(ChromeRegion.Key.self) { map in
            onRegionsChanged(Array(map.values))
        }
    }
}

struct NewSessionTopWordmarkView: View {
    var body: some View {
        AAWordmark(fontSize: 24)
            .foregroundStyle(.primary)
            .padding(.leading, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
            .accessibilityLabel("Agents Anywhere")
    }
}

struct HomeAccountAvatarView: View {
    @Bindable var model: AppModel
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if model.isLanOnlyMode {
            AppSymbol("gearshape", size: 17)
                .foregroundStyle(AppTheme.primaryText(colorScheme))
                .frame(width: 32, height: 32)
        } else {
            AccountAvatarView(
                displayName: model.currentUser?.label ?? "?",
                avatarURL: model.currentUserAvatarURL,
                size: 32
            )
        }
    }
}
