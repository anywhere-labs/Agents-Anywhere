// Native LAN & 1-Hop Jump Relay settings views for `DeviceSettingsSheet`:
//   - `LanDeviceGeneralView`: Name/color editing, connection status & disconnect (direct LAN) or jump-host overview (relayed)
//   - `LanRelayedConnectionSettingsView`: Explicit "经由 <跳板设备名> 中转" chain view, jump-host status & navigation

import AAClientCore
import SwiftUI
import UIKit

// MARK: - General Section for LAN Devices (`设备设置 › 通用`)

struct LanDeviceGeneralView: View {
    @Bindable var model: AppModel
    let deviceID: String
    let onRemoved: () -> Void
    var onOpenHostLanSettings: ((String) -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var nameDraft = ""
    @State private var isSavingName = false
    @State private var confirmsRemove = false

    private var connectionKind: DeviceConnectionKind {
        model.deviceConnectionKind(deviceID)
    }

    private var device: ListDevicesResponseDeviceRecord? {
        model.devices.first(where: { $0.id == deviceID })
    }

    private var deviceName: String {
        model.resolveDeviceDisplayName(deviceID: deviceID)
    }

    private var activeSwatch: DevicePalette.Swatch {
        DevicePalette.resolve(deviceID: deviceID, customColorID: device?.color)
    }

    private static let swatchColumns = Array(repeating: GridItem(.flexible(), spacing: 10), count: 8)

    var body: some View {
        WebAlignedList {
            switch connectionKind {
            case .lanDirect(let record, let status, let isOnline):
                Section("名称与标识色") {
                    HStack(spacing: 10) {
                        TextField("设备名称", text: $nameDraft)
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
                                    Text("保存")
                                        .font(.subheadline.weight(.semibold))
                                }
                            }
                            .disabled(isSavingName)
                        }
                    }

                    colorPickerRow(canEdit: isOnline)
                }

                Section("连接信息") {
                    LabeledContent("状态", value: isOnline ? "在线" : "离线")
                    LabeledContent("连接方式", value: "本地直连 · 端到端加密")
                    if let active = status.activeEndpoint ?? record.lastGoodEndpoint {
                        LabeledContent("当前地址", value: active)
                    }
                    if !record.platform.isEmpty {
                        LabeledContent("平台", value: Self.formatPlatform(record.platform))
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
                            Text("断开连接")
                                .font(.body)
                                .foregroundStyle(.red)
                        }
                        .padding(.vertical, 2)
                    }
                } footer: {
                    Text("将断开与这台电脑的局域网加密连接并清除本地连接状态，随后返回登录页。不会删除电脑上的项目和对话。")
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
                                Text("经由「\(meta.relayHostName)」中转连接")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                Text(
                                    meta.viaCloud
                                        ? "此设备由「\(meta.relayHostName)」本地直连并提供账号中转访问，其远程访问开关在「\(meta.relayHostName)」的本地直连设置中管理。"
                                        : "此设备由「\(meta.relayHostName)」本地直连并提供单跳局域网中转，无需在本机二次配对。"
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
                                    Text("前往「\(meta.relayHostName)」的本地直连设置")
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
                            Text("设备名称")
                                .font(.body)
                            Text("经由 \(meta.relayHostName) 中转")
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

                Section("连接信息") {
                    LabeledContent("状态", value: peerOnline ? "在线" : "离线")
                    LabeledContent("连接方式", value: meta.viaCloud ? "云端账号中转（1 跳）" : "局域网中转（1 跳）")
                    LabeledContent("中转主机", value: meta.relayHostName)
                    if !meta.platform.isEmpty && meta.platform != "unknown" {
                        LabeledContent("平台", value: Self.formatPlatform(meta.platform))
                    }
                }

            case .cloud:
                EmptyView()
            }
        }
        .onAppear {
            nameDraft = deviceName
        }
        .alert("断开与「\(deviceName)」的连接？", isPresented: $confirmsRemove) {
            Button("取消", role: .cancel) {}
            Button("断开连接", role: .destructive) {
                Task {
                    await model.disconnectLanPrimaryHost()
                    onRemoved()
                }
            }
        } message: {
            Text("将断开与这台电脑的局域网加密连接并清除本地连接状态，随后返回登录页。不会删除电脑上的项目和对话。")
        }
    }

    @ViewBuilder
    private func colorPickerRow(canEdit: Bool) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                Text("设备标识色")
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
                        Task { try? await model.setDeviceColor(deviceID: deviceID, color: swatch.id) }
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
                Button("恢复默认颜色") {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { try? await model.setDeviceColor(deviceID: deviceID, color: nil) }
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
                try await model.renameDevice(deviceID: deviceID, name: trimmed)
                model.showToast("设备名称已更新。", tone: "success")
            } catch {
                model.showToast(error.localizedDescription, tone: "error")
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
    @Bindable var model: AppModel
    let deviceID: String
    let onOpenJumpHost: (String) -> Void
    var onOpenHostLanSettings: ((String) -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @State private var isRefreshing = false

    private var relayedState: (meta: LanRelayedDeviceMeta, isHostOnline: Bool)? {
        if case .lanRelayed(let meta, let isHostOnline) = model.deviceConnectionKind(deviceID) {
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
                                Text("经由「\(meta.relayHostName)」中转连接")
                                    .font(.headline)
                                Text(
                                    peerOnline
                                        ? (meta.viaCloud ? "通过账号单跳中转连接正常" : "单跳局域网加密连接正常")
                                        : (hostOnline ? "目标设备当前离线" : "中转主机当前离线")
                                )
                                .font(.footnote)
                                .foregroundStyle(peerOnline ? Color.secondary : Color.orange)
                            }
                        }

                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 5) {
                                chainNode("本机", active: true)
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
                                    chainNode("本机", active: true)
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
                    Text("中转路径")
                }

                if !hostOnline {
                    Section {
                        HStack(alignment: .top, spacing: 10) {
                            AppSymbol("exclamationmark.triangle", size: 16)
                                .foregroundStyle(.orange)
                                .padding(.top, 1)
                            Text("中转主机「\(meta.relayHostName)」当前离线，无法转发到这台设备。请检查中转主机的网络连接后重试。")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 2)
                    }
                }

                Section("链路状态") {
                    LabeledContent("中转主机", value: meta.relayHostName)
                    LabeledContent("中转方式", value: meta.viaCloud ? "云端账号中转" : "局域网中转")
                    LabeledContent("主机状态", value: hostOnline ? "在线" : "离线")
                    LabeledContent("目标状态", value: peerOnline ? "在线" : "离线")
                    if let activeEndpoint = meta.activeEndpoint, !activeEndpoint.isEmpty {
                        LabeledContent("直连地址", value: activeEndpoint)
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
                                Text("前往「\(meta.relayHostName)」的本地直连设置")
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
                            Text("打开中转主机「\(meta.relayHostName)」")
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
                            Text(isRefreshing ? "正在刷新链路…" : "刷新中转主机与链路状态")
                                .foregroundStyle(.primary)
                        }
                    }
                    .disabled(isRefreshing)
                } footer: {
                    Text("为避免回路和过多延迟，本地直连中转严格限制为单跳转发，仅展示中转主机开启远程访问的本地直连设备。")
                }
            } else {
                Section {
                    Text("未能读取这台设备的中转信息，中转主机可能已关闭远程访问或离线。")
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
                await model.refreshCloudRelayedPeers(hostDeviceID: meta.relayHostDeviceID)
            } else {
                await model.refreshLanDirectDevice(deviceID: meta.relayHostDeviceID)
            }
        }
    }
}
