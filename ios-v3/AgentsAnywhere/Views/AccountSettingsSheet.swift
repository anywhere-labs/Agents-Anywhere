// Rebuilt iOS Settings Sheet combining:
//   1. Web v3's exact section layering (`常规`, `通知`, `模型供应商`, `账户与配额`, `云盘存储`, `已授权应用`, `加密与信任`, `关于`)
//   2. V2's `.insetGrouped` visual & structural patterns (`AccountAvatarView(..., size: 60)` hero with
//      `.listRowSeparator(.hidden)`, `SettingsRow`, `.tint(.green)` `Toggle`s, `.settingsPage(...)` subpage chrome,
//      `InlineSelectionButton` pickers, `SheetCloseToolbar`, and centered `Agents Anywhere · <version>` footer)
//   3. Embedded opaque `WKWebView` subpage (`chrome.route.kind == "providers"`) directly reusing Web's
//      `<AccountProvidersSettings />` BYOK cloud sync, passphrase protection, and batch push to online devices.

import AAClientCore
import CryptoKit
import MeshCall
import SwiftUI
import UIKit
import UserNotifications
import WebKit

// MARK: - V2 Settings Chrome Primitives

private struct SettingsCloseKey: EnvironmentKey {
    static let defaultValue: () -> Void = {}
}

extension EnvironmentValues {
    var closeSettings: () -> Void {
        get { self[SettingsCloseKey.self] }
        set { self[SettingsCloseKey.self] = newValue }
    }
}

private struct SettingsPageChrome: ViewModifier {
    let title: String
    @Environment(\.closeSettings) private var close

    func body(content: Content) -> some View {
        content
            .listStyle(.insetGrouped)
            .webAlignedListStyle()
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    SheetCloseButton(action: close)
                }
            }
    }
}

extension View {
    func settingsPage(_ title: String) -> some View {
        modifier(SettingsPageChrome(title: title))
    }
}

/// Bilingual LAN-only Settings copy aligned with `docs/v3/lan-mode-spec.md`.
private enum LanSettingsCopy {
    private static var isEnglish: Bool {
        if let preferred = Locale.preferredLanguages.first?.lowercased() {
            if preferred.hasPrefix("en") { return true }
            if preferred.hasPrefix("zh") { return false }
        }
        return Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") == true
    }

    static var deviceSettings: String {
        isEnglish ? "Device Settings" : "设备设置"
    }

    static var disconnect: String {
        isEnglish ? "Disconnect" : "断开连接"
    }

    static var cancel: String {
        isEnglish ? "Cancel" : "取消"
    }

    static var disconnectFooterHint: String {
        isEnglish
            ? "To sign in to an account or connect to another device, disconnect from this device first."
            : "若要登录账号或连接其他设备使用，请先断开此设备的连接。"
    }

    static func disconnectConfirmTitle(deviceName: String) -> String {
        isEnglish ? "Disconnect from \"\(deviceName)\"?" : "断开与「\(deviceName)」的连接？"
    }

    static var disconnectConfirmMessage: String {
        isEnglish
            ? "This disconnects the encrypted local network session and returns to the sign-in screen. Projects and conversations on the computer will not be deleted."
            : "将断开与这台电脑的局域网加密连接并清除本地连接状态，随后返回登录页。不会删除电脑上的项目和对话。"
    }
}

/// Bilingual Help Center labels aligned with `apple-ux-writing` (shared by Settings & Sign-In).
enum HelpCenterCopy {
    private static var isEnglish: Bool {
        if let preferred = Locale.preferredLanguages.first?.lowercased() {
            if preferred.hasPrefix("en") { return true }
            if preferred.hasPrefix("zh") { return false }
        }
        return Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") == true
    }

    static var title: String {
        isEnglish ? "Help Center" : "帮助中心"
    }

    static var openInBrowserHint: String {
        isEnglish ? "Opens Help Center in your browser" : "在系统浏览器中打开帮助文档"
    }
}

/// Clean Web-v3-aligned monochrome settings row (`18pt` outline Lucide icon + title + optional muted value
/// + optional trailing symbol such as an external-link arrow), matching Web v3's restrained Settings sidebar.
struct SettingsRow: View {
    let title: String
    let symbol: String
    var value: String? = nil
    var trailingSymbol: String? = nil
    var iconTint: Color? = nil
    var useSystemSymbol: Bool = false

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        HStack(spacing: 12) {
            if useSystemSymbol {
                Image(systemName: symbol)
                    .font(.system(size: 16, weight: .regular))
                    .foregroundStyle(iconTint ?? AppTheme.mutedForeground(colorScheme))
                    .frame(width: 22, alignment: .center)
            } else {
                AppSymbol(symbol, size: 18)
                    .foregroundStyle(iconTint ?? AppTheme.mutedForeground(colorScheme))
                    .frame(width: 22, alignment: .center)
            }
            Text(title)
                .font(.body)
                .foregroundStyle(iconTint ?? .primary)
                .lineLimit(1)
            Spacer(minLength: 8)
            if let value, !value.isEmpty {
                Text(value)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            if let trailingSymbol {
                AppSymbol(trailingSymbol, size: 14)
                    .foregroundStyle(AppTheme.mutedForeground(colorScheme).opacity(0.65))
            }
        }
        .padding(.vertical, 2)
    }
}

// MARK: - Root Settings Sheet

private enum SettingsSubpageRoute: Hashable {
    case account
    case providers
    case providerNewCustom
    case providerEdit(profileID: String, title: String)
    case drive
    case apps
    case syncPin
    case general
    case appearance
    case chatFontSize
    case language
    case chatDetail
    case subagentDetail
    case sendWhileRunning
    case newSessionComposer
    case notifications
    case encryption
    case privacy
    case about

    init?(debugName: String) {
        switch debugName {
        case "account": self = .account
        case "providers": self = .providers
        case "providerNewCustom": self = .providerNewCustom
        case "drive": self = .drive
        case "apps": self = .apps
        case "syncPin": self = .syncPin
        case "general": self = .general
        case "appearance": self = .appearance
        case "chatFontSize": self = .chatFontSize
        case "language": self = .language
        case "chatDetail": self = .chatDetail
        case "subagentDetail": self = .subagentDetail
        case "sendWhileRunning": self = .sendWhileRunning
        case "newSessionComposer": self = .newSessionComposer
        case "notifications": self = .notifications
        case "encryption": self = .encryption
        case "privacy": self = .privacy
        case "about": self = .about
        default: return nil
        }
    }
}

struct AccountSettingsSheet: View {
    @Bindable var model: AppModel
    var onRequestPushPermission: () -> Void = {}

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.openURL) private var openURL

    @State private var path: [SettingsSubpageRoute] = []
    @State private var driveQuotaSummary: String?
    @State private var didApplyDebugSubpage = false
    @State private var confirmsLanDisconnect = false
    @State private var webHost: PrewarmedSettingsWebHost

    init(model: AppModel, onRequestPushPermission: @escaping () -> Void = {}) {
        self.model = model
        self.onRequestPushPermission = onRequestPushPermission
        _webHost = State(initialValue: PrewarmedSettingsWebHost(model: model))
    }

    private func providersRoute(tab: String, path: String? = nil) -> BridgeRoute {
        BridgeRoute(
            kind: "providers",
            tab: tab,
            path: path,
            userID: model.currentUser?.id,
            devices: model.devicesJsonForBridge()
        )
    }

    var body: some View {
        NavigationStack(path: $path) {
            WebAlignedList {
                // Standalone iOS-Settings-style Account Hero Card (taps into `账号`)
                if let me = model.currentUser {
                    Section {
                        NavigationLink(value: SettingsSubpageRoute.account) {
                            HStack(spacing: 14) {
                                AccountAvatarView(
                                    displayName: me.label,
                                    avatarURL: model.currentUserAvatarURL,
                                    size: 52
                                )
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(me.label)
                                        .font(.title3.weight(.semibold))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    if !me.email.isEmpty {
                                        Text(me.email)
                                            .font(.subheadline)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                    if let subtitle = accountHeroSubtitle(for: me) {
                                        Text(subtitle)
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .lineLimit(1)
                                    }
                                }
                                Spacer(minLength: 4)
                            }
                            .padding(.vertical, 4)
                        }
                    }

                    // Group 1 (when signed in): 账号与云端 — monochrome Lucide outline icons
                    Section("账号与云端") {
                        NavigationLink(value: SettingsSubpageRoute.providers) {
                            SettingsRow(title: "模型网关", symbol: "layers")
                        }

                        NavigationLink(value: SettingsSubpageRoute.drive) {
                            SettingsRow(title: "云端服务", symbol: "cloud", value: driveQuotaSummary)
                        }

                        NavigationLink(value: SettingsSubpageRoute.apps) {
                            SettingsRow(title: "授权应用", symbol: "key")
                        }

                        NavigationLink(value: SettingsSubpageRoute.syncPin) {
                            SettingsRow(title: "同步加密（PIN）", symbol: "lock")
                        }
                    }
                } else if let primaryHost = model.primaryLanHost {
                    let hostRecord = model.devices.first(where: { $0.id == primaryHost.deviceID })
                    let hostName = model.resolveDeviceDisplayName(deviceID: primaryHost.deviceID)
                    let hostOnline = (model.lanDirectPresence[primaryHost.deviceID] == "online")
                    let hostSwatch = DevicePalette.resolve(
                        deviceID: primaryHost.deviceID,
                        customColorID: hostRecord?.color ?? primaryHost.color
                    ).color(for: colorScheme)

                    Section {
                        VStack(alignment: .leading, spacing: 16) {
                            HStack(spacing: 12) {
                                ZStack(alignment: .bottomTrailing) {
                                    Image(systemName: "wifi")
                                        .font(.system(size: 17, weight: .semibold))
                                        .foregroundStyle(hostOnline ? .primary : .secondary)
                                        .frame(width: 36, height: 36)
                                        .background(AppTheme.secondaryFill(colorScheme), in: Circle())
                                    Circle()
                                        .fill(hostOnline ? hostSwatch : Color.secondary.opacity(0.45))
                                        .frame(width: 10, height: 10)
                                        .overlay(
                                            Circle().stroke(AppTheme.cardFill(colorScheme), lineWidth: 1.8)
                                        )
                                }
                                Text(hostName)
                                    .font(.title3.weight(.semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                            }

                            HStack(spacing: 10) {
                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    let targetID = primaryHost.deviceID
                                    dismiss()
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) {
                                        model.deviceSettingsTarget = DeviceSettingsRequest(
                                            deviceID: targetID,
                                            initialSection: nil
                                        )
                                    }
                                } label: {
                                    Text(LanSettingsCopy.deviceSettings)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(AppTheme.appBackground(colorScheme))
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 11)
                                        .background(AppTheme.primaryText(colorScheme), in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("settings.lan.deviceSettings")

                                Button {
                                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                    confirmsLanDisconnect = true
                                } label: {
                                    Text(LanSettingsCopy.disconnect)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 11)
                                        .background(AppTheme.secondaryFill(colorScheme), in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("settings.lan.disconnect")
                            }
                        }
                        .padding(.vertical, 6)
                    } footer: {
                        Text(LanSettingsCopy.disconnectFooterHint)
                    }
                }

                // Group 2: 此应用 — client-local settings, always visible offline & online
                Section {
                    NavigationLink(value: SettingsSubpageRoute.general) {
                        SettingsRow(title: "通用", symbol: "sliders.horizontal")
                    }

                    NavigationLink(value: SettingsSubpageRoute.notifications) {
                        SettingsRow(title: "通知", symbol: "bell", value: pushShortSummary)
                    }

                    NavigationLink(value: SettingsSubpageRoute.encryption) {
                        let pinnedCount = model.trust.allRecords().count
                        SettingsRow(
                            title: "高级",
                            symbol: "wrench",
                            value: pinnedCount > 0 ? "\(pinnedCount) 台已批准" : nil
                        )
                    }

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        openURL(model.helpCenterURL)
                    } label: {
                        SettingsRow(
                            title: HelpCenterCopy.title,
                            symbol: "checkmark.circle.badge.questionmark",
                            trailingSymbol: "arrow.up.right"
                        )
                        .contentShape(Rectangle())
                    }
                    .accessibilityHint(HelpCenterCopy.openInBrowserHint)
                    .accessibilityIdentifier("settings.helpCenter")

                    NavigationLink(value: SettingsSubpageRoute.about) {
                        HStack(spacing: 12) {
                            AppSymbol("info.circle", size: 18)
                                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                .frame(width: 22, alignment: .center)
                            Text("关于")
                                .font(.body)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            if model.updateState.hasUnignoredUpdate,
                               let latest = model.updateState.latestRelease {
                                HStack(spacing: 6) {
                                    Circle()
                                        .fill(AppUpdateCopy.indicatorColor)
                                        .frame(width: 7, height: 7)
                                    Text("发现 v\(latest.version)")
                                        .font(.subheadline.monospacedDigit())
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                }
                            } else {
                                Text(AppModel.currentAppVersion)
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .accessibilityIdentifier("settings.about")
                } header: {
                    Text("此应用")
                } footer: {
                    Text("Agents Anywhere · \(AppModel.currentAppVersion)")
                        .font(.footnote)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 16)
                }
            }
            .contentMargins(.top, 8, for: .scrollContent)
            .background {
                if model.currentUser != nil {
                    // Pre-warm WebView for `模型网关` / `同步加密（PIN）` as soon as Settings opens.
                    SettingsWebPrewarmAnchor(
                        host: webHost,
                        initialRoute: providersRoute(tab: "providers")
                    )
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    SheetCloseButton { dismiss() }
                }
            }
            .navigationDestination(for: SettingsSubpageRoute.self) { route in
                switch route {
                case .account:
                    AccountAndQuotaSettingsPage(model: model, onSignedOut: { dismiss() })
                case .providers:
                    EmbeddedProvidersSettingsPage(
                        host: webHost,
                        route: providersRoute(tab: "providers"),
                        fallbackTitle: "模型网关"
                    )
                case .providerNewCustom:
                    EmbeddedProvidersSettingsPage(
                        host: webHost,
                        route: providersRoute(tab: "new-custom"),
                        fallbackTitle: "新建自定义配置"
                    )
                case .providerEdit(let profileID, let title):
                    EmbeddedProvidersSettingsPage(
                        host: webHost,
                        route: providersRoute(tab: "edit", path: profileID),
                        fallbackTitle: title
                    )
                case .drive:
                    DriveStorageSettingsPage(model: model, onOpenDrive: {
                        model.destination = .drive(path: "/")
                        dismiss()
                    })
                case .apps:
                    AuthorizedAppsSettingsPage(model: model)
                case .syncPin:
                    EmbeddedProvidersSettingsPage(
                        host: webHost,
                        route: providersRoute(tab: "syncPin"),
                        fallbackTitle: "同步加密（PIN）"
                    )
                case .general:
                    GeneralSettingsPage(model: model)
                case .appearance:
                    AppearanceSettingsPage(model: model)
                case .chatFontSize:
                    ChatFontSizeSettingsPage(model: model)
                case .language:
                    SettingsLanguagePage()
                case .chatDetail:
                    ChatStepDetailSettingsPage(model: model, target: .chat)
                case .subagentDetail:
                    ChatStepDetailSettingsPage(model: model, target: .subagent)
                case .sendWhileRunning:
                    SendWhileRunningSettingsPage(model: model)
                case .newSessionComposer:
                    NewSessionComposerSettingsPage(model: model)
                case .notifications:
                    NotificationsSettingsPage(
                        model: model,
                        onRequestPushPermission: onRequestPushPermission
                    )
                case .encryption:
                    EncryptionAndTrustSettingsPage(model: model)
                case .privacy:
                    PrivacyPolicyContent()
                        .settingsPage(PrivacyPolicyCopy.title)
                case .about:
                    SettingsAboutPage(model: model)
                }
            }
            .refreshable {
                guard model.isSignedIn else { return }
                if let fresh = try? await model.auth.refreshCurrentUser(force: true) {
                    model.currentUser = fresh
                }
                await preloadDriveSummary()
            }
            .task {
                webHost.configureDismiss { dismiss() }
                webHost.configureNavigation { tab, routePath, slotID in
                    switch tab {
                    case "syncPin":
                        if path.last != .syncPin {
                            path.append(.syncPin)
                        }
                    case "new-custom":
                        if path.last != .providerNewCustom {
                            path.append(.providerNewCustom)
                        }
                    case "edit":
                        if let profileID = routePath, !profileID.isEmpty {
                            let target = SettingsSubpageRoute.providerEdit(
                                profileID: profileID,
                                title: (slotID?.isEmpty == false ? slotID! : "编辑配置")
                            )
                            if path.last != target {
                                path.append(target)
                            }
                        }
                    case "replace_edit":
                        if let profileID = routePath, !profileID.isEmpty {
                            let target = SettingsSubpageRoute.providerEdit(
                                profileID: profileID,
                                title: (slotID?.isEmpty == false ? slotID! : "编辑配置")
                            )
                            if path.last == .providerNewCustom {
                                path[path.count - 1] = target
                            } else if path.last != target {
                                path.append(target)
                            }
                        }
                    case "pop":
                        if !path.isEmpty {
                            path.removeLast()
                        }
                    default:
                        break
                    }
                }
                #if DEBUG
                if !didApplyDebugSubpage,
                   let raw = ProcessInfo.processInfo.environment["AA_DEBUG_SETTINGS_SUBPAGE"],
                   let target = SettingsSubpageRoute(debugName: raw)
                {
                    didApplyDebugSubpage = true
                    if [.appearance, .chatFontSize, .language, .chatDetail, .subagentDetail, .sendWhileRunning, .newSessionComposer].contains(target) {
                        path = [.general, target]
                    } else if target == .providerNewCustom {
                        path = [.providers, .providerNewCustom]
                    } else {
                        path = [target]
                    }
                }
                #endif
                if model.isSignedIn {
                    await preloadDriveSummary()
                }
            }
        }
        .environment(\.closeSettings, { dismiss() })
        .appSheetPresentation(.expanded)
        .onDisappear {
            webHost.teardown()
        }
        .alert(
            LanSettingsCopy.disconnectConfirmTitle(
                deviceName: model.primaryLanHost.map { model.resolveDeviceDisplayName(deviceID: $0.deviceID) } ?? ""
            ),
            isPresented: $confirmsLanDisconnect
        ) {
            Button(LanSettingsCopy.cancel, role: .cancel) {}
            Button(LanSettingsCopy.disconnect, role: .destructive) {
                Task {
                    await model.disconnectLanPrimaryHost()
                    dismiss()
                }
            }
        } message: {
            Text(LanSettingsCopy.disconnectConfirmMessage)
        }
    }

    private func accountHeroSubtitle(for user: UserView) -> String? {
        var parts: [String] = []
        if let host = URL(string: model.serverURLText)?.host, !host.isEmpty {
            parts.append(host)
        } else {
            parts.append(user.isAdmin == true ? "管理员" : "成员")
        }
        if let plan = user.plan, !plan.isEmpty {
            parts.append(plan.uppercased())
        }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var pushShortSummary: String {
        if model.isLanOnlyMode {
            if model.pipMonitor.isActive { return "画中画悬浮中" }
            if model.pipMonitorEnabled { return "画中画已开启" }
            return model.pushEnabledByUser ? "本地提醒" : "已关闭"
        }
        guard model.pushEnabledByUser else { return "已关闭" }
        if model.pushState.lastError != nil { return "需检查" }
        if model.pushState.activeRoute == .disabled { return "仅前台" }
        return "已开启"
    }

    private func preloadDriveSummary() async {
        guard let quota = try? await model.auth.fetchDriveQuota(), quota.enabled else { return }
        let used = ByteCountFormatter.string(fromByteCount: quota.usedBytes, countStyle: .file)
        if quota.quotaBytes > 0 {
            let total = ByteCountFormatter.string(fromByteCount: quota.quotaBytes, countStyle: .file)
            driveQuotaSummary = "\(used) / \(total)"
        } else {
            driveQuotaSummary = used
        }
    }
}

// MARK: - 0. 通用（显示、聊天字体大小、对话与工作台偏好）

private struct GeneralSettingsPage: View {
    @Bindable var model: AppModel
    @AppStorage(SidebarPreferences.sessionListKey) private var showsSessionList = false

    var body: some View {
        WebAlignedList {
            Section("显示与外观") {
                NavigationLink(value: SettingsSubpageRoute.appearance) {
                    SettingsRow(
                        title: "显示与亮度",
                        symbol: "circle.lefthalf.filled",
                        value: model.appearance.title
                    )
                }

                NavigationLink(value: SettingsSubpageRoute.chatFontSize) {
                    SettingsRow(
                        title: "聊天字体大小",
                        symbol: "textformat.size",
                        value: "\(model.chatFontSize.title) · \(model.chatFontSize.percentageLabel)"
                    )
                }

                NavigationLink(value: SettingsSubpageRoute.language) {
                    SettingsRow(
                        title: "语言",
                        symbol: "globe",
                        value: SettingsLanguagePage.currentLanguage
                    )
                }
            }

            Section("对话与工作台") {
                NavigationLink(value: SettingsSubpageRoute.newSessionComposer) {
                    SettingsRow(
                        title: "新对话输入框位置",
                        symbol: "bubble.left",
                        value: model.newSessionComposerPlacement.title
                    )
                }

                NavigationLink(value: SettingsSubpageRoute.chatDetail) {
                    SettingsRow(
                        title: "步骤展开程度",
                        symbol: "slider.horizontal.2",
                        value: model.chatDetail.title
                    )
                }

                NavigationLink(value: SettingsSubpageRoute.subagentDetail) {
                    SettingsRow(
                        title: "侧栏子代理展开程度",
                        symbol: "panel.bottom",
                        value: model.subagentDetail.title
                    )
                }

                NavigationLink(value: SettingsSubpageRoute.sendWhileRunning) {
                    SettingsRow(
                        title: "运行中发送方式",
                        symbol: "bolt",
                        value: model.sendWhileRunning.title
                    )
                }

                Toggle(isOn: Binding(
                    get: { !showsSessionList },
                    set: { showsSessionList = !$0 }
                )) {
                    SettingsRow(title: "项目分组侧边栏", symbol: "folder")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))

                Toggle(isOn: $model.autoReorderSessionOnSend) {
                    SettingsRow(title: "发送后自动前移对话", symbol: "arrow.up")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))

                Toggle(isOn: $model.autoReorderProjectOnSend) {
                    SettingsRow(title: "发送后自动前移项目", symbol: "pin")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
            }
        }
        .settingsPage("通用")
    }
}

// MARK: - 1. 显示与外观（Apple Settings 风格对比图与实时预览）

private struct AppearanceSettingsPage: View {
    @Bindable var model: AppModel
    @Environment(\.colorScheme) private var systemScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isAutomatic: Bool {
        model.appearance == .system
    }

    private var effectiveDark: Bool {
        switch model.appearance {
        case .dark: true
        case .light: false
        case .system: systemScheme == .dark
        }
    }

    var body: some View {
        WebAlignedList {
            Section {
                HStack(spacing: 20) {
                    AppearanceDevicePreviewTile(
                        title: "浅色",
                        isDarkPreview: false,
                        isSelected: !effectiveDark
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.12)) {
                            model.appearance = .light
                        }
                    }

                    AppearanceDevicePreviewTile(
                        title: "深色",
                        isDarkPreview: true,
                        isSelected: effectiveDark
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.12)) {
                            model.appearance = .dark
                        }
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
                .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }

                Toggle(isOn: Binding(
                    get: { isAutomatic },
                    set: { auto in
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.26, bounce: 0)) {
                            if auto {
                                model.appearance = .system
                            } else {
                                model.appearance = (systemScheme == .dark) ? .dark : .light
                            }
                        }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("自动跟随系统")
                        Text(isAutomatic ? "随 iOS 系统浅色/深色外观自动切换" : "已锁定为\(effectiveDark ? "深色" : "浅色")外观")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
            } header: {
                Text("外观")
            } footer: {
                Text("深色模式采用纯黑画布与高对比度卡片，网页对话与原生液态玻璃界面保持统一配色。")
            }
        }
        .settingsPage("显示与亮度")
    }
}

private struct AppearanceDevicePreviewTile: View {
    let title: String
    let isDarkPreview: Bool
    let isSelected: Bool
    let action: () -> Void

    @Environment(\.colorScheme) private var hostScheme

    var body: some View {
        let previewScheme: ColorScheme = isDarkPreview ? .dark : .light
        Button(action: action) {
            VStack(spacing: 12) {
                // Miniature iPhone mockup matching Web v3 monochrome canvas + Liquid Glass composer
                ZStack {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(AppTheme.appBackground(previewScheme))
                        .overlay {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .stroke(
                                    isSelected ? AppTheme.primaryText(hostScheme) : AppTheme.borderStrong(previewScheme),
                                    lineWidth: isSelected ? 2 : 1
                                )
                        }

                    VStack(spacing: 7) {
                        // Dynamic Island pill
                        Capsule()
                            .fill(isDarkPreview ? Color(white: 0.16) : Color(white: 0.12))
                            .frame(width: 28, height: 6)
                            .padding(.top, 7)

                        // Mini nav bar
                        HStack {
                            Circle()
                                .fill(AppTheme.secondaryFill(previewScheme))
                                .frame(width: 12, height: 12)
                            RoundedRectangle(cornerRadius: 2)
                                .fill(AppTheme.primaryText(previewScheme).opacity(0.8))
                                .frame(width: 34, height: 4)
                            Spacer()
                            Capsule()
                                .fill(AppTheme.secondaryFill(previewScheme))
                                .frame(width: 22, height: 12)
                        }
                        .padding(.horizontal, 8)

                        // Mini User bubble (right)
                        HStack {
                            Spacer(minLength: 20)
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(AppTheme.cardFill(previewScheme))
                                .frame(width: 52, height: 16)
                        }
                        .padding(.horizontal, 8)

                        // Mini Assistant lines (left)
                        VStack(alignment: .leading, spacing: 4) {
                            RoundedRectangle(cornerRadius: 2)
                                .fill(AppTheme.primaryText(previewScheme).opacity(0.85))
                                .frame(width: 68, height: 4)
                            RoundedRectangle(cornerRadius: 2)
                                .fill(AppTheme.secondaryText(previewScheme).opacity(0.65))
                                .frame(width: 54, height: 4)
                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                .fill(AppTheme.cardFill(previewScheme))
                                .frame(height: 18)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8)

                        Spacer(minLength: 0)

                        // Mini Liquid Glass composer pill
                        HStack {
                            Circle()
                                .fill(AppTheme.secondaryText(previewScheme).opacity(0.4))
                                .frame(width: 8, height: 8)
                            Spacer()
                            Circle()
                                .fill(AppTheme.primaryControlBackground(previewScheme))
                                .frame(width: 10, height: 10)
                        }
                        .padding(.horizontal, 6)
                        .frame(height: 18)
                        .background(
                            AppTheme.mutedFill(previewScheme),
                            in: Capsule()
                        )
                        .overlay(
                            Capsule().stroke(AppTheme.border(previewScheme), lineWidth: 0.75)
                        )
                        .padding(.horizontal, 8)
                        .padding(.bottom, 8)
                    }
                }
                .frame(width: 96, height: 152)
                .scaleEffect(isSelected ? 1.03 : 0.98)

                Text(title)
                    .font(.subheadline.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? .primary : .secondary)

                ZStack {
                    Circle()
                        .stroke(
                            isSelected ? AppTheme.primaryControlBackground(hostScheme) : AppTheme.mutedForeground(hostScheme).opacity(0.45),
                            lineWidth: 1.5
                        )
                        .frame(width: 22, height: 22)
                    if isSelected {
                        Circle()
                            .fill(AppTheme.primaryControlBackground(hostScheme))
                            .frame(width: 22, height: 22)
                        AppSymbol("checkmark", size: 12)
                            .foregroundStyle(AppTheme.primaryControlForeground(hostScheme))
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(title)外观\(isSelected ? "，已选中" : "")")
    }
}

// MARK: - 1b. 聊天字体大小（Apple Dynamic Type 滑块 + 实时对话预览）

private struct ChatFontSizeSettingsPage: View {
    @Bindable var model: AppModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var previewBodySize: CGFloat {
        CGFloat(16.0 * model.chatFontSize.scaleMultiplier)
    }

    private var previewCodeSize: CGFloat {
        CGFloat(13.5 * model.chatFontSize.scaleMultiplier)
    }

    var body: some View {
        WebAlignedList {
            // Live Conversation Preview Card
            Section("效果预览") {
                VStack(alignment: .leading, spacing: 14) {
                    // User message bubble
                    HStack {
                        Spacer(minLength: 36)
                        Text("帮我检查今天的代码改动，并运行单元测试。")
                            .font(.system(size: previewBodySize))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(AppTheme.secondaryFill(colorScheme), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    }

                    // Assistant message with inline code
                    VStack(alignment: .leading, spacing: 8) {
                        Text("已完成检查，主要变化如下：")
                            .font(.system(size: previewBodySize, weight: .medium))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .fixedSize(horizontal: false, vertical: true)

                        Text("1. 所有测试全部通过，可以安全合并到主分支。")
                            .font(.system(size: previewBodySize))
                            .foregroundStyle(AppTheme.primaryText(colorScheme).opacity(0.92))
                            .fixedSize(horizontal: false, vertical: true)

                        Text("yarn typecheck && swift test")
                            .font(.system(size: previewCodeSize, design: .monospaced))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(AppTheme.appBackground(colorScheme), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(AppTheme.border(colorScheme), lineWidth: 0.75)
                            )
                    }
                }
                .padding(.vertical, 8)
                .animation(reduceMotion ? nil : .spring(duration: 0.22, bounce: 0), value: model.chatFontSize)
            }

            // Apple Dynamic Type Style Stepped Slider + Direct Size Pills
            Section {
                VStack(spacing: 14) {
                    HStack {
                        Text("当前大小")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                        Spacer()
                        Text("\(model.chatFontSize.title)（\(model.chatFontSize.percentageLabel)）")
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.primary)
                    }

                    HStack(spacing: 14) {
                        Text("A")
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(.secondary)

                        Slider(
                            value: Binding(
                                get: { Double(model.chatFontSize.stepIndex) },
                                set: { next in
                                    let idx = Int(next.rounded())
                                    let target = ChatFontSize.from(stepIndex: idx)
                                    if target != model.chatFontSize {
                                        UISelectionFeedbackGenerator().selectionChanged()
                                        model.chatFontSize = target
                                    }
                                }
                            ),
                            in: 0...Double(ChatFontSize.allCases.count - 1),
                            step: 1
                        )
                        .tint(AppTheme.primaryControlBackground(colorScheme))

                        Text("A")
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(.primary)
                    }

                    HStack(spacing: 6) {
                        ForEach(ChatFontSize.allCases) { option in
                            let selected = (model.chatFontSize == option)
                            Button {
                                UISelectionFeedbackGenerator().selectionChanged()
                                withAnimation(reduceMotion ? nil : .spring(duration: 0.22, bounce: 0)) {
                                    model.chatFontSize = option
                                }
                            } label: {
                                Text(option.title)
                                    .font(.caption.weight(selected ? .semibold : .regular))
                                    .foregroundStyle(selected ? AppTheme.primaryControlForeground(colorScheme) : .secondary)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 7)
                                    .background(
                                        selected ? AppTheme.primaryControlBackground(colorScheme) : AppTheme.secondaryFill(colorScheme).opacity(0.6),
                                        in: Capsule()
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(.vertical, 6)

                if model.chatFontSize != .standard {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.22, bounce: 0)) {
                            model.chatFontSize = .standard
                        }
                    } label: {
                        Text("恢复标准大小（100%）")
                            .frame(maxWidth: .infinity, alignment: .center)
                    }
                }
            } footer: {
                Text("仅调节聊天对话内容的字号比例，并与 iOS 系统「字体大小」动态叠加生效。")
            }
        }
        .settingsPage("聊天字体大小")
    }
}

private struct SettingsLanguagePage: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        WebAlignedList {
            Section {
                LabeledContent("当前语言", value: Self.currentLanguage)
                Button("前往系统设置切换语言") {
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        openURL(url)
                    }
                }
            } footer: {
                Text("可在 iOS 系统设置中为 Agents Anywhere 单独选择简体中文或 English；未指定时默认跟随系统语言。")
            }
        }
        .settingsPage("语言")
    }

    static var currentLanguage: String {
        if let preferred = Locale.preferredLanguages.first?.lowercased() {
            if preferred.hasPrefix("en") { return "English" }
            if preferred.hasPrefix("zh") { return "简体中文" }
        }
        return Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") == true ? "English" : "简体中文"
    }
}

private struct ChatStepDetailSettingsPage: View {
    enum Target {
        case chat
        case subagent
    }

    @Bindable var model: AppModel
    var target: Target = .chat
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var selectedDetail: ChatStepDetail {
        target == .subagent ? model.subagentDetail : model.chatDetail
    }

    private func setSelectedDetail(_ level: ChatStepDetail) {
        if target == .subagent {
            model.subagentDetail = level
        } else {
            model.chatDetail = level
        }
    }

    private var pageTitle: String {
        target == .subagent ? "侧栏子代理展开程度" : "步骤展开程度"
    }

    private var previewSectionTitle: String {
        target == .subagent ? "子代理面板预览" : "对话效果预览"
    }

    private var footerDescription: String {
        if target == .subagent {
            return "在工作区面板查看子代理时，步骤一开始展开多少（默认「详细」，与主对话独立）；手动展开或收起过的步骤会保留你的选择。"
        }
        return "与网页版保持一致，控制步骤组和工具详情的默认展开层级；手动展开或收起过的步骤会保留你的选择。"
    }

    /// Mirrors `web-v3/components/conversation/steps.tsx` (`DetailMode`):
    /// - `minimal` / `compact`: completed & running step groups start folded; `compact` shows how
    ///   expanded step lines stay tight with tool details collapsed until tapped.
    /// - `normal`: completed turn folds to a single summary line, while a running turn unfolds with live output.
    /// - `verbose`: both completed and running turns unfold every reasoning block, diff, and tool output.
    private var completedGroupOpen: Bool {
        selectedDetail == .verbose || selectedDetail == .compact
    }

    private var completedToolDetailsOpen: Bool {
        selectedDetail == .verbose
    }

    private var runningGroupOpen: Bool {
        selectedDetail == .normal || selectedDetail == .verbose
    }

    private var runningIdleDetailsOpen: Bool {
        selectedDetail == .verbose
    }

    var body: some View {
        WebAlignedList {
            // Live Conversation Preview matching Web v3 `TraceLine` / `TraceCollapsible`
            Section(previewSectionTitle) {
                VStack(alignment: .leading, spacing: 14) {
                    // User message bubble
                    HStack {
                        Spacer(minLength: 36)
                        Text("检查终端桥接编码并跑一下核心测试")
                            .font(.subheadline)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .padding(.horizontal, 13)
                            .padding(.vertical, 9)
                            .background(
                                AppTheme.secondaryFill(colorScheme),
                                in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                            )
                    }

                    // Completed Turn Step Group (1 thought + 3 tools)
                    VStack(alignment: .leading, spacing: 8) {
                        traceHeaderLine(
                            text: completedGroupOpen
                                ? "收起"
                                : "用时 8 秒 · 想了 1 次，查看了 1 个文件，修改了 1 个文件，运行了 1 条命令",
                            expanded: completedGroupOpen
                        )

                        if completedGroupOpen {
                            VStack(alignment: .leading, spacing: 7) {
                                // 1. Reasoning
                                traceStepRow(title: "思考过", expanded: completedToolDetailsOpen)
                                if completedToolDetailsOpen {
                                    Text("确认 Connector 以原始 UTF-8 发送终端帧，在原生桥接层统一做 Base64 双向转换最稳妥。")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .padding(.bottom, 2)
                                }

                                // 2. Read file
                                traceStepRow(
                                    title: "查看了 ",
                                    monoSubject: "TerminalBridge.swift#L1-68",
                                    expanded: completedToolDetailsOpen
                                )
                                if completedToolDetailsOpen {
                                    previewCodeBox(lines: [
                                        ("func encodeFrame(_ raw: Data) -> String", .secondary),
                                    ])
                                }

                                // 3. Edit file (+14 −6)
                                traceStepRow(
                                    title: "修改了 ",
                                    monoSubject: "TerminalBridge.swift",
                                    additions: 14,
                                    deletions: 6,
                                    expanded: completedToolDetailsOpen
                                )
                                if completedToolDetailsOpen {
                                    previewCodeBox(lines: [
                                        ("- return String(decoding: raw, as: UTF8.self)", .red),
                                        ("+ return raw.base64EncodedString()", .green),
                                    ])
                                }

                                // 4. Execute command
                                traceStepRow(
                                    title: "运行了 ",
                                    monoSubject: "swift test",
                                    expanded: completedToolDetailsOpen
                                )
                                if completedToolDetailsOpen {
                                    previewCodeBox(lines: [
                                        ("✔ Test run with 22 tests passed (0.09s)", .secondary),
                                    ])
                                }
                            }
                            .transition(.opacity)
                        }

                        // Assistant reply text
                        Text("已补齐终端帧双向编码，22 项核心测试全部通过。")
                            .font(.subheadline)
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 2)
                    }

                    Divider()
                        .overlay(AppTheme.border(colorScheme))

                    // Running Turn Step Group (shows `精简/紧凑` vs `标准` vs `详细` immediately)
                    VStack(alignment: .leading, spacing: 7) {
                        traceHeaderLine(
                            text: "运行中 · 4 秒 · 2 个工具",
                            expanded: runningGroupOpen,
                            isRunning: true
                        )

                        if runningGroupOpen {
                            VStack(alignment: .leading, spacing: 7) {
                                traceStepRow(
                                    title: "查看了 ",
                                    monoSubject: "SidebarView.swift",
                                    expanded: runningIdleDetailsOpen
                                )
                                if runningIdleDetailsOpen {
                                    previewCodeBox(lines: [
                                        (".scrollEdgeEffectStyle(.soft, for: [.top, .bottom])", .secondary),
                                    ])
                                }

                                traceStepRow(
                                    title: "正在运行 ",
                                    monoSubject: "xcodebuild build",
                                    expanded: true,
                                    isRunning: true
                                )
                                previewCodeBox(lines: [
                                    ("Compiling SidebarView.swift…", .secondary),
                                ])
                            }
                            .transition(.opacity)
                        }
                    }
                }
                .padding(.vertical, 8)
                .animation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0), value: selectedDetail)
            }

            Section {
                ForEach(ChatStepDetail.allCases) { level in
                    InlineSelectionButton(
                        title: level.title,
                        detail: detailSubtitle(for: level),
                        isSelected: selectedDetail == level
                    ) {
                        UISelectionFeedbackGenerator().selectionChanged()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0)) {
                            setSelectedDetail(level)
                        }
                    }
                }
            } footer: {
                Text(footerDescription)
            }
        }
        .settingsPage(pageTitle)
    }

    private func detailSubtitle(for level: ChatStepDetail) -> String {
        switch level {
        case .minimal: return "所有步骤默认折叠，包括正在运行的轮次"
        case .compact: return "步骤列表精简展示，工具输出与代码详情保持收起"
        case .normal: return "已完成轮次折叠为摘要，仅展开正在运行的步骤"
        case .verbose: return "全部轮次、思考过程、代码变更与命令输出默认展开"
        }
    }

    @ViewBuilder
    private func traceHeaderLine(text: String, expanded: Bool, isRunning: Bool = false) -> some View {
        HStack(spacing: 4) {
            if isRunning {
                WebSpinner(size: 13)
                    .padding(.trailing, 2)
            }
            Text(text)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            AppSymbol("chevron.right", size: 12)
                .foregroundStyle(.secondary.opacity(0.75))
                .rotationEffect(.degrees(expanded ? 90 : 0))
        }
    }

    @ViewBuilder
    private func traceStepRow(
        title: String,
        monoSubject: String? = nil,
        additions: Int? = nil,
        deletions: Int? = nil,
        expanded: Bool,
        isRunning: Bool = false
    ) -> some View {
        HStack(spacing: 4) {
            Group {
                if let monoSubject {
                    Text(title)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                    + Text(monoSubject)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(isRunning ? .primary : .secondary)
                } else {
                    Text(title)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
            }
            .lineLimit(1)

            if let additions, let deletions {
                HStack(spacing: 4) {
                    Text("+\(additions)")
                        .foregroundStyle(.green)
                    Text("−\(deletions)")
                        .foregroundStyle(.red)
                }
                .font(.caption.monospacedDigit())
            }

            AppSymbol("chevron.right", size: 11)
                .foregroundStyle(.secondary.opacity(0.65))
                .rotationEffect(.degrees(expanded ? 90 : 0))
        }
    }

    @ViewBuilder
    private func previewCodeBox(lines: [(String, Color)]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line.0)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(line.1)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            AppTheme.appBackground(colorScheme),
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(AppTheme.border(colorScheme), lineWidth: 0.75)
        )
    }
}

private struct SendWhileRunningSettingsPage: View {
    @Bindable var model: AppModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        WebAlignedList {
            Section {
                ForEach(SendWhileRunningMode.allCases) { mode in
                    InlineSelectionButton(
                        title: mode.title,
                        detail: mode == .queue
                            ? "等当前轮次结束后自动发出"
                            : "立即插入当前轮次，实时调整执行方向",
                        isSelected: model.sendWhileRunning == mode
                    ) {
                        UISelectionFeedbackGenerator().selectionChanged()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0)) {
                            model.sendWhileRunning = mode
                        }
                    }
                }
            } footer: {
                Text("当 Agent 正在执行任务时，点按发送默认将新消息排入当前轮次之后，或立即插话引导当前轮次。")
            }
        }
        .settingsPage("运行中发送方式")
    }
}

private struct NewSessionComposerSettingsPage: View {
    @Bindable var model: AppModel
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    var body: some View {
        let effectivePlacement = model.newSessionComposerPlacement.resolved(for: horizontalSizeClass)
        WebAlignedList {
            Section {
                HStack(spacing: 20) {
                    NewSessionPlacementPreviewTile(
                        title: "跟随内容居中",
                        isCentered: true,
                        isSelected: effectivePlacement == .centered
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.26, bounce: 0.1)) {
                            model.newSessionComposerPlacement = .centered
                        }
                    }

                    NewSessionPlacementPreviewTile(
                        title: "固定在底部",
                        isCentered: false,
                        isSelected: effectivePlacement == .bottom
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.26, bounce: 0.1)) {
                            model.newSessionComposerPlacement = .bottom
                        }
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
                .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }

                ForEach(NewSessionComposerPlacement.allCases) { placement in
                    InlineSelectionButton(
                        title: placement.title,
                        detail: placement.detail,
                        isSelected: model.newSessionComposerPlacement == placement
                    ) {
                        UISelectionFeedbackGenerator().selectionChanged()
                        withAnimation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0)) {
                            model.newSessionComposerPlacement = placement
                        }
                    }
                }
            } footer: {
                Text("选择「自动」时，iPhone、折叠屏以及 iPad 窄窗口会把输入框固定在底部，iPad 宽屏下居中显示；你也可以手动固定其中一种位置。")
            }
        }
        .settingsPage("新对话输入框位置")
    }
}

private struct NewSessionPlacementPreviewTile: View {
    let title: String
    let isCentered: Bool
    let isSelected: Bool
    let action: () -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        Button(action: action) {
            VStack(spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(AppTheme.appBackground(colorScheme))
                        .overlay {
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .stroke(
                                    isSelected ? AppTheme.primaryText(colorScheme) : AppTheme.borderStrong(colorScheme),
                                    lineWidth: isSelected ? 2 : 1
                                )
                        }

                    VStack(spacing: 6) {
                        Capsule()
                            .fill(AppTheme.secondaryText(colorScheme).opacity(0.3))
                            .frame(width: 26, height: 5)
                            .padding(.top, 7)

                        Spacer(minLength: 0)

                        // Title + 2-row selector pills
                        RoundedRectangle(cornerRadius: 2)
                            .fill(AppTheme.primaryText(colorScheme).opacity(0.85))
                            .frame(width: 34, height: 5)
                        HStack(spacing: 4) {
                            Capsule()
                                .stroke(AppTheme.borderStrong(colorScheme), lineWidth: 1)
                                .frame(width: 36, height: 11)
                            Capsule()
                                .stroke(AppTheme.borderStrong(colorScheme), lineWidth: 1)
                                .frame(width: 30, height: 11)
                        }
                        Capsule()
                            .stroke(AppTheme.borderStrong(colorScheme), lineWidth: 1)
                            .frame(width: 44, height: 11)

                        if isCentered {
                            miniComposerBar
                                .padding(.top, 6)
                            Spacer(minLength: 0)
                        } else {
                            Spacer(minLength: 0)
                            miniComposerBar
                                .padding(.bottom, 8)
                        }
                    }
                    .padding(.horizontal, 8)
                }
                .frame(width: 96, height: 152)
                .scaleEffect(isSelected ? 1.03 : 0.98)

                Text(title)
                    .font(.caption.weight(isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? .primary : .secondary)
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var miniComposerBar: some View {
        HStack {
            Circle()
                .fill(AppTheme.secondaryText(colorScheme).opacity(0.5))
                .frame(width: 7, height: 7)
            Spacer()
            Circle()
                .fill(AppTheme.primaryControlBackground(colorScheme))
                .frame(width: 10, height: 10)
        }
        .padding(.horizontal, 6)
        .frame(height: 18)
        .background(AppTheme.mutedFill(colorScheme), in: Capsule())
        .overlay(Capsule().stroke(AppTheme.border(colorScheme), lineWidth: 0.75))
    }
}

// MARK: - 2. 通知子页面 (`notifications`)

private struct NotificationsSettingsPage: View {
    @Bindable var model: AppModel
    var onRequestPushPermission: () -> Void

    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var colorScheme
    @State private var authStatus: UNAuthorizationStatus = .notDetermined

    var body: some View {
        WebAlignedList {
            Section {
                Toggle(isOn: Binding(
                    get: { model.pushEnabledByUser },
                    set: { enabled in
                        if enabled { onRequestPushPermission() }
                        Task {
                            await model.setPushEnabled(enabled)
                            await refreshAuthorizationStatus()
                        }
                    }
                )) {
                    SettingsRow(title: "启用通知", symbol: "bell")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))

                SettingsRow(title: "系统通知权限", symbol: "checkmark.shield", value: systemPermissionText)

                if authStatus == .denied {
                    Button {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            openURL(url)
                        }
                    } label: {
                        SettingsRow(title: "前往系统设置开启通知权限", symbol: "arrow.up.right.square")
                    }
                } else if authStatus == .notDetermined {
                    Button {
                        onRequestPushPermission()
                        Task {
                            try? await Task.sleep(for: .milliseconds(600))
                            await refreshAuthorizationStatus()
                        }
                    } label: {
                        SettingsRow(title: "请求系统通知权限", symbol: "bell")
                    }
                }

                Toggle(isOn: $model.notifyOnlyWhenBackground) {
                    SettingsRow(title: "仅在后台时横幅提醒", symbol: "moon")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                .disabled(!model.pushEnabledByUser)

                Toggle(isOn: $model.notifySound) {
                    SettingsRow(title: "提示音", symbol: "speaker.wave.2")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                .disabled(!model.pushEnabledByUser)

                if !model.isLanOnlyMode {
                    SettingsRow(title: "推送通道", symbol: "cloud", value: pushChannelDescription)
                }
            } header: {
                Text("提醒方式")
            } footer: {
                if model.isLanOnlyMode {
                    Text("局域网模式下仅在应用打开或开启画中画悬浮窗时触发本地提醒。")
                } else if model.pushEnabledByUser && model.pushState.activeRoute == .disabled {
                    Text("当前服务器未开启推送服务，切到后台后无法接收离线通知。端到端加密设备仅推送不含标题与正文的提醒。")
                } else {
                    Text("端到端加密设备仅推送不含对话标题与正文的通知提醒。")
                }
            }

            Section {
                Toggle(isOn: $model.liveActivitiesEnabled) {
                    SettingsRow(title: "灵动岛与实时活动", symbol: "bolt")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))

                if !model.isLanOnlyMode && model.liveActivitiesEnabled && !model.pushState.liveActivityPushEnabled {
                    SettingsRow(title: "后台实时更新", symbol: "cloud", value: "暂不可用")
                }

                if !model.liveActivity.isSupportedBySystem {
                    Button {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            openURL(url)
                        }
                    } label: {
                        SettingsRow(title: "在系统设置中开启实时活动", symbol: "arrow.up.right.square")
                    }
                }
            } header: {
                Text("灵动岛")
            } footer: {
                if model.isLanOnlyMode {
                    Text("局域网模式下灵动岛仅在应用打开或开启画中画悬浮窗时实时刷新。端到端加密设备不显示对话标题。")
                } else if !model.pushState.liveActivityPushEnabled {
                    Text("当前服务器未开启苹果推送，灵动岛仅在应用打开时同步状态，切到后台后不会自动刷新。端到端加密设备不显示对话标题。")
                } else {
                    Text("在灵动岛和锁屏上实时查看任务状态与待确认提醒。端到端加密设备不显示对话标题。")
                }
            }

            if PictureInPictureCoordinator.isSupportedByAppConfiguration {
                Section {
                    Toggle(isOn: $model.pipMonitorEnabled) {
                        SettingsRow(
                            title: "画中画悬浮窗",
                            symbol: "pip.enter",
                            useSystemSymbol: true
                        )
                    }
                    .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                    .accessibilityIdentifier("settings.notifications.pipToggle")

                    if model.pipMonitorEnabled {
                        Toggle(isOn: $model.pipAutoStartInBackground) {
                            SettingsRow(
                                title: "切到后台时自动悬浮",
                                symbol: "rectangle.inset.bottomright.filled",
                                useSystemSymbol: true
                            )
                        }
                        .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                        .accessibilityIdentifier("settings.notifications.pipAutoStartToggle")

                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            model.togglePictureInPicture()
                        } label: {
                            SettingsRow(
                                title: model.pipMonitor.isActive ? "关闭画中画悬浮窗" : "立即开启画中画",
                                symbol: model.pipMonitor.isActive ? "pip.exit" : "pip.enter",
                                value: model.pipMonitor.isActive ? "悬浮中" : nil,
                                useSystemSymbol: true
                            )
                        }
                        .accessibilityIdentifier("settings.notifications.pipActionButton")
                    }
                } header: {
                    Text("画中画")
                } footer: {
                    Text("以小窗浮在其他应用上方，实时汇总待审批、运行中与未读对话，并在切到后台时保持连接与提醒。使用系统画中画，不会打断音乐或播客；关闭悬浮窗或锁屏较久后系统会自动结束后台连接。")
                }
            }

            Section("通知事件") {
                Toggle(isOn: $model.notifyOnApproval) {
                    SettingsRow(title: "等待审批时", symbol: "hand.raised")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                .disabled(!model.pushEnabledByUser)

                Toggle(isOn: $model.notifyOnComplete) {
                    SettingsRow(title: "任务完成时", symbol: "checkmark.circle")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                .disabled(!model.pushEnabledByUser)

                Toggle(isOn: $model.notifyOnError) {
                    SettingsRow(title: "执行出错时", symbol: "exclamationmark.circle")
                }
                .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                .disabled(!model.pushEnabledByUser)
            }

            if !model.isLanOnlyMode {
                Section {
                    Toggle(
                        isOn: Binding(
                            get: { model.notifySharedActivity },
                            set: { newValue in
                                Task { await model.setNotifySharedActivity(newValue) }
                            }
                        )
                    ) {
                        HStack(spacing: 12) {
                            Image(systemName: "person.2")
                                .font(.system(size: 16, weight: .regular))
                                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                .frame(width: 22, alignment: .center)
                            Text("接收共享与协作通知")
                                .font(.body)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if model.isSavingNotifySharedActivity {
                                WebSpinner(size: 13, color: .secondary)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .tint(Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black }))
                    .disabled(model.isSavingNotifySharedActivity)
                    .accessibilityIdentifier("settings.notifications.sharedActivityToggle")
                } header: {
                    Text("共享与协作")
                } footer: {
                    Text("协作者使用你的设备，或他人共享给你的设备产生动态时提醒。")
                }
            }

            Section {
                Button {
                    Task {
                        try? await LocalNotificationDispatcher.postTestNotification(from: model)
                        await refreshAuthorizationStatus()
                    }
                } label: {
                    SettingsRow(title: "发送测试通知", symbol: "bell")
                }
                .disabled(!model.pushEnabledByUser)

                Button {
                    if model.liveActivity.isDemoActivity {
                        model.liveActivity.endAll()
                    } else {
                        _ = model.liveActivity.startDemoPreview(mode: "running")
                    }
                } label: {
                    SettingsRow(
                        title: model.liveActivity.isDemoActivity ? "关闭灵动岛预览" : "预览灵动岛效果",
                        symbol: "sparkles"
                    )
                }
                .disabled(!model.liveActivitiesEnabled)
            } footer: {
                Text("可分别测试带 Agent 标志的本地通知横幅，以及灵动岛与锁屏实时活动卡片。")
            }
        }
        .settingsPage("通知")
        .task {
            await refreshAuthorizationStatus()
            await model.hydratePushPreferences()
        }
    }

    private var systemPermissionText: String {
        switch authStatus {
        case .authorized, .provisional, .ephemeral: return "已允许"
        case .denied: return "已在系统设置关闭"
        case .notDetermined: return "尚未请求"
        @unknown default: return "未知"
        }
    }

    private var pushChannelDescription: String {
        guard model.pushEnabledByUser else { return "已关闭" }
        if let err = model.pushState.lastError { return "注册失败（\(err)）" }
        switch model.pushState.activeRoute {
        case .disabled:
            return "仅前台可用"
        case .jpush:
            return model.pushState.registeredToken != nil ? "极光推送 · 已就绪" : "极光推送 · 等待令牌"
        case .apns:
            return model.pushState.registeredToken != nil ? "Apple 推送 · 已就绪" : "Apple 推送 · 等待令牌"
        }
    }

    private func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authStatus = settings.authorizationStatus
    }
}

// MARK: - 3. 模型网关 / 同步加密（PIN）内嵌预热 WebView 子页面 (`chrome.route.kind == "providers"`)

private struct EmbeddedProvidersSettingsPage: View {
    let host: PrewarmedSettingsWebHost
    let route: BridgeRoute
    let fallbackTitle: String

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.closeSettings) private var close

    private var isActiveRoute: Bool {
        guard let active = host.activeRoute else { return false }
        return active.kind == route.kind && active.tab == route.tab && active.path == route.path
    }

    private var resolvedTitle: String {
        if isActiveRoute, let live = host.chromeTitle, !live.isEmpty {
            return live
        }
        return fallbackTitle
    }

    private var liveActions: [NativeBarAction] {
        isActiveRoute ? host.chromeActions : []
    }

    var body: some View {
        PrewarmedSettingsSectionWebContainer(host: host, route: route)
            .ignoresSafeArea(edges: [.top, .bottom])
            .background(AppTheme.appBackground(colorScheme))
            .navigationTitle(resolvedTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if liveActions.isEmpty {
                    ToolbarItem(placement: .topBarTrailing) {
                        SheetCloseButton(action: close)
                    }
                } else {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        ForEach(liveActions, id: \.id) { action in
                            if action.id == "profile.save" {
                                Button(action.label) {
                                    host.triggerAction(action.id)
                                }
                                .fontWeight(.semibold)
                                .disabled(action.disabled == true)
                            } else {
                                Button {
                                    host.triggerAction(action.id)
                                } label: {
                                    AppSymbol(action.symbol, size: 17)
                                }
                                .accessibilityLabel(action.label)
                                .disabled(action.disabled == true)
                            }
                        }
                    }
                }
            }
    }
}

// MARK: - 4. 账户与配额、云盘存储、已授权应用 (`account`, `drive`, `apps`)

private struct AccountAndQuotaSettingsPage: View {
    @Bindable var model: AppModel
    var onSignedOut: () -> Void = {}

    @State private var authConfig: AuthConfigResponse?
    @State private var driveQuota: DriveQuotaResponse?
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var copiedServer = false
    @State private var confirmsSignOut = false

    var body: some View {
        WebAlignedList {
            if let me = model.currentUser {
                Section {
                    HStack(spacing: 14) {
                        AccountAvatarView(
                            displayName: me.label,
                            avatarURL: model.currentUserAvatarURL,
                            size: 46
                        )
                        VStack(alignment: .leading, spacing: 2) {
                            Text(me.label)
                                .font(.headline)
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if !me.email.isEmpty {
                                Text(me.email)
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer(minLength: 8)
                        if let issuer = authConfig?.oidc?.issuer, let url = URL(string: issuer) {
                            Link(destination: url) {
                                Label("管理账号", appSymbol: "arrow.up.right.square")
                                    .font(.footnote.weight(.medium))
                            }
                        }
                    }
                    .padding(.vertical, 4)

                    LabeledContent("角色", value: me.isAdmin == true ? "管理员" : "成员")
                    if let plan = me.plan, !plan.isEmpty {
                        LabeledContent("套餐", value: plan.uppercased())
                    }
                    LabeledContent(
                        "登录方式",
                        value: authConfig?.authMode == "oidc" ? "单点登录" : "账号密码"
                    )
                }
            }

            Section("额度") {
                if isLoading && driveQuota == nil && model.currentUser?.entitlements == nil {
                    HStack(spacing: 10) {
                        WebSpinner(size: 15)
                        Text("正在加载额度…")
                            .foregroundStyle(.secondary)
                    }
                } else if let loadError, driveQuota == nil {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("无法读取额度：\(loadError)")
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button("重试") {
                            Task { await loadDetails() }
                        }
                        .font(.footnote.weight(.medium))
                    }
                } else {
                    if let maxDev = model.currentUser?.entitlements?["aa.max_devices"]?.intValue {
                        LabeledContent("可连接的设备", value: maxDev <= 0 ? "不限" : "\(maxDev)")
                    }
                    if let quota = driveQuota, quota.enabled {
                        LabeledContent(
                            "云盘空间",
                            value: quota.quotaBytes > 0
                                ? ByteCountFormatter.string(fromByteCount: quota.quotaBytes, countStyle: .file)
                                : "不限"
                        )
                        let days = max(1, Int(round(Double(quota.defaultTTLSeconds) / 86400.0)))
                        LabeledContent("文件保留时间", value: "\(days) 天")
                        LabeledContent(
                            "单个文件上限",
                            value: quota.maxFileBytes > 0
                                ? ByteCountFormatter.string(fromByteCount: quota.maxFileBytes, countStyle: .file)
                                : "不限"
                        )
                    } else {
                        LabeledContent("云盘空间", value: "未启用")
                    }
                }
            }

            if !model.serverURLText.isEmpty {
                Section("服务器") {
                    LabeledContent("连接状态", value: model.devicesError == nil ? "已连接" : "重连中")
                    Text(model.serverURLText)
                        .font(.callout.monospaced())
                        .textSelection(.enabled)
                    Button {
                        UIPasteboard.general.string = model.serverURLText
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                        copiedServer = true
                    } label: {
                        SettingsRow(
                            title: "复制服务器地址",
                            symbol: "doc.on.doc",
                            value: copiedServer ? "已复制" : nil
                        )
                    }
                    .foregroundStyle(.primary)
                }
            }

            if model.currentUser != nil {
                Section {
                    Button {
                        confirmsSignOut = true
                    } label: {
                        HStack(spacing: 12) {
                            AppSymbol("rectangle.portrait.and.arrow.forward", size: 18)
                                .foregroundStyle(.red)
                                .frame(width: 22, alignment: .center)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("退出账号")
                                    .font(.body)
                                    .foregroundStyle(.red)
                                Text("退出此设备上的云端账号，本地缓存与连接记录将被清除。")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 2)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
        .settingsPage("账号")
        .alert("退出账号？", isPresented: $confirmsSignOut) {
            Button("取消", role: .cancel) {}
            Button("退出账号", role: .destructive) {
                Task {
                    await model.signOut()
                    onSignedOut()
                }
            }
        } message: {
            Text("当前账号在本设备保存的登录凭据将被移除。你的服务器账号、连接设备与历史对话不会受影响。")
        }
        .task {
            await loadDetails()
        }
    }

    private func loadDetails() async {
        isLoading = true
        loadError = nil
        defer { isLoading = false }
        async let meTask = model.auth.refreshCurrentUser(force: true)
        async let cfgTask = model.auth.fetchCurrentServerAuthConfig()
        async let quotaTask = model.auth.fetchDriveQuota()

        if let freshUser = try? await meTask {
            model.currentUser = freshUser
        }
        authConfig = try? await cfgTask
        do {
            driveQuota = try await quotaTask
        } catch {
            loadError = error.localizedDescription
        }
    }
}

private struct DriveStorageSettingsPage: View {
    let model: AppModel
    var onOpenDrive: () -> Void

    @State private var quota: DriveQuotaResponse?
    @State private var isLoading = true
    @State private var errorMessage: String?

    var body: some View {
        WebAlignedList {
            Section {
                if isLoading && quota == nil {
                    HStack(spacing: 10) {
                        WebSpinner(size: 15)
                        Text("正在读取云盘用量…")
                            .foregroundStyle(.secondary)
                    }
                } else if let errorMessage, quota == nil {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("读取失败：\(errorMessage)")
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button("重试") {
                            Task { await loadQuota() }
                        }
                        .font(.footnote.weight(.medium))
                    }
                } else if let quota {
                    if !quota.enabled {
                        Text("当前服务器未启用云盘存储。")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    } else {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                Text("已使用空间")
                                    .font(.subheadline.weight(.medium))
                                Spacer()
                                Text(usageText(quota))
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            if quota.quotaBytes > 0 {
                                ProgressView(
                                    value: min(Double(quota.usedBytes), Double(quota.quotaBytes)),
                                    total: Double(max(1, quota.quotaBytes))
                                )
                                .tint(Double(quota.usedBytes) / Double(max(1, quota.quotaBytes)) > 0.9 ? .orange : .green)
                            }
                        }
                        .padding(.vertical, 4)

                        if let count = quota.fileCount {
                            LabeledContent("文件数量", value: "\(count) 个")
                        }
                        let days = max(1, Int(round(Double(quota.defaultTTLSeconds) / 86400.0)))
                        LabeledContent("中转文件保留期", value: "\(days) 天")

                        Button {
                            onOpenDrive()
                        } label: {
                            SettingsRow(title: "打开云盘", symbol: "cloud")
                        }
                    }
                }
            } footer: {
                Text("云盘用于跨设备大文件中转与工作区附件暂存，到期文件会自动清理。")
            }
        }
        .settingsPage("云端服务")
        .task {
            await loadQuota()
        }
    }

    private func usageText(_ q: DriveQuotaResponse) -> String {
        let used = ByteCountFormatter.string(fromByteCount: q.usedBytes, countStyle: .file)
        guard q.quotaBytes > 0 else { return used }
        let total = ByteCountFormatter.string(fromByteCount: q.quotaBytes, countStyle: .file)
        return "\(used) / \(total)"
    }

    private func loadQuota() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            quota = try await model.auth.fetchDriveQuota()
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

private struct AuthorizedAppsSettingsPage: View {
    let model: AppModel

    @State private var grants: [McpGrantItem] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var revokingTarget: McpGrantItem?
    @State private var isRevoking = false

    var body: some View {
        WebAlignedList {
            Section {
                if isLoading && grants.isEmpty {
                    HStack(spacing: 10) {
                        WebSpinner(size: 15)
                        Text("正在读取已授权应用…")
                            .foregroundStyle(.secondary)
                    }
                } else if let errorMessage, grants.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("读取失败：\(errorMessage)")
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button("重试") {
                            Task { await loadGrants() }
                        }
                        .font(.footnote.weight(.medium))
                    }
                } else if grants.isEmpty {
                    Text("还没有授权任何外部应用或命令行工具访问你的账号。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(grants) { grant in
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Text(grant.clientName.isEmpty ? grant.clientID : grant.clientName)
                                    .font(.body.weight(.medium))
                                Spacer()
                                Button("撤销授权", role: .destructive) {
                                    revokingTarget = grant
                                }
                                .font(.footnote.weight(.medium))
                                .buttonStyle(.borderless)
                                .disabled(isRevoking)
                            }
                            if !grant.scopes.isEmpty {
                                Text(grant.scopes.map(Self.scopeLabel).joined(separator: " · "))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
            } footer: {
                Text("已授权的外部工具仅能在所选权限范围内操作采用标准保护的设备。")
            }
        }
        .settingsPage("授权应用")
        .task {
            await loadGrants()
        }
        .alert(
            "撤销「\(revokingTarget?.clientName ?? "该应用")」的授权？",
            isPresented: Binding(
                get: { revokingTarget != nil },
                set: { if !$0 { revokingTarget = nil } }
            )
        ) {
            Button("取消", role: .cancel) { revokingTarget = nil }
            Button("撤销授权", role: .destructive) {
                if let target = revokingTarget {
                    revokingTarget = nil
                    Task { await revoke(target) }
                }
            }
        } message: {
            Text("该应用将立即失去访问你账号下设备的权限，已有历史对话不会受影响。")
        }
    }

    private func loadGrants() async {
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            grants = try await model.auth.listMcpGrants()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func revoke(_ grant: McpGrantItem) async {
        isRevoking = true
        defer { isRevoking = false }
        do {
            try await model.auth.revokeMcpGrant(id: grant.id)
            grants.removeAll { $0.id == grant.id }
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private static func scopeLabel(_ raw: String) -> String {
        switch raw {
        case "devices:read": return "查看设备列表"
        case "sessions:read": return "读取对话记录"
        case "sessions:write": return "发起与发送消息"
        case "approvals:answer": return "处理工具审批"
        default: return raw
        }
    }
}

// MARK: - 5. 加密与信任子页面 (`encryption`)

private struct EncryptionAndTrustSettingsPage: View {
    @Bindable var model: AppModel
    @Environment(\.closeSettings) private var closeSettings

    @State private var clientPublicKey = ""
    @State private var records: [DeviceTrustRecord] = []
    @State private var unpairingTarget: DeviceTrustRecord?
    @State private var confirmsResetVault = false
    @State private var cacheClearedNotice = false
    @State private var copiedKeyNotice = false

    var body: some View {
        WebAlignedList {
            Section {
                if !clientPublicKey.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("本机安全指纹")
                            .font(.subheadline.weight(.medium))
                        Text(Self.formattedFingerprint(for: clientPublicKey))
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .textSelection(.enabled)
                    }
                    .padding(.vertical, 2)

                    Button {
                        UIPasteboard.general.string = clientPublicKey
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                        copiedKeyNotice = true
                    } label: {
                        SettingsRow(
                            title: "复制本机公钥",
                            symbol: "doc.on.doc",
                            value: copiedKeyNotice ? "已复制" : nil
                        )
                    }
                    .foregroundStyle(.primary)
                }
            } header: {
                Text("本机身份密钥")
            } footer: {
                Text("本机私钥仅保存在此设备的系统钥匙串中，不会同步到云端或网页层。")
            }

            Section {
                if records.isEmpty {
                    Text("尚未配对任何端到端加密设备。")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    ForEach(records, id: \.deviceID) { rec in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                AppSymbol("lock", size: 15)
                                    .foregroundStyle(.green)
                                Text(model.resolveTrustedDeviceLabel(for: rec))
                                    .font(.body.weight(.medium))
                                Spacer()
                                Button("取消信任", role: .destructive) {
                                    unpairingTarget = rec
                                }
                                .font(.footnote.weight(.medium))
                                .buttonStyle(.borderless)
                            }
                            Text(Self.formattedFingerprint(for: rec.devicePub))
                                .font(.caption2.monospaced())
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        .padding(.vertical, 4)
                    }
                }
            } header: {
                Text("已验证密钥的设备")
            } footer: {
                Text("已配对的加密设备受防降级保护：若设备公钥变化或意外退回标准保护，客户端会立即拦截并提醒你确认。")
            }

            let unpairedEncrypted = model.devices.filter { $0.modeHint == "encrypted" && !model.isDevicePaired($0.id) }
            if !unpairedEncrypted.isEmpty {
                Section("待核对安全码的设备") {
                    ForEach(unpairedEncrypted, id: \.id) { dev in
                        Button {
                            closeSettings()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                                model.pairingDeviceTarget = dev
                            }
                        } label: {
                            HStack(spacing: 12) {
                                AppSymbol("exclamationmark.shield", size: 18)
                                    .foregroundStyle(.orange)
                                    .frame(width: 22, alignment: .center)
                                Text(dev.name)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Text("去核对")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(.secondary)
                                AppSymbol("chevron.right", size: 14)
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                }
            }

            Section("缓存与设备信任") {
                Button {
                    Task {
                        await model.clearCache()
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                        cacheClearedNotice = true
                    }
                } label: {
                    SettingsRow(
                        title: "清空本地离线缓存",
                        symbol: "trash",
                        value: cacheClearedNotice ? "已清空" : nil
                    )
                }
                .foregroundStyle(.primary)

                Button(role: .destructive) {
                    confirmsResetVault = true
                } label: {
                    SettingsRow(title: "重置本端加密身份…", symbol: "bolt.horizontal.circle", iconTint: .red)
                }
            }
        }
        .settingsPage("高级")
        .onAppear(perform: reload)
        .alert(
            "取消信任「\(unpairingTarget.map { model.resolveTrustedDeviceLabel(for: $0) } ?? "该设备")」？",
            isPresented: Binding(
                get: { unpairingTarget != nil },
                set: { if !$0 { unpairingTarget = nil } }
            )
        ) {
            Button("取消", role: .cancel) { unpairingTarget = nil }
            Button("取消信任", role: .destructive) {
                if let target = unpairingTarget {
                    unpairingTarget = nil
                    Task {
                        await model.removeDevicePairing(target.deviceID)
                        reload()
                    }
                }
            }
        } message: {
            Text("这台手机会立即断开与该电脑的加密连接。电脑上的本地代码与历史对话不受影响；以后重新核对 8 位安全码即可恢复连接。")
        }
        .alert("重置本端加密身份？", isPresented: $confirmsResetVault) {
            Button("取消", role: .cancel) {}
            Button("清空并重置", role: .destructive) {
                Task {
                    await model.resetLocalEncryptionVault()
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    reload()
                }
            }
        } message: {
            Text("这将重新生成本端加密身份并移除所有已配对设备的信任记录。你的账号与各台电脑上的本地数据不受影响，但所有端到端加密电脑均需重新核对 8 位安全码。")
        }
    }

    private func reload() {
        clientPublicKey = (try? model.identity.publicKey()) ?? ""
        records = model.trust.allRecords()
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

// MARK: - 6. 关于与更新子页面 (`about` / `changelog`)

private struct SettingsAboutPage: View {
    @Bindable var model: AppModel
    @Environment(\.colorScheme) private var colorScheme
    @State private var showingFullReleaseSheet = false

    private var updateState: AppUpdateState { model.updateState }

    private var allowPrereleaseBinding: Binding<Bool> {
        Binding(
            get: { model.updateState.allowPrerelease },
            set: { newValue in
                Task { await model.setAllowPrereleaseUpdates(newValue) }
            }
        )
    }

    var body: some View {
        WebAlignedList {
            Section {
                LabeledContent("当前版本") {
                    Text("v\(updateState.currentVersion)")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                LabeledContent("构建号") {
                    Text(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(.secondary)
                }

                updateStatusRow

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await model.checkForAppUpdates(manual: true) }
                } label: {
                    HStack(spacing: 10) {
                        if updateState.status == .checking {
                            WebSpinner(size: 16, color: .secondary)
                                .frame(width: 22, alignment: .center)
                        } else {
                            AppSymbol("arrow.clockwise", size: 17)
                                .foregroundStyle(AppTheme.mutedForeground(colorScheme))
                                .frame(width: 22, alignment: .center)
                        }
                        Text(updateState.status == .checking ? "正在检查更新…" : "检查更新")
                            .font(.body)
                            .foregroundStyle(.primary)
                        Spacer(minLength: 8)
                        if let checkedLabel = AppUpdateCopy.lastCheckedLabel(from: updateState.lastCheckedAt),
                           updateState.status != .checking {
                            Text(checkedLabel)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .disabled(updateState.status == .checking)
                .accessibilityIdentifier("settings.about.checkUpdates")

                Toggle(isOn: allowPrereleaseBinding) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("接收测试版更新")
                            .font(.body)
                        Text("包含 Alpha、Beta 与 RC 测试版本提醒")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
                .accessibilityIdentifier("settings.about.prereleaseToggle")
            } header: {
                Text("版本与更新")
            }

            Section("v3 新特性概览") {
                aboutHighlight(
                    title: "液态玻璃原生壳与混合渲染",
                    detail: "保留原生侧滑工作台与液态玻璃控件，无缝衔接会话时间线、终端与云盘。"
                )
                aboutHighlight(
                    title: "端到端加密与 8 位安全码配对",
                    detail: "支持全链路端到端加密设备直连与防降级校验，连服务器也无法读取对话与目录。"
                )
                aboutHighlight(
                    title: "模型网关跨端同步与原生直连",
                    detail: "在设置中统一管理 Tokens Anywhere 与自定义多协议配置，按厂商筛选并原生写入各台电脑的 Agent。"
                )
            }

            Section {
                NavigationLink(value: SettingsSubpageRoute.privacy) {
                    SettingsRow(title: PrivacyPolicyCopy.title, symbol: "hand.raised")
                }

                NavigationLink {
                    ScrollView {
                        Text(lucideLicense)
                            .font(.footnote.monospaced())
                            .textSelection(.enabled)
                            .padding(22)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .navigationTitle("开源许可声明")
                    .navigationBarTitleDisplayMode(.inline)
                } label: {
                    SettingsRow(title: "开源许可声明", symbol: "doc.text")
                }
            }
        }
        .settingsPage("关于")
        .sheet(isPresented: $showingFullReleaseSheet) {
            AppUpdateSheet(model: model)
                .tint(.primary)
        }
    }

    @ViewBuilder
    private var updateStatusRow: some View {
        switch updateState.status {
        case .available:
            if let release = updateState.latestRelease {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .center, spacing: 8) {
                        Circle()
                            .fill(updateState.isIgnored ? AppTheme.mutedForeground(colorScheme) : AppUpdateCopy.indicatorColor)
                            .frame(width: 7, height: 7)
                        Text("发现新版本 v\(release.version)")
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.primary)
                        if UpdateVersion.isPrerelease(release.version) {
                            Text("测试版")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                                .background(
                                    Capsule(style: .continuous)
                                        .fill(AppTheme.secondaryFill(colorScheme))
                                )
                        }
                        if updateState.isIgnored {
                            Text("已忽略")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 4)
                    }

                    if let dateLabel = AppUpdateCopy.releaseDateLabel(from: release.releaseDate) {
                        Text(dateLabel)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    if !release.releaseNoteBlocks.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            ReleaseNotesContentView(blocks: release.releaseNoteBlocks, maxBlocks: 6)
                            if release.releaseNoteBlocks.count > 6 {
                                Button {
                                    showingFullReleaseSheet = true
                                } label: {
                                    Text("查看完整更新说明")
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(.primary)
                                }
                                .buttonStyle(.plain)
                                .padding(.top, 2)
                            }
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .fill(AppTheme.mutedFill(colorScheme))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(AppTheme.border(colorScheme), lineWidth: 0.75)
                        )
                    }

                    HStack(spacing: 10) {
                        Button {
                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                            model.openAppUpdateDestination(for: release)
                        } label: {
                            HStack(spacing: 6) {
                                Text("前往更新")
                                    .font(.subheadline.weight(.medium))
                                AppSymbol("arrow.up.right", size: 13)
                            }
                            .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(
                                Capsule(style: .continuous)
                                    .fill(AppTheme.primaryControlBackground(colorScheme))
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("settings.about.goToUpdate")

                        if !updateState.isIgnored {
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                Task { await model.ignoreLatestAppUpdate() }
                            } label: {
                                Text("忽略此版本")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 8)
                                    .background(
                                        Capsule(style: .continuous)
                                            .fill(AppTheme.secondaryFill(colorScheme))
                                    )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("settings.about.ignoreVersion")
                        }
                        Spacer(minLength: 0)
                    }

                    Text(AppUpdateCopy.destinationHint(for: model.installChannel, appStoreURL: AppModel.configuredAppStoreURL))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                .padding(.vertical, 4)
            }

        case .upToDate:
            HStack(spacing: 8) {
                AppSymbol("checkmark.circle", size: 16)
                    .foregroundStyle(AppUpdateCopy.indicatorColor)
                Text("已是最新版本")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .padding(.vertical, 2)

        case .error:
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    AppSymbol("exclamationmark.circle", size: 15)
                        .foregroundStyle(.red)
                    Text(updateState.errorMessage ?? "暂时无法检查更新，请检查网络后重试。")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.vertical, 2)

        case .idle, .checking:
            EmptyView()
        }
    }

    private func aboutHighlight(title: String, detail: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title)
                .font(.subheadline.weight(.semibold))
            Text(detail)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 2)
    }

    static var version: String {
        AppModel.currentAppVersion
    }

    private var lucideLicense: String {
        Bundle.main.url(forResource: "Lucide", withExtension: "txt")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) }
            ?? "Lucide · ISC License"
    }
}
