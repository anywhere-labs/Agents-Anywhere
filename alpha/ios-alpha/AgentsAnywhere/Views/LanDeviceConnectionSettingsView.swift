// Native LAN & 1-Hop Jump Relay settings views for `DeviceSettingsSheet`:
//   - `LanDeviceGeneralView`: Name/color editing, connection status & disconnect (direct LAN) or jump-host overview (relayed)
//   - `LanRelayedConnectionSettingsView`: Explicit "经由 <跳板设备名> 中转" chain view, jump-host status & navigation

import AAClientCore
import SwiftUI
import UIKit

private enum LanDeviceCopy {
    private static var isEnglish: Bool { LanEntryCopy.isEnglish }

    static var nameAndColorSection: String { isEnglish ? "Name & Color" : "名称与标识色" }
    static var deviceNameField: String { isEnglish ? "Device Name" : "设备名称" }
    static var save: String { isEnglish ? "Save" : "保存" }
    static var deviceColor: String { isEnglish ? "Device Color" : "设备标识色" }
    static var resetDefaultColor: String { isEnglish ? "Reset to Default Color" : "恢复默认颜色" }
    static var nameUpdatedToast: String { isEnglish ? "Device name updated." : "设备名称已更新。" }

    static var connectionInfoSection: String { isEnglish ? "Connection" : "连接信息" }
    static var statusLabel: String { isEnglish ? "Status" : "状态" }
    static var online: String { isEnglish ? "Online" : "在线" }
    static var offline: String { isEnglish ? "Offline" : "离线" }
    static var connectionTypeLabel: String { isEnglish ? "Connection Type" : "连接方式" }
    static var localDirectEncrypted: String { isEnglish ? "Local Direct · End-to-End Encrypted" : "本地直连 · 端到端加密" }
    static var currentAddressLabel: String { isEnglish ? "Current Address" : "当前地址" }
    static var platformLabel: String { isEnglish ? "Platform" : "平台" }

    static var disconnect: String { isEnglish ? "Disconnect" : "断开连接" }
    static var disconnectFooter: String {
        isEnglish
            ? "Disconnects this computer's encrypted local connection and returns to the sign-in screen. Projects and conversations on the computer aren't affected."
            : "将断开与这台电脑的局域网加密连接并清除本地连接状态，随后返回登录页。不会删除电脑上的项目和对话。"
    }
    static func disconnectAlertTitle(_ name: String) -> String {
        isEnglish ? "Disconnect from \"\(name)\"?" : "断开与「\(name)」的连接？"
    }
    static var cancel: String { isEnglish ? "Cancel" : "取消" }

    // Relayed device
    static func relayedViaTitle(_ host: String) -> String {
        isEnglish ? "Relayed via \"\(host)\"" : "经由「\(host)」中转连接"
    }
    static func relayedViaCloudDesc(_ host: String) -> String {
        isEnglish
            ? "Connected through \"\(host)\" over your account. Manage its remote access switch in \"\(host)\"'s Local Direct settings."
            : "此设备由「\(host)」本地直连并提供账号中转访问，其远程访问开关在「\(host)」的本地直连设置中管理。"
    }
    static func relayedViaLanDesc(_ host: String) -> String {
        isEnglish
            ? "Connected through \"\(host)\" over a local relay, with no extra pairing needed on this phone."
            : "此设备由「\(host)」本地直连并提供局域网中转，无需在本机二次配对。"
    }
    static func openHostLanSettings(_ host: String) -> String {
        isEnglish ? "Open Local Direct Settings on \"\(host)\"" : "前往「\(host)」的本地直连设置"
    }
    static func viaHostSubtitle(_ host: String) -> String {
        isEnglish ? "Via \(host)" : "经由 \(host) 中转"
    }
    static var cloudRelayOneHop: String { isEnglish ? "Account Relay" : "云端账号中转" }
    static var lanRelayOneHop: String { isEnglish ? "Local Relay" : "局域网中转" }
    static var relayHostLabel: String { isEnglish ? "Relay Host" : "中转主机" }

    // Relay chain detail view
    static var relayPathHeader: String { isEnglish ? "Relay Path" : "中转路径" }
    static var thisDevice: String { isEnglish ? "This Device" : "本机" }
    static var cloudRelayHealthy: String { isEnglish ? "Account relay is active" : "通过账号中转连接正常" }
    static var lanRelayHealthy: String { isEnglish ? "Encrypted local relay is active" : "局域网加密中转连接正常" }
    static var targetOffline: String { isEnglish ? "Target device is offline" : "目标设备当前离线" }
    static var hostOffline: String { isEnglish ? "Relay host is offline" : "中转主机当前离线" }
    static func hostOfflineBanner(_ host: String) -> String {
        isEnglish
            ? "\"\(host)\" is offline and can't relay traffic to this device. Check the host's network connection and try again."
            : "中转主机「\(host)」当前离线，无法转发到这台设备。请检查中转主机的网络连接后重试。"
    }
    static var linkStatusSection: String { isEnglish ? "Link Status" : "链路状态" }
    static var relayModeLabel: String { isEnglish ? "Relay Mode" : "中转方式" }
    static var cloudRelayShort: String { isEnglish ? "Account Relay" : "云端账号中转" }
    static var lanRelayShort: String { isEnglish ? "Local Relay" : "局域网中转" }
    static var hostStatusLabel: String { isEnglish ? "Host Status" : "主机状态" }
    static var targetStatusLabel: String { isEnglish ? "Target Status" : "目标状态" }
    static var directAddressLabel: String { isEnglish ? "Direct Address" : "直连地址" }
    static func openRelayHost(_ host: String) -> String {
        isEnglish ? "Open \"\(host)\"" : "打开中转主机「\(host)」"
    }
    static var refreshingLink: String { isEnglish ? "Refreshing link status…" : "正在刷新链路…" }
    static var refreshLink: String { isEnglish ? "Refresh Host & Link Status" : "刷新中转主机与链路状态" }
    static var oneHopFooter: String {
        isEnglish
            ? "Only local devices directly connected to the relay host with remote access turned on are shown here."
            : "仅展示中转主机开启远程访问的本地直连设备，避免多层转发带来额外延迟。"
    }
    static var relayUnavailable: String {
        isEnglish
            ? "Couldn't load relay details. The relay host may be offline or have remote access turned off."
            : "未能读取这台设备的中转信息，中转主机可能已关闭远程访问或离线。"
    }
}

// MARK: - General Section for LAN Devices (`设备设置 › 通用`)

struct LanDeviceGeneralView: View {
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(NavigationStore.self) private var navigation
    let deviceID: String
    let onRemoved: () -> Void
    var onOpenHostLanSettings: ((String) -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var nameDraft = ""
    @State private var isSavingName = false
    @State private var confirmsRemove = false

    private var connectionKind: DeviceConnectionKind {
        workspace.deviceConnectionKind(deviceID)
    }

    private var device: ListDevicesResponseDeviceRecord? {
        workspace.devices.first(where: { $0.id == deviceID })
    }

    private var deviceName: String {
        workspace.resolveDeviceDisplayName(deviceID: deviceID)
    }

    private var activeSwatch: DevicePalette.Swatch {
        DevicePalette.resolve(deviceID: deviceID, customColorID: device?.color)
    }

    private static let swatchColumns = Array(repeating: GridItem(.flexible(), spacing: 10), count: 8)

    var body: some View {
        WebAlignedList {
            switch connectionKind {
            case .lanDirect(let record, let status, let isOnline):
                Section(LanDeviceCopy.nameAndColorSection) {
                    HStack(spacing: 10) {
                        TextField(LanDeviceCopy.deviceNameField, text: $nameDraft)
                            .submitLabel(.done)
                            .onSubmit { saveDeviceName() }
                        if nameDraft.trimmingCharacters(in: .whitespacesAndNewlines) != deviceName,
                           !nameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Button {
                                saveDeviceName()
                            } label: {
                                if isSavingName {
                                    WebSpinner(size: 14)
                                } else {
                                    Text(LanDeviceCopy.save)
                                        .font(.subheadline.weight(.semibold))
                                }
                            }
                            .disabled(isSavingName)
                        }
                    }

                    colorPickerRow(canEdit: isOnline)
                }

                Section(LanDeviceCopy.connectionInfoSection) {
                    LabeledContent(LanDeviceCopy.statusLabel, value: isOnline ? LanDeviceCopy.online : LanDeviceCopy.offline)
                    LabeledContent(LanDeviceCopy.connectionTypeLabel, value: LanDeviceCopy.localDirectEncrypted)
                    if let active = status.activeEndpoint ?? record.lastGoodEndpoint {
                        LabeledContent(LanDeviceCopy.currentAddressLabel, value: active)
                    }
                    if !record.platform.isEmpty {
                        LabeledContent(LanDeviceCopy.platformLabel, value: Self.formatPlatform(record.platform))
                    }
                }

                Section {
                    Button(role: .destructive) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        confirmsRemove = true
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "wifi.slash")
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(.red)
                                .frame(width: 22, alignment: .center)
                            Text(LanDeviceCopy.disconnect)
                                .font(.body)
                                .foregroundStyle(.red)
                        }
                        .padding(.vertical, 2)
                    }
                } footer: {
                    Text(LanDeviceCopy.disconnectFooter)
                }

            case .lanRelayed(let meta, let isHostOnline):
                let peerOnline = isHostOnline && (meta.status == "online")
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top, spacing: 10) {
                            ZStack(alignment: .bottomTrailing) {
                                Image(systemName: meta.viaCloud ? "point.3.connected.trianglepath.dotted" : "wifi")
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(peerOnline ? .primary : .secondary)
                                Circle()
                                    .fill(peerOnline ? activeSwatch.color(for: colorScheme) : Color.secondary.opacity(0.45))
                                    .frame(width: 6.5, height: 6.5)
                                    .overlay(
                                        Circle().stroke(AppTheme.cardFill(colorScheme), lineWidth: 1.2)
                                    )
                                    .offset(x: 2, y: 1.5)
                            }
                            .frame(width: 20, height: 20)
                            .padding(.top, 2)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(LanDeviceCopy.relayedViaTitle(meta.relayHostName))
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                Text(
                                    meta.viaCloud
                                        ? LanDeviceCopy.relayedViaCloudDesc(meta.relayHostName)
                                        : LanDeviceCopy.relayedViaLanDesc(meta.relayHostName)
                                )
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                            }
                        }

                        if meta.viaCloud, let onOpenHostLanSettings {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                onOpenHostLanSettings(meta.relayHostDeviceID)
                            } label: {
                                HStack(spacing: 6) {
                                    Text(LanDeviceCopy.openHostLanSettings(meta.relayHostName))
                                        .font(.subheadline.weight(.medium))
                                        .multilineTextAlignment(.leading)
                                        .lineLimit(2)
                                        .fixedSize(horizontal: false, vertical: true)
                                    Spacer(minLength: 4)
                                    AppSymbol("chevron.right", size: 13)
                                        .foregroundStyle(.secondary)
                                }
                                .foregroundStyle(.primary)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background(AppTheme.secondaryFill(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.vertical, 4)
                }

                Section {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(LanDeviceCopy.deviceNameField)
                                .font(.body)
                            Text(LanDeviceCopy.viaHostSubtitle(meta.relayHostName))
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 8)
                        Text(deviceName)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .padding(.vertical, 2)
                }

                Section(LanDeviceCopy.connectionInfoSection) {
                    LabeledContent(LanDeviceCopy.statusLabel, value: peerOnline ? LanDeviceCopy.online : LanDeviceCopy.offline)
                    LabeledContent(
                        LanDeviceCopy.connectionTypeLabel,
                        value: meta.viaCloud ? LanDeviceCopy.cloudRelayOneHop : LanDeviceCopy.lanRelayOneHop
                    )
                    LabeledContent(LanDeviceCopy.relayHostLabel, value: meta.relayHostName)
                    if !meta.platform.isEmpty && meta.platform != "unknown" {
                        LabeledContent(LanDeviceCopy.platformLabel, value: Self.formatPlatform(meta.platform))
                    }
                }

            case .cloud:
                EmptyView()
            }
        }
        .onAppear {
            nameDraft = deviceName
        }
        .alert(LanDeviceCopy.disconnectAlertTitle(deviceName), isPresented: $confirmsRemove) {
            Button(LanDeviceCopy.cancel, role: .cancel) {}
            Button(LanDeviceCopy.disconnect, role: .destructive) {
                Task {
                    await workspace.disconnectLanPrimaryHost()
                    onRemoved()
                }
            }
        } message: {
            Text(LanDeviceCopy.disconnectFooter)
        }
    }

    @ViewBuilder
    private func colorPickerRow(canEdit: Bool) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                Text(LanDeviceCopy.deviceColor)
                    .font(.body)
                Spacer(minLength: 8)
                Text(activeSwatch.label)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            LazyVGrid(columns: Self.swatchColumns, spacing: 10) {
                ForEach(DevicePalette.all) { swatch in
                    let selected = swatch.id == activeSwatch.id
                    Button {
                        guard canEdit else { return }
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task { try? await workspace.setDeviceColor(deviceID: deviceID, color: swatch.id) }
                    } label: {
                        ZStack {
                            Circle()
                                .fill(swatch.color(for: colorScheme))
                                .frame(width: 26, height: 26)
                            if selected {
                                Circle()
                                    .strokeBorder(AppTheme.primaryText(colorScheme), lineWidth: 2)
                                    .frame(width: 32, height: 32)
                                Image(systemName: "checkmark")
                                    .font(.system(size: 11, weight: .bold))
                                    .foregroundStyle(.white)
                            }
                        }
                        .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                    .disabled(!canEdit)
                    .opacity(canEdit ? 1 : 0.45)
                }
            }

            if device?.color != nil && canEdit {
                Button(LanDeviceCopy.resetDefaultColor) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { try? await workspace.setDeviceColor(deviceID: deviceID, color: nil) }
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(.secondary)
                .buttonStyle(.plain)
            }
        }
        .padding(.vertical, 4)
    }

    private func saveDeviceName() {
        let trimmed = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != deviceName, !isSavingName else { return }
        isSavingName = true
        Task {
            defer { isSavingName = false }
            do {
                try await workspace.renameDevice(deviceID: deviceID, name: trimmed)
                navigation.showToast(LanDeviceCopy.nameUpdatedToast, tone: "success")
            } catch {
                navigation.showToast(error.localizedDescription, tone: "error")
            }
        }
    }

    private static func formatPlatform(_ raw: String) -> String {
        switch raw.lowercased() {
        case "macos", "darwin": return "macOS"
        case "windows", "win32": return "Windows"
        case "linux": return "Linux"
        default: return raw
        }
    }
}

// MARK: - 1-Hop Relayed Device Chain View (`设备设置 › 中转链路`)

struct LanRelayedConnectionSettingsView: View {
    @Environment(WorkspaceStore.self) private var workspace
    let deviceID: String
    let onOpenJumpHost: (String) -> Void
    var onOpenHostLanSettings: ((String) -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var isRefreshing = false

    private var relayedState: (meta: LanRelayedDeviceMeta, isHostOnline: Bool)? {
        if case .lanRelayed(let meta, let isHostOnline) = workspace.deviceConnectionKind(deviceID) {
            return (meta, isHostOnline)
        }
        return nil
    }

    var body: some View {
        WebAlignedList {
            if let state = relayedState {
                let meta = state.meta
                let hostOnline = state.isHostOnline
                let peerOnline = hostOnline && (meta.status == "online")
                let swatchColor = DevicePalette.resolve(deviceID: deviceID, customColorID: meta.color).color(for: colorScheme)

                Section {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 10) {
                            ZStack(alignment: .bottomTrailing) {
                                Image(systemName: meta.viaCloud ? "point.3.connected.trianglepath.dotted" : "wifi")
                                    .font(.system(size: 18, weight: .semibold))
                                    .foregroundStyle(peerOnline ? .primary : .secondary)
                                Circle()
                                    .fill(peerOnline ? swatchColor : Color.secondary.opacity(0.45))
                                    .frame(width: 7.5, height: 7.5)
                                    .overlay(
                                        Circle().stroke(AppTheme.cardFill(colorScheme), lineWidth: 1.4)
                                    )
                                    .offset(x: 2, y: 1.5)
                            }
                            .frame(width: 24, height: 24)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(LanDeviceCopy.relayedViaTitle(meta.relayHostName))
                                    .font(.headline)
                                Text(
                                    peerOnline
                                        ? (meta.viaCloud ? LanDeviceCopy.cloudRelayHealthy : LanDeviceCopy.lanRelayHealthy)
                                        : (hostOnline ? LanDeviceCopy.targetOffline : LanDeviceCopy.hostOffline)
                                )
                                .font(.footnote)
                                .foregroundStyle(peerOnline ? Color.secondary : Color.orange)
                            }
                        }

                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 5) {
                                chainNode(LanDeviceCopy.thisDevice, active: true)
                                Image(systemName: "arrow.left.arrow.right")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                chainNode(meta.relayHostName, active: hostOnline)
                                Image(systemName: "arrow.left.arrow.right")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                chainNode(meta.name, active: peerOnline)
                            }
                            VStack(alignment: .leading, spacing: 6) {
                                HStack(spacing: 5) {
                                    chainNode(LanDeviceCopy.thisDevice, active: true)
                                    Image(systemName: "arrow.left.arrow.right")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                    chainNode(meta.relayHostName, active: hostOnline)
                                }
                                HStack(spacing: 5) {
                                    Image(systemName: "arrow.turn.down.right")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .padding(.leading, 8)
                                    chainNode(meta.name, active: peerOnline)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.vertical, 6)
                } header: {
                    Text(LanDeviceCopy.relayPathHeader)
                }

                if !hostOnline {
                    Section {
                        HStack(alignment: .top, spacing: 10) {
                            AppSymbol("exclamationmark.triangle", size: 16)
                                .foregroundStyle(.orange)
                                .padding(.top, 1)
                            Text(LanDeviceCopy.hostOfflineBanner(meta.relayHostName))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 2)
                    }
                }

                Section(LanDeviceCopy.linkStatusSection) {
                    LabeledContent(LanDeviceCopy.relayHostLabel, value: meta.relayHostName)
                    LabeledContent(LanDeviceCopy.relayModeLabel, value: meta.viaCloud ? LanDeviceCopy.cloudRelayShort : LanDeviceCopy.lanRelayShort)
                    LabeledContent(LanDeviceCopy.hostStatusLabel, value: hostOnline ? LanDeviceCopy.online : LanDeviceCopy.offline)
                    LabeledContent(LanDeviceCopy.targetStatusLabel, value: peerOnline ? LanDeviceCopy.online : LanDeviceCopy.offline)
                    if let activeEndpoint = meta.activeEndpoint, !activeEndpoint.isEmpty {
                        LabeledContent(LanDeviceCopy.directAddressLabel, value: activeEndpoint)
                    }
                }

                Section {
                    if meta.viaCloud, let onOpenHostLanSettings {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            onOpenHostLanSettings(meta.relayHostDeviceID)
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "wifi")
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(.secondary)
                                    .frame(width: 22)
                                Text(LanDeviceCopy.openHostLanSettings(meta.relayHostName))
                                    .foregroundStyle(.primary)
                            }
                        }
                    }

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onOpenJumpHost(meta.relayHostDeviceID)
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: meta.viaCloud ? "desktopcomputer" : "wifi")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(.secondary)
                                .frame(width: 22)
                            Text(LanDeviceCopy.openRelayHost(meta.relayHostName))
                                .foregroundStyle(.primary)
                        }
                    }

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        refreshRelayHost(meta: meta)
                    } label: {
                        HStack(spacing: 10) {
                            if isRefreshing {
                                WebSpinner(size: 14)
                                    .frame(width: 22)
                            } else {
                                AppSymbol("arrow.clockwise", size: 15)
                                    .foregroundStyle(.secondary)
                                    .frame(width: 22)
                            }
                            Text(isRefreshing ? LanDeviceCopy.refreshingLink : LanDeviceCopy.refreshLink)
                                .foregroundStyle(.primary)
                        }
                    }
                    .disabled(isRefreshing)
                } footer: {
                    Text(LanDeviceCopy.oneHopFooter)
                }
            } else {
                Section {
                    Text(LanDeviceCopy.relayUnavailable)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private func chainNode(_ title: String, active: Bool) -> some View {
        HStack(spacing: 4) {
            Circle()
                .fill(active ? Color.green : Color.secondary.opacity(0.45))
                .frame(width: 6, height: 6)
            Text(title)
                .font(.caption.weight(.medium))
                .lineLimit(1)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 5)
        .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
    }

    private func refreshRelayHost(meta: LanRelayedDeviceMeta) {
        guard !isRefreshing else { return }
        isRefreshing = true
        Task {
            defer { isRefreshing = false }
            if meta.viaCloud {
                await workspace.refreshCloudRelayedPeers(hostDeviceID: meta.relayHostDeviceID)
            } else {
                await workspace.refreshLanDirectDevice(deviceID: meta.relayHostDeviceID)
            }
        }
    }
}
