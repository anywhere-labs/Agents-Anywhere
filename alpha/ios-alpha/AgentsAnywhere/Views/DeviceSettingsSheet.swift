// Native `NavigationStack` × Pre-warmed Headerless Native-Scrolled Web Sections + Native Hidden Recovery
// for Device Settings:
// - Level 0 (Root): Web-v3 monochrome Lucide section list (`通用`, `远程与加密`, `外部控制`, `已隐藏`) with a
//   clean device-name section header (zero wasted blank top row). Simultaneously pre-warms ONE shared opaque
//   `WKWebView` behind the root list so tapping any web-backed section pushes instantaneously without a spinner.
// - Level 1 (Pushed section): Native `NavigationStack` owns the slide-push transition, top-left Liquid Glass `<`
//   Back button, interactive edge swipe-back gesture, centered section title, and top-right `[×]` close button.
//   `通用` / `远程与加密` / `外部控制` render in the shared pre-warmed `WKWebView`; `已隐藏` renders natively in
//   SwiftUI (`DeviceHiddenItemsView`) directly over `WorkspaceStore`'s merged projects & sessions so both standard and
//   end-to-end encrypted devices can view and recover hidden projects and conversations identically to Web v3.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

enum DeviceSettingsSection: String, CaseIterable, Identifiable, Hashable {
    case general
    case lan
    case lanRelay
    case encryption
    case permissions
    case sharing
    case hidden

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: return "通用"
        case .lan: return "本地直连"
        case .lanRelay: return "中转链路"
        case .encryption: return "远程与加密"
        case .permissions: return "外部控制"
        case .sharing: return "分享"
        case .hidden: return "已隐藏"
        }
    }

    var symbol: String {
        switch self {
        case .general: return "sliders.horizontal"
        case .lan: return "wifi"
        case .lanRelay: return "wifi"
        case .encryption: return "checkmark.shield"
        case .permissions: return "bolt"
        case .sharing: return "person.2"
        case .hidden: return "eye.slash"
        }
    }

    static func fromBridgeSection(_ raw: String?) -> DeviceSettingsSection? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !clean.isEmpty else {
            return nil
        }
        switch clean {
        case "general": return .general
        case "lan", "lan_connection", "local-network", "network": return .lan
        case "encryption", "remote", "security": return .encryption
        case "permissions", "mcp", "external": return .permissions
        case "sharing", "share", "collaborators": return .sharing
        case "hidden", "archived": return .hidden
        default: return DeviceSettingsSection(rawValue: clean)
        }
    }
}

struct DeviceSettingsRequest: Identifiable, Hashable {
    var id: String { "\(deviceID):\(initialSection?.rawValue ?? "root")" }
    let deviceID: String
    /// When `nil`, opens on the native section list (`通用` / `远程与加密` / `外部控制` / `已隐藏`).
    /// When set, pre-pushes that section on the native `NavigationStack` (with `<` back to the list).
    var initialSection: DeviceSettingsSection? = nil
}

struct DeviceSettingsSheet: View {
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(NavigationStore.self) private var navigation
    let request: DeviceSettingsRequest

    var body: some View {
        DeviceSettingsSheetContent(workspace: workspace, navigation: navigation, request: request)
    }
}

private struct DeviceSettingsSheetContent: View {
    @Bindable var workspace: WorkspaceStore
    @Bindable var navigation: NavigationStore
    let request: DeviceSettingsRequest

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var path: [DeviceSettingsSection] = []
    @State private var didSeedInitialSection = false
    @State private var confirmsUnpair = false
    @State private var confirmsSignOutDevice = false
    @State private var signingOutDevice = false
    @State private var webHost: PrewarmedSettingsWebHost

    init(workspace: WorkspaceStore, navigation: NavigationStore, request: DeviceSettingsRequest) {
        self.workspace = workspace
        self.navigation = navigation
        self.request = request
        _webHost = State(initialValue: PrewarmedSettingsWebHost(workspace: workspace, navigation: navigation))
    }

    private var device: ListDevicesResponseDeviceRecord? {
        workspace.devices.first(where: { $0.id == request.deviceID })
    }

    private var deviceName: String {
        workspace.resolveDeviceDisplayName(deviceID: request.deviceID)
    }

    private var isEncrypted: Bool {
        device?.modeHint == "encrypted"
    }

    private var isShared: Bool {
        device?.isShared == true
    }

    private var connectionKind: DeviceConnectionKind {
        workspace.deviceConnectionKind(request.deviceID)
    }

    private var isLan: Bool {
        connectionKind.isLan
    }

    private var relayedPeer: LanRelayedDeviceMeta? {
        workspace.lanRelayedPeers[request.deviceID]
    }

    private var sharedOwnerName: String {
        device?.trimmedOwnerDisplayName ?? "共享设备"
    }

    private var headerSubtitleText: String {
        switch connectionKind {
        case .lanDirect:
            return "\(deviceName) · 本地直连"
        case .lanRelayed(let meta, _):
            return "\(deviceName) · 经由 \(meta.relayHostName) 中转"
        case .cloud:
            return isShared ? "\(deviceName) · 由 \(sharedOwnerName) 共享" : deviceName
        }
    }

    private var visibleSections: [DeviceSettingsSection] {
        switch connectionKind {
        case .lanDirect:
            return [.general, .hidden]
        case .lanRelayed:
            return [.general, .lanRelay, .hidden]
        case .cloud:
            // Collaborators on shared devices only see General (read-only name + local color + leave share),
            // Remote & Encryption (only if encrypted), and Hidden. Owners see Local Direct & Sharing as well.
            if isShared {
                return isEncrypted ? [.general, .encryption, .hidden] : [.general, .hidden]
            }
            return isEncrypted
                ? [.general, .lan, .encryption, .sharing, .hidden]
                : [.general, .lan, .encryption, .permissions, .sharing, .hidden]
        }
    }

    private var hiddenCount: Int {
        let items = workspace.hiddenItems(for: request.deviceID)
        return items.hiddenProjects.count + items.hiddenSessions.count
    }

    private func isNativeSection(_ section: DeviceSettingsSection) -> Bool {
        switch section {
        case .hidden, .sharing, .lanRelay:
            return true
        case .general:
            return isShared || isLan
        case .lan, .encryption, .permissions:
            return false
        }
    }

    private func openHostLanSettings(_ hostDeviceID: String) {
        dismiss()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.28) {
            navigation.deviceSettingsTarget = DeviceSettingsRequest(deviceID: hostDeviceID, initialSection: .lan)
        }
    }

    private var prewarmWebSection: DeviceSettingsSection? {
        if let initial = request.initialSection, !isNativeSection(initial), visibleSections.contains(initial) {
            return initial
        }
        return visibleSections.first(where: { !isNativeSection($0) })
    }

    private func symbol(for section: DeviceSettingsSection) -> String {
        if section == .encryption && isEncrypted {
            return "lock"
        }
        return section.symbol
    }

    private func route(for section: DeviceSettingsSection) -> BridgeRoute {
        let resolvedWebOrigin: String? = isLan
            ? nil
            : HelpURLResolver.resolveWebBaseURL(
                webOrigin: workspace.serverWebOrigin,
                serverURL: workspace.serverURLText
            ).absoluteString
        return BridgeRoute(
            kind: "device_settings",
            deviceID: request.deviceID,
            tab: section.rawValue,
            encrypted: isEncrypted,
            paired: isEncrypted ? workspace.isDevicePaired(request.deviceID) : nil,
            userID: workspace.currentUser?.id,
            devices: workspace.devicesJsonForBridge(),
            webOrigin: resolvedWebOrigin
        )
    }

    var body: some View {
        NavigationStack(path: $path) {
            WebAlignedList {
                if let device, workspace.isDeviceDowngraded(device) {
                    Section {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(alignment: .top, spacing: 8) {
                                AppSymbol("exclamationmark.shield", size: 17)
                                    .foregroundStyle(.orange)
                                    .padding(.top, 1)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("保护级别已切换为标准保护")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    Text("「\(device.name)」目前使用标准保护，但此应用仍要求端到端加密连接。如果这是你在电脑上的操作，更新信任后即可重新连接。")
                                        .font(.footnote)
                                        .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                }
                            }
                            AppGlassButton(
                                "以标准保护重新连接",
                                systemImage: "exclamationmark.shield",
                                style: .prominent,
                                controlSize: .regular
                            ) {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                dismiss()
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                    navigation.requestNormalModeFallbackPrompt(deviceID: device.id)
                                }
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section {
                    ForEach(visibleSections) { section in
                        NavigationLink(value: section) {
                            HStack(spacing: 12) {
                                Group {
                                    if section == .sharing {
                                        Image(systemName: "person.2")
                                            .font(.system(size: 15, weight: .medium))
                                    } else if section == .lan {
                                        Image(systemName: "wifi")
                                            .font(.system(size: 15, weight: .medium))
                                    } else if section == .lanRelay {
                                        Image(systemName: connectionKind.isCloudRelayed ? "point.3.connected.trianglepath.dotted" : "wifi")
                                            .font(.system(size: 15, weight: .medium))
                                    } else {
                                        AppSymbol(symbol(for: section), size: 18)
                                    }
                                }
                                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                .frame(width: 22, alignment: .center)
                                Text(section.title)
                                    .font(.body)
                                    .foregroundStyle(.primary)
                                Spacer(minLength: 8)
                                if section == .hidden && hiddenCount > 0 {
                                    Text("\(hiddenCount)")
                                        .font(.subheadline)
                                        .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                        .monospacedDigit()
                                }
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } header: {
                    HStack(spacing: 8) {
                        if let device {
                            DeviceStatusIconView(
                                device: device,
                                isPaired: workspace.isDevicePaired(device.id),
                                isDowngradeProblem: workspace.isDeviceDowngraded(device),
                                isLan: isLan,
                                isCloudRelayed: connectionKind.isCloudRelayed,
                                compactLeading: true
                            )
                        }
                        Text(headerSubtitleText)
                            .textCase(nil)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: 2, bottom: 10, trailing: 0))
                }

                if !isShared {
                    DeviceTelemetrySettingsSection(deviceID: request.deviceID)
                }

                if !isLan && isEncrypted && workspace.isDevicePaired(request.deviceID) {
                    Section {
                        Button(role: .destructive) {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            confirmsUnpair = true
                        } label: {
                            HStack(spacing: 12) {
                                AppSymbol("lock", size: 17)
                                    .foregroundStyle(.red)
                                    .frame(width: 22, alignment: .center)
                                Text("取消配对")
                                    .font(.body)
                                    .foregroundStyle(.red)
                            }
                            .padding(.vertical, 2)
                        }
                    } footer: {
                        Text("取消配对将断开与该设备的加密连接并清除本地信任与缓存；如需彻底撤销远端记录，也可在「远程与加密」中移除本端。")
                    }
                }

                if !isLan && !isShared {
                    Section {
                        Button(role: .destructive) {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            confirmsSignOutDevice = true
                        } label: {
                            HStack(spacing: 12) {
                                AppSymbol("rectangle.portrait.and.arrow.forward", size: 17)
                                    .foregroundStyle(.red)
                                    .frame(width: 22, alignment: .center)
                                Text(signingOutDevice ? "正在登出…" : "在此设备上登出")
                                    .font(.body)
                                    .foregroundStyle(.red)
                            }
                            .padding(.vertical, 2)
                        }
                        .disabled(signingOutDevice)
                    } footer: {
                        Text("将在此设备上登出账号、清除本地云端凭据，设备将回到离线模式。")
                    }
                }
            }
            .contentMargins(.top, 4, for: .scrollContent)
            .background {
                // Pre-warm WebView + `useDevice(deviceId)` immediately on sheet open behind the opaque list.
                if let prewarmSection = prewarmWebSection {
                    SettingsWebPrewarmAnchor(
                        host: webHost,
                        initialRoute: route(for: prewarmSection)
                    )
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
            }
            .navigationTitle("设备设置")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    SheetCloseButton { dismiss() }
                }
            }
            .navigationDestination(for: DeviceSettingsSection.self) { section in
                if section == .hidden {
                    DeviceHiddenItemsView(workspace: workspace, navigation: navigation, deviceID: request.deviceID)
                        .navigationTitle(section.title)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .topBarTrailing) {
                                SheetCloseButton { dismiss() }
                            }
                        }
                } else if section == .sharing {
                    DeviceShareSettingsView(
                        workspace: workspace,
                        navigation: navigation,
                        deviceID: request.deviceID,
                        isEncrypted: isEncrypted
                    )
                    .navigationTitle(section.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            SheetCloseButton { dismiss() }
                        }
                    }
                } else if section == .lanRelay {
                    LanRelayedConnectionSettingsView(
                        deviceID: request.deviceID,
                        onOpenJumpHost: { hostID in
                            dismiss()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                                navigation.destination = .device(deviceID: hostID)
                            }
                        },
                        onOpenHostLanSettings: { hostID in
                            openHostLanSettings(hostID)
                        }
                    )
                    .navigationTitle(section.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            SheetCloseButton { dismiss() }
                        }
                    }
                } else if section == .general && isLan {
                    LanDeviceGeneralView(
                        deviceID: request.deviceID,
                        onRemoved: { dismiss() },
                        onOpenHostLanSettings: { hostID in
                            openHostLanSettings(hostID)
                        }
                    )
                    .navigationTitle(section.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            SheetCloseButton { dismiss() }
                        }
                    }
                } else if section == .general && isShared {
                    SharedDeviceGeneralView(
                        workspace: workspace,
                        navigation: navigation,
                        deviceID: request.deviceID,
                        onLeftShare: { dismiss() }
                    )
                    .navigationTitle(section.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            SheetCloseButton { dismiss() }
                        }
                    }
                } else {
                    PrewarmedSettingsSectionWebContainer(
                        host: webHost,
                        route: route(for: section)
                    )
                    .ignoresSafeArea(edges: [.top, .bottom])
                    .background(AppTheme.appBackground(colorScheme))
                    .navigationTitle(section.title)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            SheetCloseButton { dismiss() }
                        }
                    }
                }
            }
            .task {
                webHost.configureDismiss { dismiss() }
                webHost.configureNavigation { tab, _, _ in
                    if tab == "sign_out_device", !isLan, !isShared {
                        confirmsSignOutDevice = true
                    }
                }
                if let dev = device, workspace.isDeviceAccessible(dev) {
                    Task { await workspace.refreshDeviceProjects(deviceID: request.deviceID) }
                }
                guard !didSeedInitialSection,
                      let initial = request.initialSection,
                      visibleSections.contains(initial)
                else { return }
                didSeedInitialSection = true
                path = [initial]
            }
        }
        .appSheetPresentation(.expanded)
        .alert("取消配对「\(deviceName)」？", isPresented: $confirmsUnpair) {
            Button("取消", role: .cancel) {}
            Button("取消配对", role: .destructive) {
                Task {
                    await workspace.removeLocalDeviceTrust(request.deviceID)
                    dismiss()
                }
            }
        } message: {
            Text("将立即断开与该设备的加密连接并清除本地信任与缓存。以后重新核对 8 位安全码即可再次连接。")
        }
        .alert("在「\(deviceName)」上登出？", isPresented: $confirmsSignOutDevice) {
            Button("取消", role: .cancel) {}
            Button("登出", role: .destructive) {
                guard !signingOutDevice else { return }
                signingOutDevice = true
                let targetID = request.deviceID
                let targetName = deviceName
                Task {
                    defer { signingOutDevice = false }
                    do {
                        try await workspace.deleteDevice(deviceID: targetID)
                        navigation.showToast("已在「\(targetName)」上登出。", tone: "success")
                        dismiss()
                    } catch {
                        navigation.showToast(error.localizedDescription, tone: "danger")
                    }
                }
            }
        } message: {
            Text("将在此设备上登出账号、清除本地云端凭据，设备将回到离线模式。你的本地项目与历史对话不会受影响。")
        }
        .onDisappear {
            webHost.teardown()
            Task { [workspace, deviceID = request.deviceID] in
                guard workspace.devices.contains(where: { $0.id == deviceID }) else { return }
                await workspace.refreshDeviceMetadata(deviceID: deviceID)
            }
        }
    }
}

// MARK: - Native Hidden Projects & Conversations Recovery View

/// 1:1 native SwiftUI counterpart to the `hidden` section of Web v3 `device-settings-dialog.tsx`.
private struct DeviceHiddenItemsView: View {
    @Bindable var workspace: WorkspaceStore
    @Bindable var navigation: NavigationStore
    let deviceID: String

    @Environment(\.colorScheme) private var colorScheme
    @State private var restoringKey: String?
    @State private var errorMessage: String?

    private var device: ListDevicesResponseDeviceRecord? {
        workspace.devices.first(where: { $0.id == deviceID })
    }

    private var deviceOnline: Bool {
        device?.presence == "online"
    }

    private var deviceAccessible: Bool {
        guard let device else { return false }
        return workspace.isDeviceAccessible(device)
    }

    private var hiddenItems: (hiddenProjects: [HiddenProjectEntry], hiddenSessions: [HiddenSessionEntry]) {
        workspace.hiddenItems(for: deviceID)
    }

    var body: some View {
        let items = hiddenItems
        WebAlignedList(topMargin: 8, sectionSpacing: 16) {
            Section {
                Text("隐藏的项目和对话不会删除本地记录，可随时在这里恢复显示。隐藏项目时，已置顶的对话仍会保留显示。")
                    .font(.footnote)
                    .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    .lineSpacing(3)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: 4, bottom: 2, trailing: 4))
                    .listRowSeparator(.hidden)
            }

            if !deviceOnline {
                Section {
                    HStack(spacing: 10) {
                        AppSymbol("wifi.slash", size: 15)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                        Text("设备当前离线，上线后即可恢复隐藏的项目或对话。")
                            .font(.footnote)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    }
                    .padding(.vertical, 4)
                }
            } else if let device, workspace.isDeviceDowngraded(device) {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 10) {
                            AppSymbol("exclamationmark.shield", size: 15)
                                .foregroundStyle(.orange)
                            Text("设备已切回标准保护并被拦截，请先确认更新信任后再恢复隐藏的项目或对话。")
                                .font(.footnote)
                                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                        }
                        Button("以标准保护重新连接") {
                            navigation.requestNormalModeFallbackPrompt(deviceID: device.id)
                        }
                        .font(.footnote.weight(.semibold))
                    }
                    .padding(.vertical, 4)
                }
            } else if !deviceAccessible {
                Section {
                    HStack(spacing: 10) {
                        AppSymbol("lock", size: 15)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                        Text("设备尚未完成配对，配对后即可恢复隐藏的项目或对话。")
                            .font(.footnote)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    }
                    .padding(.vertical, 4)
                }
            }

            if let errorMessage {
                Section {
                    HStack(spacing: 10) {
                        AppSymbol("exclamationmark.triangle", size: 15)
                            .foregroundStyle(.red)
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                    .padding(.vertical, 2)
                }
            }

            if items.hiddenProjects.isEmpty && items.hiddenSessions.isEmpty {
                Section {
                    VStack(spacing: 10) {
                        AppSymbol("eye.slash", size: 22)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme).opacity(0.75))
                        Text("还没有隐藏的项目或对话。")
                            .font(.subheadline)
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 28)
                }
            } else {
                if !items.hiddenProjects.isEmpty {
                    Section {
                        ForEach(items.hiddenProjects) { entry in
                            hiddenProjectRow(entry)
                        }
                    } header: {
                        Text("已隐藏的项目（\(items.hiddenProjects.count)）")
                            .textCase(nil)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                            .monospacedDigit()
                            .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 6, trailing: 4))
                    }
                }

                if !items.hiddenSessions.isEmpty {
                    Section {
                        ForEach(items.hiddenSessions) { entry in
                            hiddenSessionRow(entry)
                        }
                    } header: {
                        Text("已隐藏的对话（\(items.hiddenSessions.count)）")
                            .textCase(nil)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                            .monospacedDigit()
                            .listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 6, trailing: 4))
                    }
                }
            }
        }
        .task(id: deviceID) {
            guard deviceAccessible else { return }
            async let projectsRefresh: Void = workspace.refreshDeviceProjects(deviceID: deviceID)
            async let sessionsRefresh: Void = workspace.refreshDeviceSessionsDirect(deviceID: deviceID)
            _ = await (projectsRefresh, sessionsRefresh)
        }
    }

    @ViewBuilder
    private func hiddenProjectRow(_ entry: HiddenProjectEntry) -> some View {
        let projectLabel = SidebarTree.formatProjectDisplayName(
            cwd: entry.canonicalCwd,
            customName: entry.record.name,
            homeLabel: "主目录"
        )
        let key = "proj:\(entry.record.id)"
        let busy = (restoringKey == key)

        HStack(alignment: .center, spacing: 12) {
            AppSymbol("folder", size: 17)
                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                .frame(width: 22, alignment: .center)

            VStack(alignment: .leading, spacing: 3) {
                Text(projectLabel)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                HStack(spacing: 4) {
                    Text(SidebarTree.tildePath(entry.canonicalCwd))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    if entry.hiddenSessionCount > 0 {
                        Text("· 包含 \(entry.hiddenSessionCount) 条对话")
                            .fixedSize()
                    }
                }
                .font(.caption)
                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                .monospacedDigit()
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            restoreButton(busy: busy, disabled: !deviceAccessible || restoringKey != nil) {
                await restoreProject(entry.record.id)
            }
        }
        .padding(.vertical, 3)
    }

    @ViewBuilder
    private func hiddenSessionRow(_ entry: HiddenSessionEntry) -> some View {
        let s = entry.session
        let key = "sess:\(s.id)"
        let busy = (restoringKey == key)
        let parentLabel: String? = entry.parentProjectName.map { name in
            SidebarTree.formatProjectDisplayName(
                cwd: entry.projectCwd ?? s.cwd,
                customName: name,
                homeLabel: "主目录"
            )
        }
        let locationPath: String? = entry.projectCwd ?? (s.cwd.isEmpty ? nil : s.cwd)
        let locationLabel: String? = locationPath.map { path in
            SidebarTree.formatProjectDisplayName(
                cwd: path,
                customName: entry.parentProjectName,
                homeLabel: "主目录"
            )
        }
        let age = SidebarTimeFormatter.shortAgo(iso: s.updatedAt)

        HStack(alignment: .center, spacing: 12) {
            SessionAgentIcon(agent: s.agent, size: 18)
                .frame(width: 22, alignment: .center)

            VStack(alignment: .leading, spacing: 3) {
                Text(s.title.isEmpty ? "未命名对话" : s.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)

                HStack(spacing: 4) {
                    Text(SessionAgentIcon.displayName(for: s.agent))
                        .fixedSize()
                    if let locationLabel, !locationLabel.isEmpty {
                        Text("· \(locationLabel)")
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    if !age.isEmpty {
                        Text("· \(age)")
                            .fixedSize()
                    }
                }
                .font(.caption)
                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                .monospacedDigit()

                if let parentLabel {
                    Text("所属项目「\(parentLabel)」已隐藏，恢复时将同步恢复")
                        .font(.caption)
                        .foregroundStyle(AppTheme.mutedForeground(colorScheme).opacity(0.85))
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            restoreButton(busy: busy, disabled: !deviceAccessible || restoringKey != nil) {
                await restoreSession(s.id)
            }
        }
        .padding(.vertical, 3)
    }

    @ViewBuilder
    private func restoreButton(
        busy: Bool,
        disabled: Bool,
        action: @escaping () async -> Void
    ) -> some View {
        Button {
            Task { await action() }
        } label: {
            HStack(spacing: 5) {
                if busy {
                    WebSpinner(size: 13, color: AppTheme.primaryText(colorScheme))
                } else {
                    AppSymbol("eye", size: 13)
                }
                Text("恢复显示")
                    .font(.caption.weight(.medium))
            }
            .foregroundStyle(AppTheme.primaryText(colorScheme))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                Capsule()
                    .fill(AppTheme.mutedFill(colorScheme))
            )
            .overlay(
                Capsule()
                    .strokeBorder(AppTheme.borderStrong(colorScheme), lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .opacity(disabled && !busy ? 0.45 : 1)
        .fixedSize()
    }

    private func restoreProject(_ projectID: String) async {
        let key = "proj:\(projectID)"
        restoringKey = key
        errorMessage = nil
        defer { restoringKey = nil }
        do {
            try await workspace.unhideProject(deviceID: deviceID, projectID: projectID)
            navigation.showToast("已恢复显示。", tone: "success")
        } catch {
            errorMessage = error.localizedDescription
            navigation.showToast(error.localizedDescription, tone: "error")
        }
    }

    private func restoreSession(_ sessionID: String) async {
        let key = "sess:\(sessionID)"
        restoringKey = key
        errorMessage = nil
        defer { restoringKey = nil }
        do {
            let restoredParent = try await workspace.setSessionHidden(
                deviceID: deviceID,
                sessionID: sessionID,
                hidden: false
            )
            if let restoredParent {
                let parentName = SidebarTree.formatProjectDisplayName(
                    cwd: restoredParent.cwd,
                    customName: restoredParent.name,
                    homeLabel: "主目录"
                )
                navigation.showToast("已恢复显示，所属项目「\(parentName)」已同步恢复。", tone: "success")
            } else {
                navigation.showToast("对话已恢复显示。", tone: "success")
            }
        } catch {
            errorMessage = error.localizedDescription
            navigation.showToast(error.localizedDescription, tone: "error")
        }
    }
}

// MARK: - Owner Device Sharing Management (`设备设置 › 分享`)

private struct DeviceShareSettingsView: View {
    @Bindable var workspace: WorkspaceStore
    @Bindable var navigation: NavigationStore
    let deviceID: String
    let isEncrypted: Bool

    @Environment(\.colorScheme) private var colorScheme

    @State private var loading = true
    @State private var loaded = false
    @State private var loadError: String?
    @State private var shares: [DeviceShareMemberView] = []
    @State private var invites: [DeviceShareInviteView] = []
    @State private var userEnabled = false

    // Secondary "Create Share Link" sheet state (expiry-only, no email/max_uses fields)
    @State private var createSheetOpen = false
    @State private var expiryHours = DeviceSharingPolicy.defaultInviteExpiryHours
    @State private var creating = false
    @State private var createdShareURL: String?

    // Disable-all confirmation state
    @State private var disableConfirmOpen = false
    @State private var disabling = false

    // Per-item removal / revocation state
    @State private var removeTarget: DeviceShareMemberView?
    @State private var removing = false
    @State private var revokingInviteID: String?

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoBasic = ISO8601DateFormatter()

    private static let shortDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "yyyy年M月d日"
        return f
    }()

    private static let expiryDateFormatter: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "zh_CN")
        f.dateFormat = "M月d日 HH:mm"
        return f
    }()

    private func parseISO(_ raw: String) -> Date? {
        Self.isoFractional.date(from: raw) ?? Self.isoBasic.date(from: raw)
    }

    private var hasActive: Bool {
        DeviceSharingPolicy.toggleOffRequiresConfirmation(
            sharesCount: shares.count,
            invitesCount: invites.count
        )
    }

    private var sharingOn: Bool {
        DeviceSharingPolicy.isSharingEnabled(
            sharesCount: shares.count,
            invitesCount: invites.count,
            userEnabled: userEnabled
        )
    }

    private var masterToggleBinding: Binding<Bool> {
        Binding(
            get: { sharingOn },
            set: { next in
                if next {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    userEnabled = true
                } else if !hasActive {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    userEnabled = false
                } else {
                    disableConfirmOpen = true
                }
            }
        )
    }

    var body: some View {
        WebAlignedList {
            if isEncrypted {
                Section {
                    HStack(alignment: .top, spacing: 10) {
                        AppSymbol("lock", size: 15)
                            .foregroundStyle(.green)
                            .padding(.top, 2)
                        Text("这台电脑已开启端到端加密：对方接受邀请后，还需要在本机核对 8 位安全码并由你批准才能接入。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 2)
                }
            }

            Section {
                if let loadError, !loaded {
                    HStack(spacing: 10) {
                        Text("无法加载共享成员列表：\(loadError)")
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Spacer(minLength: 8)
                        Button("重试") {
                            Task { await loadShares() }
                        }
                        .font(.footnote.weight(.medium))
                    }
                } else {
                    HStack(spacing: 10) {
                        Toggle("允许分享这台电脑", isOn: masterToggleBinding)
                            .appToggleTint()
                            .disabled((loading && !loaded) || disabling)
                        if (loading && !loaded) || disabling {
                            WebSpinner(size: 14)
                        }
                    }

                    if sharingOn {
                        Button {
                            expiryHours = DeviceSharingPolicy.defaultInviteExpiryHours
                            createdShareURL = nil
                            createSheetOpen = true
                        } label: {
                            HStack(spacing: 10) {
                                AppSymbol("link", size: 16)
                                    .foregroundStyle(.tint)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("生成分享链接")
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(.primary)
                                    Text("链接仅控制何时失效，有效期内可多次接受；成员加入后不会随链接过期而自动失效。")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                Spacer(minLength: 8)
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .padding(.vertical, 2)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(disabling)
                    }
                }
            } header: {
                Text("分享这台电脑")
            } footer: {
                Text(
                    sharingOn
                        ? "关闭后将断开并移除全部协作者与有效邀请链接。"
                        : "开启后可生成邀请链接，让其他成员在这台电脑上协作处理对话、文件和终端。对方不能修改设备设置、查看日志或管理 Agent。"
                )
            }

            if sharingOn {
                Section("协作者") {
                    if loading && shares.isEmpty {
                        HStack(spacing: 10) {
                            WebSpinner(size: 14)
                            Text("加载中…")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    } else if shares.isEmpty {
                        Text("还没有已加入的协作者。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(shares) { member in
                            let displayName = member.guestDisplayName.isEmpty
                                ? (member.guestEmail ?? member.guestUserID)
                                : member.guestDisplayName
                            let joinedText = parseISO(member.createdAt).map { Self.shortDateFormatter.string(from: $0) } ?? member.createdAt
                            let hint = [member.guestEmail, "加入于 \(joinedText)"]
                                .compactMap { $0 }
                                .filter { !$0.isEmpty }
                                .joined(separator: " · ")

                            HStack(spacing: 12) {
                                AccountAvatarView(
                                    displayName: displayName,
                                    avatarURL: member.guestAvatar.flatMap(URL.init(string:)),
                                    size: 30
                                )
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(displayName)
                                            .font(.body)
                                            .foregroundStyle(.primary)
                                            .lineLimit(1)
                                        Text("协作者")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(.secondary)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                                        if let connected = member.connected {
                                            HStack(spacing: 4) {
                                                Circle()
                                                    .fill(
                                                        connected
                                                            ? AppTheme.statusPositive
                                                            : AppTheme.mutedForeground(colorScheme).opacity(0.45)
                                                    )
                                                    .frame(width: 6, height: 6)
                                                Text(
                                                    connected
                                                        ? ((member.activeConnections ?? 0) > 1
                                                            ? "已连接 · \(member.activeConnections ?? 0)"
                                                            : "已连接")
                                                        : "未连接"
                                                )
                                                .font(.caption2.weight(connected ? .medium : .regular).monospacedDigit())
                                                .foregroundStyle(connected ? .primary : .secondary)
                                                .lineLimit(1)
                                            }
                                        }
                                    }
                                    if !hint.isEmpty {
                                        Text(hint)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 8)
                                Button("移除", role: .destructive) {
                                    removeTarget = member
                                }
                                .font(.subheadline.weight(.medium))
                                .buttonStyle(.plain)
                                .foregroundStyle(.red)
                                .disabled(disabling)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }

                Section("有效的分享链接") {
                    if loading && invites.isEmpty {
                        HStack(spacing: 10) {
                            WebSpinner(size: 14)
                            Text("加载中…")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                        }
                    } else if invites.isEmpty {
                        Text("没有有效的分享链接。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(invites) { invite in
                            let busy = revokingInviteID == invite.inviteID
                            let expiryText = parseISO(invite.expiresAt).map { Self.expiryDateFormatter.string(from: $0) } ?? invite.expiresAt
                            let title = DeviceSharingPolicy.inviteTitle(
                                expiresAtText: expiryText,
                                inviteeEmail: invite.inviteeEmail
                            )
                            let subtitle = DeviceSharingPolicy.inviteAcceptanceSummary(useCount: invite.useCount)

                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(title)
                                        .font(.body)
                                        .foregroundStyle(.primary)
                                        .lineLimit(2)
                                    Text(subtitle)
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 8)
                                Button(role: .destructive) {
                                    Task { await revokeInvite(invite.inviteID) }
                                } label: {
                                    if busy {
                                        WebSpinner(size: 13)
                                    } else {
                                        Text("撤销")
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(.red)
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(busy || disabling)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }
        }
        .animation(.snappy(duration: 0.24), value: sharingOn)
        .task(id: deviceID) {
            userEnabled = false
            loaded = false
            createSheetOpen = false
            createdShareURL = nil
            disableConfirmOpen = false
            #if DEBUG
            if await applyDebugPreviewIfRequested() { return }
            #endif
            await loadShares()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                guard !Task.isCancelled else { break }
                if !disabling && !removing && !creating && revokingInviteID == nil {
                    await loadShares(silent: true)
                }
            }
        }
        .refreshable {
            await loadShares()
        }
        .sheet(isPresented: $createSheetOpen) {
            CreateShareLinkSheet(
                expiryHours: $expiryHours,
                creating: creating,
                createdShareURL: $createdShareURL,
                onCreate: { await createInvite() },
                onCopy: { url in
                    UIPasteboard.general.string = url
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    navigation.showToast("已复制邀请链接。", tone: "success")
                }
            )
            .tint(.primary)
        }
        .alert("关闭这台电脑的共享？", isPresented: $disableConfirmOpen) {
            Button("取消", role: .cancel) {}
            Button("关闭共享", role: .destructive) {
                Task { await confirmDisableAll() }
            }
            .disabled(disabling)
        } message: {
            Text("关闭后将立即断开并移除所有已加入的协作者，并撤销全部有效邀请链接。再次开启时需重新生成链接邀请。")
        }
        .alert(
            "移除协作者「\(removeTarget?.guestDisplayName ?? removeTarget?.guestEmail ?? "")」？",
            isPresented: Binding(
                get: { removeTarget != nil },
                set: { if !$0 && !removing { removeTarget = nil } }
            )
        ) {
            Button("取消", role: .cancel) { removeTarget = nil }
            Button("移除协作者", role: .destructive) {
                Task { await confirmRemoveMember() }
            }
            .disabled(removing)
        } message: {
            Text("移除后，对方将立即断开连接并无法再访问这台电脑上的对话、文件和终端。")
        }
    }

    #if DEBUG
    private func applyDebugPreviewIfRequested() async -> Bool {
        guard let mode = ProcessInfo.processInfo.environment["AA_DEBUG_SHARE_PREVIEW"], !mode.isEmpty else {
            return false
        }
        loading = false
        loaded = true
        loadError = nil
        switch mode {
        case "off":
            shares = []
            invites = []
            userEnabled = false
        case "active":
            shares = [
                DeviceShareMemberView(
                    shareID: "shr_demo_1",
                    deviceID: deviceID,
                    guestUserID: "usr_demo_alice",
                    guestEmail: "alice@example.com",
                    guestDisplayName: "Alice",
                    createdAt: "2026-12-10T08:00:00Z",
                    connected: true,
                    activeConnections: 2
                ),
                DeviceShareMemberView(
                    shareID: "shr_demo_2",
                    deviceID: deviceID,
                    guestUserID: "usr_demo_bob",
                    guestEmail: "bob@example.com",
                    guestDisplayName: "Bob",
                    createdAt: "2026-12-12T10:30:00Z",
                    connected: false,
                    activeConnections: 0
                ),
            ]
            invites = [
                DeviceShareInviteView(
                    inviteID: "inv_demo_1",
                    deviceID: deviceID,
                    inviteeEmail: nil,
                    maxUses: 20,
                    useCount: 2,
                    expiresAt: "2026-12-20T21:00:00Z",
                    createdAt: "2026-12-13T12:00:00Z"
                ),
                DeviceShareInviteView(
                    inviteID: "inv_demo_2",
                    deviceID: deviceID,
                    inviteeEmail: "legacy@example.com",
                    maxUses: 1,
                    useCount: 0,
                    expiresAt: "2026-12-14T21:00:00Z",
                    createdAt: "2026-12-13T12:30:00Z"
                ),
            ]
        case "create_sheet":
            shares = []
            invites = []
            userEnabled = true
            createdShareURL = nil
            try? await Task.sleep(for: .milliseconds(550))
            createSheetOpen = true
        case "created_sheet":
            shares = []
            invites = []
            userEnabled = true
            createdShareURL = "https://anywhere.example.com/share/accept?token=shr_tok_demo_9f8a7b6c5d4e"
            try? await Task.sleep(for: .milliseconds(550))
            createSheetOpen = true
        default:
            return false
        }
        return true
    }
    #endif

    private func loadShares(silent: Bool = false) async {
        if !silent {
            loading = true
            loadError = nil
        }
        defer {
            if !silent { loading = false }
        }
        do {
            let res = try await workspace.kernel.auth.listDeviceShares(deviceID: deviceID)
            shares = res.shares
            invites = res.invites
            loaded = true
        } catch {
            if !silent {
                loadError = error.localizedDescription
            }
        }
    }

    private func confirmDisableAll() async {
        guard !disabling else { return }
        disabling = true
        defer { disabling = false }

        let shareTargets = shares
        let inviteTargets = invites
        let auth = workspace.kernel.auth
        let targetDeviceID = deviceID

        enum OpResult: Sendable {
            case shareSuccess(deviceNotified: Bool)
            case inviteSuccess
            case failure(String)
        }

        let results: [OpResult] = await withTaskGroup(of: OpResult.self) { group in
            for share in shareTargets {
                let shareID = share.shareID
                group.addTask {
                    do {
                        let res = try await auth.revokeDeviceShare(deviceID: targetDeviceID, shareID: shareID)
                        return .shareSuccess(deviceNotified: res.deviceNotified)
                    } catch {
                        return .failure(error.localizedDescription)
                    }
                }
            }
            for invite in inviteTargets {
                let inviteID = invite.inviteID
                group.addTask {
                    do {
                        _ = try await auth.revokeDeviceShareInvite(deviceID: targetDeviceID, inviteID: inviteID)
                        return .inviteSuccess
                    } catch {
                        return .failure(error.localizedDescription)
                    }
                }
            }
            var collected: [OpResult] = []
            for await item in group {
                collected.append(item)
            }
            return collected
        }

        if let firstFailure = results.compactMap({ item -> String? in
            if case .failure(let msg) = item { return msg }
            return nil
        }).first {
            await loadShares()
            navigation.showToast(firstFailure, tone: "error")
            return
        }

        let anyDeferredOffline = isEncrypted && results.contains { item in
            if case .shareSuccess(let notified) = item { return !notified }
            return false
        }
        shares = []
        invites = []
        userEnabled = false
        disableConfirmOpen = false
        if anyDeferredOffline {
            navigation.showToast("已关闭共享。若设备当前离线，已配对的协作者将在设备下次上线时彻底清理。", tone: "info")
        } else {
            navigation.showToast("已关闭共享，并清空全部协作者与邀请链接。", tone: "success")
        }
    }

    private func createInvite() async {
        guard !creating else { return }
        creating = true
        defer { creating = false }
        do {
            let res = try await workspace.kernel.auth.createDeviceShareInvite(
                deviceID: deviceID,
                request: DeviceSharingPolicy.makeReusableInviteRequest(expiresInHours: expiryHours)
            )
            createdShareURL = res.shareURL
            invites.removeAll { $0.inviteID == res.invite.inviteID }
            invites.insert(res.invite, at: 0)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            navigation.showToast("已生成分享链接。", tone: "success")
        } catch {
            navigation.showToast(error.localizedDescription, tone: "error")
        }
    }

    private func revokeInvite(_ inviteID: String) async {
        guard revokingInviteID == nil else { return }
        revokingInviteID = inviteID
        defer { revokingInviteID = nil }
        do {
            _ = try await workspace.kernel.auth.revokeDeviceShareInvite(deviceID: deviceID, inviteID: inviteID)
            invites.removeAll { $0.inviteID == inviteID }
            navigation.showToast("已撤销分享链接。", tone: "success")
        } catch {
            navigation.showToast(error.localizedDescription, tone: "error")
        }
    }

    private func confirmRemoveMember() async {
        guard let target = removeTarget, !removing else { return }
        let displayName = target.guestDisplayName.isEmpty
            ? (target.guestEmail ?? target.guestUserID)
            : target.guestDisplayName
        removing = true
        defer { removing = false }
        do {
            let res = try await workspace.kernel.auth.revokeDeviceShare(deviceID: deviceID, shareID: target.shareID)
            shares.removeAll { $0.shareID == target.shareID }
            removeTarget = nil
            if isEncrypted && !res.deviceNotified {
                navigation.showToast("已移除「\(displayName)」。若设备当前离线，将在设备下次上线时彻底清理对方加密配对。", tone: "info")
            } else {
                navigation.showToast("已移除协作者「\(displayName)」。", tone: "success")
            }
        } catch {
            navigation.showToast(error.localizedDescription, tone: "error")
        }
    }
}

// MARK: - Collaborator Shared Device General View (`设备设置 › 通用`)

private struct SharedDeviceGeneralView: View {
    @Bindable var workspace: WorkspaceStore
    @Bindable var navigation: NavigationStore
    let deviceID: String
    let onLeftShare: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var confirmsLeave = false
    @State private var leaving = false

    private var device: ListDevicesResponseDeviceRecord? {
        workspace.devices.first(where: { $0.id == deviceID })
    }

    private var deviceName: String {
        workspace.resolveDeviceDisplayName(deviceID: deviceID)
    }

    private var ownerName: String {
        device?.trimmedOwnerDisplayName ?? "共享设备"
    }

    private var activeSwatch: DevicePalette.Swatch {
        DevicePalette.resolve(deviceID: deviceID, customColorID: device?.color)
    }

    private var hasLocalColorOverride: Bool {
        workspace.localSharedDeviceColor(for: deviceID) != nil
    }

    private static let swatchColumns = Array(repeating: GridItem(.flexible(), spacing: 10), count: 8)

    var body: some View {
        WebAlignedList {
            Section {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("设备名称")
                            .font(.body)
                            .foregroundStyle(.primary)
                        Text("由 \(ownerName) 共享")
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

                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("设备标识色")
                                .font(.body)
                                .foregroundStyle(.primary)
                            Text("仅在当前设备上显示，不会修改对方设备配置。")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 8)
                        Text(activeSwatch.label)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    LazyVGrid(columns: Self.swatchColumns, spacing: 10) {
                        ForEach(DevicePalette.all) { swatch in
                            let selected = swatch.id == activeSwatch.id
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                workspace.setLocalSharedDeviceColor(swatch.id, for: deviceID)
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
                            .accessibilityLabel(swatch.label)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }

                    if hasLocalColorOverride {
                        Button("恢复默认颜色") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            workspace.setLocalSharedDeviceColor(nil, for: deviceID)
                        }
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.secondary)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.vertical, 4)
            }

            if let device {
                Section("设备信息") {
                    LabeledContent("状态", value: device.presence == "online" ? "在线" : "离线")
                    LabeledContent("平台", value: Self.formatPlatform(device.platform))
                    LabeledContent("保护级别", value: device.modeHint == "encrypted" ? "端到端加密" : "标准保护")
                    if !device.connectorVersion.isEmpty {
                        LabeledContent("服务版本", value: device.connectorVersion)
                    }
                }
            }

            Section {
                Button(role: .destructive) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    confirmsLeave = true
                } label: {
                    HStack(spacing: 10) {
                        if leaving {
                            WebSpinner(size: 14)
                        } else {
                            Image(systemName: "rectangle.portrait.and.arrow.right")
                                .font(.system(size: 16, weight: .medium))
                                .foregroundStyle(.red)
                                .frame(width: 22, alignment: .center)
                        }
                        Text(leaving ? "正在退出共享…" : "退出共享")
                            .font(.body)
                            .foregroundStyle(.red)
                    }
                    .padding(.vertical, 2)
                }
                .disabled(leaving)
            } footer: {
                Text("退出后将从设备列表中移除这台电脑，如需再次访问需要对方重新邀请。")
            }
        }
        .alert("退出「\(deviceName)」的共享？", isPresented: $confirmsLeave) {
            Button("取消", role: .cancel) {}
            Button("退出共享", role: .destructive) {
                Task { await performLeave() }
            }
            .disabled(leaving)
        } message: {
            Text("退出后你将无法再访问这台电脑，本端保存的加密配对记录也会一并清除。")
        }
    }

    private func performLeave() async {
        guard !leaving else { return }
        leaving = true
        defer { leaving = false }
        do {
            try await workspace.leaveSharedDevice(deviceID: deviceID)
            navigation.showToast("已退出「\(deviceName)」的共享。", tone: "success")
            onLeftShare()
        } catch {
            navigation.showToast(error.localizedDescription, tone: "error")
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
