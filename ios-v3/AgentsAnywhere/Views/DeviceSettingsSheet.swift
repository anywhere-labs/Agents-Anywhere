// Native `NavigationStack` × Pre-warmed Headerless Native-Scrolled Web Sections + Native Hidden Recovery
// for Device Settings:
// - Level 0 (Root): Web-v3 monochrome Lucide section list (`通用`, `远程与加密`, `外部控制`, `已隐藏`) with a
//   clean device-name section header (zero wasted blank top row). Simultaneously pre-warms ONE shared opaque
//   `WKWebView` behind the root list so tapping any web-backed section pushes instantaneously without a spinner.
// - Level 1 (Pushed section): Native `NavigationStack` owns the slide-push transition, top-left Liquid Glass `<`
//   Back button, interactive edge swipe-back gesture, centered section title, and top-right `[×]` close button.
//   `通用` / `远程与加密` / `外部控制` render in the shared pre-warmed `WKWebView`; `已隐藏` renders natively in
//   SwiftUI (`DeviceHiddenItemsView`) directly over `AppModel`'s merged projects & sessions so both standard and
//   end-to-end encrypted devices can view and recover hidden projects and conversations identically to Web v3.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit

enum DeviceSettingsSection: String, CaseIterable, Identifiable, Hashable {
    case general
    case encryption
    case permissions
    case hidden

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: return "通用"
        case .encryption: return "远程与加密"
        case .permissions: return "外部控制"
        case .hidden: return "已隐藏"
        }
    }

    var symbol: String {
        switch self {
        case .general: return "sliders.horizontal"
        case .encryption: return "checkmark.shield"
        case .permissions: return "bolt"
        case .hidden: return "eye.slash"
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
    @Bindable var model: AppModel
    let request: DeviceSettingsRequest

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme

    @State private var path: [DeviceSettingsSection] = []
    @State private var didSeedInitialSection = false
    @State private var confirmsUnpair = false
    @State private var webHost: PrewarmedSettingsWebHost

    init(model: AppModel, request: DeviceSettingsRequest) {
        self.model = model
        self.request = request
        _webHost = State(initialValue: PrewarmedSettingsWebHost(model: model))
    }

    private var device: ListDevicesResponseDeviceRecord? {
        model.devices.first(where: { $0.id == request.deviceID })
    }

    private var deviceName: String {
        model.resolveDeviceDisplayName(deviceID: request.deviceID)
    }

    private var isEncrypted: Bool {
        device?.modeHint == "encrypted"
    }

    private var visibleSections: [DeviceSettingsSection] {
        // Remote encrypted devices never expose external cloud MCP (mirrors Web `device-settings-dialog.tsx`),
        // while `已隐藏` is always available for both standard and encrypted devices.
        isEncrypted ? [.general, .encryption, .hidden] : [.general, .encryption, .permissions, .hidden]
    }

    private var hiddenCount: Int {
        let items = model.hiddenItems(for: request.deviceID)
        return items.hiddenProjects.count + items.hiddenSessions.count
    }

    private var prewarmWebSection: DeviceSettingsSection {
        guard let initial = request.initialSection, initial != .hidden, visibleSections.contains(initial) else {
            return .general
        }
        return initial
    }

    private func symbol(for section: DeviceSettingsSection) -> String {
        if section == .encryption && isEncrypted {
            return "lock"
        }
        return section.symbol
    }

    private func route(for section: DeviceSettingsSection) -> BridgeRoute {
        let devicesJSON: JSONValue? = {
            guard let data = try? JSONEncoder().encode(model.devices),
                  let val = try? JSONValue(json: data)
            else { return nil }
            return val
        }()
        return BridgeRoute(
            kind: "device_settings",
            deviceID: request.deviceID,
            tab: section.rawValue,
            encrypted: isEncrypted,
            paired: isEncrypted ? model.isDevicePaired(request.deviceID) : nil,
            userID: model.currentUser?.id,
            devices: devicesJSON
        )
    }

    var body: some View {
        NavigationStack(path: $path) {
            WebAlignedList {
                if let device, model.isDeviceDowngraded(device) {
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
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                dismiss()
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                    model.requestNormalModeFallbackPrompt(deviceID: device.id)
                                }
                            } label: {
                                Text("以标准保护重新连接")
                                    .font(.subheadline.weight(.medium))
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 8)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.orange)
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section {
                    ForEach(visibleSections) { section in
                        NavigationLink(value: section) {
                            HStack(spacing: 12) {
                                AppSymbol(symbol(for: section), size: 18)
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
                                isPaired: model.isDevicePaired(device.id),
                                isDowngradeProblem: model.isDeviceDowngraded(device),
                                compactLeading: true
                            )
                        }
                        Text(deviceName)
                            .textCase(nil)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    .listRowInsets(EdgeInsets(top: 0, leading: 2, bottom: 10, trailing: 0))
                }

                if isEncrypted && model.isDevicePaired(request.deviceID) {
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
            }
            .contentMargins(.top, 4, for: .scrollContent)
            .background {
                // Pre-warm WebView + `useDevice(deviceId)` immediately on sheet open behind the opaque list.
                SettingsWebPrewarmAnchor(
                    host: webHost,
                    initialRoute: route(for: prewarmWebSection)
                )
                .allowsHitTesting(false)
                .accessibilityHidden(true)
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
                    DeviceHiddenItemsView(model: model, deviceID: request.deviceID)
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
                if let dev = device, model.isDeviceAccessible(dev) {
                    Task { await model.refreshDeviceProjects(deviceID: request.deviceID) }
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
                    await model.removeLocalDeviceTrust(request.deviceID)
                    dismiss()
                }
            }
        } message: {
            Text("将立即断开与该设备的加密连接并清除本地信任与缓存。以后重新核对 8 位安全码即可再次连接。")
        }
        .onDisappear {
            webHost.teardown()
            Task { [model, deviceID = request.deviceID] in
                await model.refreshDeviceMetadata(deviceID: deviceID)
            }
        }
    }
}

// MARK: - Native Hidden Projects & Conversations Recovery View

/// 1:1 native SwiftUI counterpart to the `hidden` section of Web v3 `device-settings-dialog.tsx`.
private struct DeviceHiddenItemsView: View {
    @Bindable var model: AppModel
    let deviceID: String

    @Environment(\.colorScheme) private var colorScheme
    @State private var restoringKey: String?
    @State private var errorMessage: String?

    private var device: ListDevicesResponseDeviceRecord? {
        model.devices.first(where: { $0.id == deviceID })
    }

    private var deviceOnline: Bool {
        device?.presence == "online"
    }

    private var deviceAccessible: Bool {
        guard let device else { return false }
        return model.isDeviceAccessible(device)
    }

    private var hiddenItems: (hiddenProjects: [HiddenProjectEntry], hiddenSessions: [HiddenSessionEntry]) {
        model.hiddenItems(for: deviceID)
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
            } else if let device, model.isDeviceDowngraded(device) {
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
                            model.requestNormalModeFallbackPrompt(deviceID: device.id)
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
            async let projectsRefresh: Void = model.refreshDeviceProjects(deviceID: deviceID)
            async let sessionsRefresh: Void = model.refreshDeviceSessionsDirect(deviceID: deviceID)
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
            try await model.unhideProject(deviceID: deviceID, projectID: projectID)
            model.showToast("已恢复显示。", tone: "success")
        } catch {
            errorMessage = error.localizedDescription
            model.showToast(error.localizedDescription, tone: "error")
        }
    }

    private func restoreSession(_ sessionID: String) async {
        let key = "sess:\(sessionID)"
        restoringKey = key
        errorMessage = nil
        defer { restoringKey = nil }
        do {
            let restoredParent = try await model.setSessionHidden(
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
                model.showToast("已恢复显示，所属项目「\(parentName)」已同步恢复。", tone: "success")
            } else {
                model.showToast("对话已恢复显示。", tone: "success")
            }
        } catch {
            errorMessage = error.localizedDescription
            model.showToast(error.localizedDescription, tone: "error")
        }
    }
}
