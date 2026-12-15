// Native LAN & 1-Hop Jump Relay settings views for `DeviceSettingsSheet`:
//   - `LanDeviceGeneralView`: Name/color editing (direct LAN) or read-only jump-host overview (relayed)
//   - `LanDirectConnectionSettingsView`: Active LAN/VPN address, candidate endpoints, pinning, custom endpoints, remove
//   - `LanRelayedConnectionSettingsView`: Explicit "经由 <跳板设备名> 跳转" chain view, jump-host status & navigation

import AAClientCore
import CryptoKit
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
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top, spacing: 10) {
                            Image(systemName: meta.viaCloud ? "point.3.connected.trianglepath.dotted" : "wifi")
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(
                                    (isHostOnline && meta.status == "online")
                                        ? activeSwatch.color(for: colorScheme)
                                        : .secondary
                                )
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
                    LabeledContent("状态", value: (isHostOnline && meta.status == "online") ? "在线" : "离线")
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

// MARK: - Direct LAN Connection & Multi-Endpoint Management (`设备设置 › 内网连接`)

struct LanDirectConnectionSettingsView: View {
    @Bindable var model: AppModel
    let deviceID: String
    let onRemoved: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var customEndpointText = ""
    @State private var customEndpointError: String?
    @State private var isProbing = false
    @State private var confirmsRemove = false

    private var directState: (record: LanDirectDeviceRecord, status: LanDirectConnectionStatus, isOnline: Bool)? {
        if case .lanDirect(let record, let status, let isOnline) = model.deviceConnectionKind(deviceID) {
            return (record, status, isOnline)
        }
        return nil
    }

    private var deviceName: String {
        model.resolveDeviceDisplayName(deviceID: deviceID)
    }

    var body: some View {
        WebAlignedList {
            if let state = directState {
                let record = state.record
                let status = state.status
                let isOnline = state.isOnline

                Section {
                    HStack(spacing: 12) {
                        Image(systemName: "wifi")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(isOnline ? .green : .secondary)
                            .frame(width: 28)

                        VStack(alignment: .leading, spacing: 3) {
                            Text(isOnline ? "内网直连 · 端到端加密" : "当前未连通内网地址")
                                .font(.subheadline.weight(.semibold))
                            if let ep = status.activeEndpoint ?? record.lastGoodEndpoint {
                                HStack(spacing: 6) {
                                    Text(LanEndpointKind.from(status.activeEndpointKind).shortBadge)
                                        .font(.caption.weight(.medium))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                                    Text(ep)
                                        .font(.system(.caption, design: .monospaced))
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                    if let latency = status.latencyMs, isOnline {
                                        Text("· \(latency) ms")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            } else if let err = status.lastError, !err.isEmpty {
                                Text(err)
                                    .font(.caption)
                                    .foregroundStyle(.orange)
                            }
                        }

                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 4)

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        probeNow()
                    } label: {
                        HStack(spacing: 8) {
                            if isProbing {
                                WebSpinner(size: 14)
                            } else {
                                AppSymbol("arrow.clockwise", size: 15)
                            }
                            Text(isProbing ? "正在探测可用地址…" : "重新探测并连接")
                        }
                    }
                    .disabled(isProbing)
                } header: {
                    Text("连接状态")
                }

                Section {
                    if record.endpoints.isEmpty {
                        Text("暂无候选地址，请在下方添加电脑的内网或 VPN 地址。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(record.endpoints, id: \.self) { ep in
                            let key = LanCrypto.formatEndpointHostPort(host: ep.host, port: ep.port)
                            let isPinned = (record.pinnedEndpoint == key)
                            let isActive = (status.activeEndpoint == key)
                            HStack(spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(key)
                                            .font(.system(.subheadline, design: .monospaced))
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        if isActive && isOnline {
                                            Text("当前使用")
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(.green)
                                        }
                                    }
                                    let kindText = LanEndpointKind.from(ep.kind).displayTitle
                                    Text(isPinned ? "\(kindText) · 已固定此地址" : kindText)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 8)
                                Button(isPinned ? "取消固定" : "固定") {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    Task {
                                        await model.setLanPinnedEndpoint(deviceID: deviceID, endpointKey: isPinned ? nil : key)
                                    }
                                }
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(
                                    isPinned ? Color.primary.opacity(0.14) : AppTheme.secondaryFill(colorScheme),
                                    in: Capsule()
                                )
                                .buttonStyle(.plain)
                            }
                            .padding(.vertical, 2)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                if record.endpoints.count > 1 {
                                    Button(role: .destructive) {
                                        Task {
                                            await model.removeLanCustomEndpoint(deviceID: deviceID, endpointKey: key)
                                        }
                                    } label: {
                                        Label("删除", systemImage: "trash")
                                    }
                                }
                            }
                        }
                    }

                    if record.pinnedEndpoint != nil {
                        Button("恢复自动选择最快地址") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            Task { await model.setLanPinnedEndpoint(deviceID: deviceID, endpointKey: nil) }
                        }
                        .font(.subheadline)
                    }
                } header: {
                    Text("候选地址")
                } footer: {
                    Text("默认自动优先上次连通的地址，并在切换网络（Wi-Fi / Tailscale / ZeroTier 等）时自动并行探测备用地址。你也可以固定某条指定地址。")
                }

                Section {
                    HStack(spacing: 8) {
                        TextField("添加 IP 或域名（如 100.88.1.9:17420）", text: $customEndpointText)
                            .font(.system(.subheadline, design: .monospaced))
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .submitLabel(.done)
                            .onSubmit { addCustomEndpoint() }

                        Button("添加") {
                            addCustomEndpoint()
                        }
                        .font(.subheadline.weight(.semibold))
                        .disabled(customEndpointText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    if let customEndpointError {
                        Text(customEndpointError)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                } header: {
                    Text("添加备用地址")
                }

                Section("设备身份") {
                    LabeledContent("设备指纹", value: Self.fingerprint(for: record.e2ePublicKey))
                    LabeledContent("设备 ID", value: record.deviceID)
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
                    }
                }
            }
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

    private func probeNow() {
        guard !isProbing else { return }
        isProbing = true
        Task {
            defer { isProbing = false }
            await model.refreshLanDirectDevice(deviceID: deviceID)
            if model.lanDirectPresence[deviceID] == "online" {
                model.showToast("内网连接已恢复。", tone: "success")
            } else if let err = model.lanDirectStatus[deviceID]?.lastError {
                model.showToast(err, tone: "warning")
            }
        }
    }

    private func addCustomEndpoint() {
        let trimmed = customEndpointText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        Task {
            do {
                try await model.addLanCustomEndpoint(deviceID: deviceID, rawAddress: trimmed)
                customEndpointError = nil
                customEndpointText = ""
                probeNow()
            } catch {
                customEndpointError = error.localizedDescription
            }
        }
    }

    private static func fingerprint(for rawKey: String) -> String {
        let data = Base64URL.decode(rawKey) ?? Data(rawKey.utf8)
        let digest = SHA256.hash(data: data)
        return digest.prefix(8)
            .map { String(format: "%02X", $0) }
            .joined(separator: ":")
    }
}

// MARK: - 1-Hop Relayed Device Chain View (`设备设置 › 跳板链路`)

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

                Section {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack(spacing: 10) {
                            Image(systemName: meta.viaCloud ? "point.3.connected.trianglepath.dotted" : "wifi")
                                .font(.system(size: 19, weight: .semibold))
                                .foregroundStyle(peerOnline ? .green : .secondary)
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
