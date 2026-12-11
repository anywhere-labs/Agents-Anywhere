// 100% Native SwiftUI Device Settings Sheet (`DeviceSettingsSheet`):
// Opened from the Device WebView's gear / E2EE lock badge (`nav.open_device_settings`) or device context menu.
// Covers General (name, 8-color swatch picker, default workspace directory, idle sleep, session sort mode),
// External Tool Control status, Protection Level & Authorized Devices (`listPairedClients` / `revokePairedClient`
// / SAS pairing / local trust removal), Hardware details, and Removing the device from the account.

import AAClientCore
import CryptoKit
import SwiftUI
import UIKit

enum DeviceSettingsSection: String, CaseIterable, Identifiable {
    case general
    case permissions
    case encryption

    var id: String { rawValue }
}

struct DeviceSettingsRequest: Identifiable, Hashable {
    var id: String { "\(deviceID):\(initialSection.rawValue)" }
    let deviceID: String
    var initialSection: DeviceSettingsSection = .general
}

struct DeviceSettingsSheet: View {
    @Bindable var model: AppModel
    let request: DeviceSettingsRequest

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var deviceInfo: DeviceInfo?
    @State private var isLoadingInfo = false
    @State private var loadError: String?

    @State private var draftName: String = ""
    @State private var selectedColorID: String = ""
    @State private var defaultCwd: String = ""
    @State private var idleSleepChoice: Int = 0 // 0 represents "never" (`nil` / 0)
    @State private var sortModeChoice: String = "recent"

    @State private var pairedClients: [PairedClientInfo] = []
    @State private var isLoadingClients = false
    @State private var revokingClient: PairedClientInfo?

    @State private var showsDirectoryPicker = false
    @State private var showsSecurityFingerprint = false
    @State private var confirmsUnpinTrust = false
    @State private var confirmsRemoveDevice = false
    @State private var isSavingName = false
    @State private var statusBanner: String?

    private static let idleSleepOptions: [(seconds: Int, label: String)] = [
        (900, "15 分钟"),
        (1800, "30 分钟"),
        (3600, "1 小时"),
        (7200, "2 小时"),
        (0, "从不"),
    ]

    private var device: ListDevicesResponseDeviceRecord? {
        model.devices.first { $0.id == request.deviceID }
    }

    private var isOnline: Bool {
        device?.presence == "online"
    }

    private var isEncrypted: Bool {
        device?.modeHint == "encrypted"
    }

    private var isPaired: Bool {
        model.isDevicePaired(request.deviceID)
    }

    private var isAccessible: Bool {
        guard let device else { return false }
        return model.isDeviceAccessible(device)
    }

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                List {
                    headerSection

                    generalSection
                        .id(DeviceSettingsSection.general)

                    if !isEncrypted {
                        permissionsSection
                            .id(DeviceSettingsSection.permissions)
                    }

                    protectionSection
                        .id(DeviceSettingsSection.encryption)

                    if let info = deviceInfo {
                        hardwareSection(info)
                    } else if let device {
                        offlineHardwareSection(device)
                    }

                    dangerSection
                }
                .listStyle(.insetGrouped)
                .navigationTitle("设备设置")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    SheetCloseToolbar { dismiss() }
                }
                .task(id: request.deviceID) {
                    seedFromCachedDevice()
                    await loadDeviceDetails()
                    if request.initialSection != .general {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            proxy.scrollTo(request.initialSection, anchor: .top)
                        }
                    }
                }
            }
            .sheet(isPresented: $showsDirectoryPicker) {
                if let device {
                    DeviceDirectoryBrowserSheet(
                        model: model,
                        device: device,
                        initialPath: defaultCwd.isEmpty ? "." : defaultCwd
                    ) { picked in
                        defaultCwd = picked
                        Task { await saveSettingsPatch(defaultCwd: picked) }
                    }
                }
            }
            .alert("在此手机上取消信任？", isPresented: $confirmsUnpinTrust) {
                Button("取消", role: .cancel) {}
                Button("取消信任", role: .destructive) {
                    Task {
                        await model.removeDevicePairing(request.deviceID)
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                    }
                }
            } message: {
                Text("这台手机会立即断开与「\(displayDeviceName)」的加密连接。电脑上的本地代码与历史对话不受影响；以后如需重新连接，再次核对 8 位安全码即可。")
            }
            .alert(
                "移除「\(revokingClient?.clientLabel ?? "访问设备")」？",
                isPresented: Binding(
                    get: { revokingClient != nil },
                    set: { if !$0 { revokingClient = nil } }
                )
            ) {
                Button("取消", role: .cancel) { revokingClient = nil }
                Button("移除访问权限", role: .destructive) {
                    if let target = revokingClient {
                        revokingClient = nil
                        Task { await revokeClient(target) }
                    }
                }
            } message: {
                Text("该设备会立即断开连接，需重新核对 8 位安全码后才能再次访问这台电脑。")
            }
            .alert("移除「\(displayDeviceName)」？", isPresented: $confirmsRemoveDevice) {
                Button("取消", role: .cancel) {}
                Button("移除设备", role: .destructive) {
                    Task {
                        await removeDeviceFromAccount()
                    }
                }
            } message: {
                Text("这台电脑会从你的设备列表中移除。电脑本地的代码、终端与历史对话不会受影响。")
            }
        }
        .appSheetPresentation(.expanded)
    }

    private var displayDeviceName: String {
        let trimmed = draftName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        return deviceInfo?.deviceName ?? device?.name ?? request.deviceID
    }

    // MARK: - Sections

    @ViewBuilder
    private var headerSection: some View {
        if let device {
            Section {
                HStack(spacing: 14) {
                    var previewDevice = device
                    let _ = { if !selectedColorID.isEmpty { previewDevice.color = selectedColorID } }()
                    ZStack {
                        Circle()
                            .fill(DevicePalette.resolve(deviceID: device.id, customColorID: selectedColorID).color(for: colorScheme).opacity(0.16))
                            .frame(width: 48, height: 48)
                        DeviceStatusIconView(
                            device: previewDevice,
                            isPaired: isPaired,
                            isDowngradeProblem: model.isDeviceDowngraded(device)
                        )
                        .scaleEffect(1.25)
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text(displayDeviceName)
                            .font(.headline)
                        Text(deviceSubtitle(device))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    if isLoadingInfo {
                        ProgressView().controlSize(.small)
                    }
                }
                .padding(.vertical, 6)

                if let statusBanner {
                    Text(statusBanner)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if let loadError, !isAccessible {
                    Text(loadError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }
            .listRowSeparator(.hidden)
        }
    }

    private var generalSection: some View {
        Section {
            HStack(spacing: 10) {
                Text("名称")
                Spacer(minLength: 12)
                TextField("设备名称", text: $draftName)
                    .multilineTextAlignment(.trailing)
                    .submitLabel(.done)
                    .onSubmit {
                        Task { await commitRenameIfNeeded() }
                    }
                if draftName.trimmingCharacters(in: .whitespacesAndNewlines) != (device?.name ?? "") && !draftName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Button(isSavingName ? "保存中…" : "保存") {
                        Task { await commitRenameIfNeeded() }
                    }
                    .font(.subheadline.weight(.semibold))
                    .disabled(isSavingName)
                }
            }

            VStack(alignment: .leading, spacing: 10) {
                Text("标识颜色")
                HStack(spacing: 10) {
                    ForEach(DevicePalette.all) { swatch in
                        let isSelected = swatch.id == selectedColorID
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            selectedColorID = swatch.id
                            Task { await updateColor(swatch.id) }
                        } label: {
                            ZStack {
                                Circle()
                                    .fill(swatch.color(for: colorScheme))
                                    .frame(width: 28, height: 28)
                                if isSelected {
                                    AppSymbol("checkmark", size: 13)
                                        .foregroundStyle(Color(uiColor: .systemBackground))
                                }
                            }
                            .padding(3)
                            .overlay {
                                if isSelected {
                                    Circle()
                                        .stroke(Color.primary.opacity(0.75), lineWidth: 2)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(swatch.label)
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                    }
                }
                .padding(.vertical, 2)
            }

            if isAccessible {
                Button {
                    showsDirectoryPicker = true
                } label: {
                    HStack {
                        Label("默认工作目录", appSymbol: "folder")
                            .foregroundStyle(.primary)
                        Spacer(minLength: 12)
                        Text(defaultCwd.isEmpty ? "未设置" : defaultCwd)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        AppSymbol("chevron.right", size: 14)
                            .foregroundStyle(.tertiary)
                    }
                }

                Picker(selection: Binding(
                    get: { idleSleepChoice },
                    set: { next in
                        idleSleepChoice = next
                        Task { await saveSettingsPatch(idleSleepSeconds: next) }
                    }
                )) {
                    ForEach(Self.idleSleepOptions, id: \.seconds) { item in
                        Text(item.label).tag(item.seconds)
                    }
                } label: {
                    Label("空闲休眠", appSymbol: "moon")
                }

                Picker(selection: Binding(
                    get: { sortModeChoice },
                    set: { next in
                        sortModeChoice = next
                        Task { await saveSettingsPatch(sortMode: next) }
                    }
                )) {
                    Text("最近活动").tag("recent")
                    Text("手动排序").tag("manual")
                } label: {
                    Label("对话排序", appSymbol: "line.3.horizontal.decrease")
                }
            }
        } header: {
            Text("常规")
        } footer: {
            if !isOnline {
                Text("设备当前离线。名称与标识颜色仍可修改；默认工作目录与休眠策略将在设备上线后可调。")
            }
        }
    }

    private var permissionsSection: some View {
        Section {
            LabeledContent {
                if let info = deviceInfo {
                    Text(info.allowMcp ? "已开启" : "已关闭")
                        .foregroundStyle(.secondary)
                } else {
                    Text(isOnline ? "读取中…" : "离线")
                        .foregroundStyle(.secondary)
                }
            } label: {
                Label("允许外部工具控制", appSymbol: "terminal")
            }
        } header: {
            Text("权限")
        } footer: {
            Text("开启后，可通过 Orches CLI 或其他已授权工具在这台电脑上派发任务和读写文件。为保障安全，此开关仅可在该电脑本机更改。")
        }
    }

    @ViewBuilder
    private var protectionSection: some View {
        Section {
            LabeledContent {
                Text(isEncrypted ? "端到端加密" : "标准保护")
                    .foregroundStyle(isEncrypted ? .green : .secondary)
            } label: {
                Label("远程保护级别", appSymbol: isEncrypted ? "lock" : "checkmark.shield")
            }

            if isEncrypted {
                if isPaired {
                    LabeledContent {
                        Text("已核对并连接")
                            .foregroundStyle(.green)
                    } label: {
                        Label("本机信任状态", appSymbol: "lock.open")
                    }

                    if let record = model.trust.record(for: request.deviceID) {
                        DisclosureGroup("查看安全指纹", isExpanded: $showsSecurityFingerprint) {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(Self.formattedFingerprint(for: record.devicePub))
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(.secondary)
                                    .textSelection(.enabled)
                                Button {
                                    UIPasteboard.general.string = Self.formattedFingerprint(for: record.devicePub)
                                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                                    statusBanner = "已复制安全指纹"
                                } label: {
                                    Label("复制安全指纹", appSymbol: "doc.on.doc")
                                        .font(.footnote)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    }

                    Button(role: .destructive) {
                        confirmsUnpinTrust = true
                    } label: {
                        Label("在此手机上取消信任…", appSymbol: "bolt.horizontal.circle")
                            .foregroundStyle(.red)
                    }
                } else {
                    LabeledContent {
                        Text("尚未配对")
                            .foregroundStyle(.orange)
                    } label: {
                        Label("本机信任状态", appSymbol: "exclamationmark.shield")
                    }

                    if isOnline, let device {
                        Button {
                            let target = device
                            dismiss()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                model.pairingDeviceTarget = target
                            }
                        } label: {
                            Label("核对 8 位安全码并连接", appSymbol: "checkmark.shield")
                                .font(.body.weight(.medium))
                        }
                    }
                }
            }
        } header: {
            Text("加密与信任")
        } footer: {
            if isEncrypted {
                Text("端到端加密开启后，连服务器也无法读取你的对话标题、目录和文件；只有经你核对 8 位安全码批准的设备能访问。")
            } else {
                Text("标准保护下传输全程加密，云端不保存对话正文与文件。登录即可跨设备无缝使用，支持跨设备列表与通知摘要。")
            }
        }

        if isEncrypted && isPaired && isOnline {
            Section {
                if isLoadingClients {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("正在读取已授权设备…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                } else if pairedClients.isEmpty {
                    Text("当前没有其他已授权的访问设备")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    let myPub = try? model.identity.publicKey()
                    ForEach(pairedClients, id: \.clientPubKey) { client in
                        let isThisPhone = (client.clientPubKey == myPub)
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text(client.clientLabel.isEmpty ? "已授权设备" : client.clientLabel)
                                        .font(.subheadline.weight(.medium))
                                    if isThisPhone {
                                        Text("本机")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(Color.primary.opacity(0.08), in: .capsule)
                                    }
                                }
                                Text([client.platform, Self.formattedFingerprint(for: client.clientPubKey).prefix(19).description]
                                    .compactMap { $0 }
                                    .filter { !$0.isEmpty }
                                    .joined(separator: " · "))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 8)
                            if !isThisPhone {
                                Button(role: .destructive) {
                                    revokingClient = client
                                } label: {
                                    Text("移除")
                                        .font(.footnote.weight(.medium))
                                        .foregroundStyle(.red)
                                }
                                .buttonStyle(.borderless)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                }
            } header: {
                Text("已授权的访问设备")
            } footer: {
                Text("你可以随时移除不再使用的手机或浏览器，移除后对方会立即断开连接。")
            }
        }
    }

    private func hardwareSection(_ info: DeviceInfo) -> some View {
        Section("设备信息") {
            SettingsRow(title: "主机名", symbol: "desktopcomputer", value: info.hostname)
            SettingsRow(title: "系统与架构", symbol: "info.circle", value: "\(info.platform) · \(info.arch)")
            SettingsRow(title: "系统版本", symbol: "number", value: info.osRelease)
            SettingsRow(title: "Connector 版本", symbol: "sparkles", value: info.connectorVersion)
            SettingsRow(title: "运行时长", symbol: "clock", value: Self.formatUptime(info.uptimeSeconds))
            Button {
                UIPasteboard.general.string = info.deviceID
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                statusBanner = "已复制设备 ID"
            } label: {
                SettingsRow(title: "设备 ID", symbol: "doc.on.doc", value: info.deviceID)
                    .foregroundStyle(.primary)
            }
        }
    }

    private func offlineHardwareSection(_ dev: ListDevicesResponseDeviceRecord) -> some View {
        Section("设备信息") {
            SettingsRow(title: "平台", symbol: "desktopcomputer", value: dev.platform)
            SettingsRow(title: "Connector 版本", symbol: "sparkles", value: dev.connectorVersion)
            Button {
                UIPasteboard.general.string = dev.id
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                statusBanner = "已复制设备 ID"
            } label: {
                SettingsRow(title: "设备 ID", symbol: "doc.on.doc", value: dev.id)
                    .foregroundStyle(.primary)
            }
        }
    }

    private var dangerSection: some View {
        Section {
            Button(role: .destructive) {
                confirmsRemoveDevice = true
            } label: {
                Label("从账号中移除这台设备…", appSymbol: "trash")
                    .foregroundStyle(.red)
            }
        }
    }

    // MARK: - Actions & Data Loading

    private func seedFromCachedDevice() {
        if let device {
            draftName = device.name
            selectedColorID = DevicePalette.resolve(deviceID: device.id, customColorID: device.color).id
        }
    }

    private func loadDeviceDetails() async {
        guard isAccessible else { return }
        isLoadingInfo = true
        loadError = nil
        defer { isLoadingInfo = false }

        do {
            let client = try await model.tunnels.deviceClient(for: request.deviceID)
            let info = try await client.info()
            self.deviceInfo = info
            if !info.deviceName.isEmpty {
                self.draftName = info.settings.deviceName ?? info.deviceName
            }
            self.selectedColorID = DevicePalette.resolve(
                deviceID: request.deviceID,
                customColorID: info.settings.deviceColor ?? info.deviceColor ?? device?.color
            ).id
            self.defaultCwd = info.settings.defaultCwd ?? ""
            self.idleSleepChoice = info.settings.idleSleepSeconds ?? 0
            self.sortModeChoice = info.settings.sortMode.isEmpty ? "recent" : info.settings.sortMode
        } catch {
            self.loadError = error.localizedDescription
        }

        if isEncrypted && isPaired {
            isLoadingClients = true
            defer { isLoadingClients = false }
            do {
                let client = try await model.tunnels.deviceClient(for: request.deviceID)
                let resp = try await client.listPairedClients()
                self.pairedClients = resp.clients
            } catch {
                // Non-fatal if paired-client listing is unsupported on an older connector.
            }
        }
    }

    private func commitRenameIfNeeded() async {
        let trimmed = draftName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            seedFromCachedDevice()
            return
        }
        isSavingName = true
        defer { isSavingName = false }
        do {
            try await model.renameDevice(deviceID: request.deviceID, name: trimmed)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            statusBanner = "已更新设备名称"
        } catch {
            statusBanner = "重命名失败：\(error.localizedDescription)"
        }
    }

    private func updateColor(_ colorID: String) async {
        do {
            try await model.setDeviceColor(deviceID: request.deviceID, color: colorID)
        } catch {
            statusBanner = "更新颜色失败：\(error.localizedDescription)"
        }
    }

    private func saveSettingsPatch(
        idleSleepSeconds: Int? = nil,
        sortMode: String? = nil,
        defaultCwd: String? = nil
    ) async {
        guard isAccessible else { return }
        do {
            let client = try await model.tunnels.deviceClient(for: request.deviceID)
            let updated = try await client.updateSettings(
                idleSleepSeconds: idleSleepSeconds,
                sortMode: sortMode,
                defaultCwd: defaultCwd
            )
            self.defaultCwd = updated.defaultCwd ?? self.defaultCwd
            self.idleSleepChoice = updated.idleSleepSeconds ?? 0
            self.sortModeChoice = updated.sortMode
            if let sortMode, let parsed = SessionSortMode(rawValue: sortMode) {
                model.sortMode = parsed
            }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        } catch {
            statusBanner = "保存失败：\(error.localizedDescription)"
        }
    }

    private func revokeClient(_ target: PairedClientInfo) async {
        do {
            let client = try await model.tunnels.deviceClient(for: request.deviceID)
            _ = try await client.revokePairedClient(clientPubKey: target.clientPubKey)
            pairedClients.removeAll { $0.clientPubKey == target.clientPubKey }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            statusBanner = "移除失败：\(error.localizedDescription)"
        }
    }

    private func removeDeviceFromAccount() async {
        do {
            try await model.deleteDevice(deviceID: request.deviceID)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            dismiss()
        } catch {
            statusBanner = "移除设备失败：\(error.localizedDescription)"
        }
    }

    private func deviceSubtitle(_ dev: ListDevicesResponseDeviceRecord) -> String {
        if dev.modeHint == "encrypted" {
            if dev.presence != "online" { return "端到端加密 · 离线" }
            return isPaired ? "端到端加密 · 在线" : "端到端加密 · 待核对安全码"
        }
        return dev.presence == "online" ? "标准保护 · 在线" : "标准保护 · 离线"
    }

    private static func formatUptime(_ seconds: Int) -> String {
        if seconds < 60 { return "\(max(1, seconds)) 秒" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes) 分钟" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours) 小时 \(minutes % 60) 分钟" }
        let days = hours / 24
        return "\(days) 天 \(hours % 24) 小时"
    }

    private static func formattedFingerprint(for rawPublicKey: String) -> String {
        let data = Base64URL.decode(rawPublicKey) ?? Data(rawPublicKey.utf8)
        let digest = SHA256.hash(data: data)
        return digest.prefix(16)
            .map { String(format: "%02X", $0) }
            .enumerated()
            .map { idx, hex in (idx > 0 && idx % 2 == 0) ? ":\(hex)" : hex }
            .joined()
    }
}
