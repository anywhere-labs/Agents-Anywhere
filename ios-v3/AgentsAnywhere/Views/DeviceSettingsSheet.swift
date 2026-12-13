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
    case sharing
    case hidden

    var id: String { rawValue }

    var title: String {
        switch self {
        case .general: return "通用"
        case .encryption: return "远程与加密"
        case .permissions: return "外部控制"
        case .sharing: return "分享"
        case .hidden: return "已隐藏"
        }
    }

    var symbol: String {
        switch self {
        case .general: return "sliders.horizontal"
        case .encryption: return "checkmark.shield"
        case .permissions: return "bolt"
        case .sharing: return "person.2"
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

    private var isShared: Bool {
        device?.isShared == true
    }

    private var sharedOwnerName: String {
        device?.trimmedOwnerDisplayName ?? "共享设备"
    }

    private var visibleSections: [DeviceSettingsSection] {
        // Collaborators on shared devices only see General (read-only name + local color + leave share),
        // Remote & Encryption (only if encrypted), and Hidden. Owners see Sharing as well.
        if isShared {
            return isEncrypted ? [.general, .encryption, .hidden] : [.general, .hidden]
        }
        return isEncrypted
            ? [.general, .encryption, .sharing, .hidden]
            : [.general, .encryption, .permissions, .sharing, .hidden]
    }

    private var hiddenCount: Int {
        let items = model.hiddenItems(for: request.deviceID)
        return items.hiddenProjects.count + items.hiddenSessions.count
    }

    private func isNativeSection(_ section: DeviceSettingsSection) -> Bool {
        switch section {
        case .hidden, .sharing:
            return true
        case .general:
            return isShared
        case .encryption, .permissions:
            return false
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
                                Group {
                                    if section == .sharing {
                                        Image(systemName: "person.2")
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
                                isPaired: model.isDevicePaired(device.id),
                                isDowngradeProblem: model.isDeviceDowngraded(device),
                                compactLeading: true
                            )
                        }
                        Text(isShared ? "\(deviceName) · 由 \(sharedOwnerName) 共享" : deviceName)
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
                    DeviceHiddenItemsView(model: model, deviceID: request.deviceID)
                        .navigationTitle(section.title)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .topBarTrailing) {
                                SheetCloseButton { dismiss() }
                            }
                        }
                } else if section == .sharing {
                    DeviceShareSettingsView(
                        model: model,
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
                } else if section == .general && isShared {
                    SharedDeviceGeneralView(
                        model: model,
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

// MARK: - Owner Device Sharing Management (`设备设置 › 分享`)

private struct DeviceShareSettingsView: View {
    @Bindable var model: AppModel
    let deviceID: String
    let isEncrypted: Bool

    @Environment(\.colorScheme) private var colorScheme

    @State private var loading = true
    @State private var loadError: String?
    @State private var shares: [DeviceShareMemberView] = []
    @State private var invites: [DeviceShareInviteView] = []

    @State private var emailInput = ""
    @State private var expiryHours = 168
    @State private var maxUses = 1
    @State private var creating = false
    @State private var latestShareURL: String?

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
                TextField("留空则任何收到链接的人都可接受", text: $emailInput)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .disabled(creating)

                Picker("链接有效期", selection: $expiryHours) {
                    Text("1 小时").tag(1)
                    Text("24 小时").tag(24)
                    Text("7 天").tag(168)
                    Text("30 天").tag(720)
                }
                .disabled(creating)

                Picker("最多使用次数", selection: $maxUses) {
                    Text("1 次").tag(1)
                    Text("5 次").tag(5)
                    Text("10 次").tag(10)
                }
                .disabled(creating)

                Button {
                    Task { await createInvite() }
                } label: {
                    HStack(spacing: 8) {
                        if creating {
                            WebSpinner(size: 14)
                        } else {
                            AppSymbol("link", size: 16)
                        }
                        Text(creating ? "正在创建…" : "创建邀请链接")
                            .font(.body.weight(.medium))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 2)
                }
                .disabled(creating)
            } header: {
                Text("新建邀请链接")
            } footer: {
                Text("限定接收人邮箱为可选项。接受邀请的协作者可以参与对话、浏览文件与终端，但无法修改设备设置或查看运行日志。")
            }

            if let shareURL = latestShareURL {
                Section("邀请链接（请仅发给可信任的人）") {
                    Text(shareURL)
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .lineLimit(3)

                    HStack(spacing: 12) {
                        Button {
                            UIPasteboard.general.string = shareURL
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            model.showToast("已复制邀请链接。", tone: "success")
                        } label: {
                            Label("复制链接", systemImage: "doc.on.doc")
                                .font(.subheadline.weight(.medium))
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)

                        if let url = URL(string: shareURL) {
                            ShareLink(item: url) {
                                Label("分享", systemImage: "square.and.arrow.up")
                                    .font(.subheadline.weight(.medium))
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }

            Section("协作者") {
                if loading && shares.isEmpty {
                    HStack(spacing: 10) {
                        WebSpinner(size: 14)
                        Text("加载中…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                } else if let loadError, shares.isEmpty {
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
                } else if shares.isEmpty {
                    Text("还没有与任何人共享这台电脑。")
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
                        }
                        .padding(.vertical, 2)
                    }
                }
            }

            Section("待使用的邀请链接") {
                if loading && invites.isEmpty {
                    HStack(spacing: 10) {
                        WebSpinner(size: 14)
                        Text("加载中…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                } else if loadError != nil && invites.isEmpty {
                    Text("无法加载邀请链接列表。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else if invites.isEmpty {
                    Text("没有有效的邀请链接。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(invites) { invite in
                        let busy = revokingInviteID == invite.inviteID
                        let label = invite.inviteeEmail.map { "仅限 \($0)" } ?? "不限接收人"
                        let expiryText = parseISO(invite.expiresAt).map { Self.expiryDateFormatter.string(from: $0) } ?? invite.expiresAt
                        let hint = "已使用 \(invite.useCount)/\(invite.maxUses) 次 · 有效期至 \(expiryText)"

                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(label)
                                    .font(.body)
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Text(hint)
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
                            .disabled(busy)
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
        }
        .task(id: deviceID) {
            await loadShares()
        }
        .refreshable {
            await loadShares()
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

    private func loadShares() async {
        loading = true
        loadError = nil
        defer { loading = false }
        do {
            let res = try await model.auth.listDeviceShares(deviceID: deviceID)
            shares = res.shares
            invites = res.invites
        } catch {
            loadError = error.localizedDescription
        }
    }

    private func createInvite() async {
        guard !creating else { return }
        creating = true
        defer { creating = false }
        let trimmed = emailInput.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let res = try await model.auth.createDeviceShareInvite(
                deviceID: deviceID,
                request: CreateShareInviteRequest(
                    inviteeEmail: trimmed.isEmpty ? nil : trimmed,
                    expiresInHours: expiryHours,
                    maxUses: maxUses
                )
            )
            latestShareURL = res.shareURL
            emailInput = ""
            invites.removeAll { $0.inviteID == res.invite.inviteID }
            invites.insert(res.invite, at: 0)
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            model.showToast("已创建邀请链接。", tone: "success")
        } catch {
            model.showToast(error.localizedDescription, tone: "error")
        }
    }

    private func revokeInvite(_ inviteID: String) async {
        guard revokingInviteID == nil else { return }
        revokingInviteID = inviteID
        defer { revokingInviteID = nil }
        do {
            _ = try await model.auth.revokeDeviceShareInvite(deviceID: deviceID, inviteID: inviteID)
            invites.removeAll { $0.inviteID == inviteID }
            model.showToast("已撤销邀请链接。", tone: "success")
        } catch {
            model.showToast(error.localizedDescription, tone: "error")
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
            let res = try await model.auth.revokeDeviceShare(deviceID: deviceID, shareID: target.shareID)
            shares.removeAll { $0.shareID == target.shareID }
            removeTarget = nil
            if isEncrypted && !res.deviceNotified {
                model.showToast("已移除「\(displayName)」。若设备当前离线，将在设备下次上线时彻底清理对方加密配对。", tone: "info")
            } else {
                model.showToast("已移除协作者「\(displayName)」。", tone: "success")
            }
        } catch {
            model.showToast(error.localizedDescription, tone: "error")
        }
    }
}

// MARK: - Collaborator Shared Device General View (`设备设置 › 通用`)

private struct SharedDeviceGeneralView: View {
    @Bindable var model: AppModel
    let deviceID: String
    let onLeftShare: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @State private var confirmsLeave = false
    @State private var leaving = false

    private var device: ListDevicesResponseDeviceRecord? {
        model.devices.first(where: { $0.id == deviceID })
    }

    private var deviceName: String {
        model.resolveDeviceDisplayName(deviceID: deviceID)
    }

    private var ownerName: String {
        device?.trimmedOwnerDisplayName ?? "共享设备"
    }

    private var activeSwatch: DevicePalette.Swatch {
        DevicePalette.resolve(deviceID: deviceID, customColorID: device?.color)
    }

    private var hasLocalColorOverride: Bool {
        model.localSharedDeviceColor(for: deviceID) != nil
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
                                model.setLocalSharedDeviceColor(swatch.id, for: deviceID)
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
                            model.setLocalSharedDeviceColor(nil, for: deviceID)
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
                        LabeledContent("Connector", value: device.connectorVersion)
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
            try await model.leaveSharedDevice(deviceID: deviceID)
            model.showToast("已退出「\(deviceName)」的共享。", tone: "success")
            onLeftShare()
        } catch {
            model.showToast(error.localizedDescription, tone: "error")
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
