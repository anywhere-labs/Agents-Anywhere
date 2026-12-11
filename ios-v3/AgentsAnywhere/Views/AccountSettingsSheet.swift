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

struct SettingsRow: View {
    let title: String
    let symbol: String
    var value: String? = nil

    var body: some View {
        if let value, !value.isEmpty {
            LabeledContent {
                Text(value)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            } label: {
                Label(title, appSymbol: symbol)
            }
        } else {
            Label(title, appSymbol: symbol)
        }
    }
}

// MARK: - Root Settings Sheet

private enum SettingsSubpageRoute: String, Hashable {
    case appearance
    case language
    case chatDetail
    case sendWhileRunning
    case newSessionComposer
    case notifications
    case providers
    case account
    case drive
    case apps
    case encryption
    case privacy
    case about
}

struct AccountSettingsSheet: View {
    @Bindable var model: AppModel
    var onRequestPushPermission: () -> Void = {}

    @Environment(\.dismiss) private var dismiss
    @AppStorage(SidebarPreferences.sessionListKey) private var showsSessionList = false

    @State private var path: [SettingsSubpageRoute] = []
    @State private var confirmsSignOut = false
    @State private var driveQuotaSummary: String?
    @State private var didApplyDebugSubpage = false

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if let me = model.currentUser {
                    Section {
                        HStack(spacing: 16) {
                            AccountAvatarView(displayName: me.label, size: 60)
                            VStack(alignment: .leading, spacing: 5) {
                                Text(me.label)
                                    .font(.title3.weight(.semibold))
                                if !me.email.isEmpty {
                                    Text(me.email)
                                        .font(.subheadline)
                                        .foregroundStyle(.secondary)
                                }
                                HStack(spacing: 6) {
                                    Text(me.isAdmin == true ? "管理员" : "成员")
                                    if let plan = me.plan, !plan.isEmpty {
                                        Text("· \(plan.uppercased())")
                                    }
                                }
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 12)
                    }
                    .listRowSeparator(.hidden)
                }

                // Group 1 (when signed in): 账号与云端 (`account`, `providers`, `drive`, `apps`)
                // Per v3-client-design-and-pitfalls §7.1: placed ABOVE「此应用」when signed in, hidden when signed out.
                if model.currentUser != nil {
                    Section {
                        NavigationLink(value: SettingsSubpageRoute.account) {
                            SettingsRow(
                                title: "账号",
                                symbol: "person.crop.circle",
                                value: URL(string: model.serverURLText)?.host ?? model.serverURLText
                            )
                        }

                        NavigationLink(value: SettingsSubpageRoute.providers) {
                            SettingsRow(
                                title: "模型凭据",
                                symbol: "sparkles"
                            )
                        }

                        NavigationLink(value: SettingsSubpageRoute.drive) {
                            SettingsRow(
                                title: "云端服务",
                                symbol: "cloud",
                                value: driveQuotaSummary
                            )
                        }

                        NavigationLink(value: SettingsSubpageRoute.apps) {
                            SettingsRow(
                                title: "授权应用",
                                symbol: "key"
                            )
                        }
                    } header: {
                        Text("账号与云端")
                    } footer: {
                        Text("在这里统一保存模型密钥，随时一键配置到各台在线电脑上的 Agent。")
                    }
                }

                // Group 2: 此应用 (`general`, `notifications`, `advanced`, `about`)
                Section("此应用 · 通用") {
                    NavigationLink(value: SettingsSubpageRoute.appearance) {
                        SettingsRow(
                            title: "外观",
                            symbol: "circle.lefthalf.filled",
                            value: model.appearance.title
                        )
                    }

                    NavigationLink(value: SettingsSubpageRoute.language) {
                        SettingsRow(
                            title: "语言",
                            symbol: "globe",
                            value: SettingsLanguagePage.currentLanguage
                        )
                    }

                    NavigationLink(value: SettingsSubpageRoute.chatDetail) {
                        SettingsRow(
                            title: "步骤展开程度",
                            symbol: "slider.horizontal.2",
                            value: model.chatDetail.title
                        )
                    }

                    NavigationLink(value: SettingsSubpageRoute.sendWhileRunning) {
                        SettingsRow(
                            title: "运行中发送方式",
                            symbol: "bolt",
                            value: model.sendWhileRunning.title
                        )
                    }

                    NavigationLink(value: SettingsSubpageRoute.newSessionComposer) {
                        SettingsRow(
                            title: "新对话输入框位置",
                            symbol: "bubble.left",
                            value: model.newSessionComposerPlacement.title
                        )
                    }

                    Toggle(isOn: Binding(
                        get: { !showsSessionList },
                        set: { showsSessionList = !$0 }
                    )) {
                        Label("项目分组侧边栏", appSymbol: "folder")
                            .labelStyle(.titleAndIcon)
                    }
                    .tint(.green)
                }

                Section("通知与高级") {
                    NavigationLink(value: SettingsSubpageRoute.notifications) {
                        SettingsRow(
                            title: "通知",
                            symbol: "bell",
                            value: pushShortSummary
                        )
                    }

                    NavigationLink(value: SettingsSubpageRoute.encryption) {
                        let pinnedCount = model.trust.allRecords().count
                        SettingsRow(
                            title: "设备信任与密钥",
                            symbol: "lock",
                            value: pinnedCount > 0 ? "\(pinnedCount) 台已批准" : "未配对"
                        )
                    }

                    Toggle(isOn: $model.autoReorderSessionOnSend) {
                        Label("发送后自动前移对话", appSymbol: "arrow.up")
                            .labelStyle(.titleAndIcon)
                    }
                    .tint(.green)

                    Toggle(isOn: $model.autoReorderProjectOnSend) {
                        Label("发送后自动前移项目", appSymbol: "pin")
                            .labelStyle(.titleAndIcon)
                    }
                    .tint(.green)
                }

                Section("关于") {
                    NavigationLink(value: SettingsSubpageRoute.privacy) {
                        SettingsRow(title: PrivacyPolicyCopy.title, symbol: "hand.raised")
                    }

                    NavigationLink(value: SettingsSubpageRoute.about) {
                        SettingsRow(
                            title: "关于与更新日志",
                            symbol: "info.circle",
                            value: SettingsAboutPage.version
                        )
                    }
                }

                if model.currentUser != nil {
                    Section {
                        Button(role: .destructive) {
                            confirmsSignOut = true
                        } label: {
                            SettingsRow(title: "退出登录", symbol: "rectangle.portrait.and.arrow.forward")
                                .foregroundStyle(.red)
                        }
                    } footer: {
                        Text("Agents Anywhere · \(SettingsAboutPage.version)")
                            .font(.footnote)
                            .frame(maxWidth: .infinity)
                            .padding(.top, 16)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                SheetCloseToolbar { dismiss() }
            }
            .navigationDestination(for: SettingsSubpageRoute.self) { route in
                switch route {
                case .appearance:
                    AppearanceSettingsPage(model: model)
                case .language:
                    SettingsLanguagePage()
                case .chatDetail:
                    ChatStepDetailSettingsPage(model: model)
                case .sendWhileRunning:
                    SendWhileRunningSettingsPage(model: model)
                case .newSessionComposer:
                    NewSessionComposerSettingsPage(model: model)
                case .notifications:
                    NotificationsSettingsPage(
                        model: model,
                        onRequestPushPermission: onRequestPushPermission
                    )
                case .providers:
                    EmbeddedProvidersSettingsPage(model: model)
                case .account:
                    AccountAndQuotaSettingsPage(model: model)
                case .drive:
                    DriveStorageSettingsPage(model: model, onOpenDrive: {
                        model.destination = .drive(path: "/")
                        dismiss()
                    })
                case .apps:
                    AuthorizedAppsSettingsPage(model: model)
                case .encryption:
                    EncryptionAndTrustSettingsPage(model: model)
                case .privacy:
                    PrivacyPolicyContent()
                        .settingsPage(PrivacyPolicyCopy.title)
                case .about:
                    SettingsAboutPage()
                }
            }
            .refreshable {
                if let fresh = try? await model.auth.refreshCurrentUser(force: true) {
                    model.currentUser = fresh
                }
                await preloadDriveSummary()
            }
            .alert("退出登录？", isPresented: $confirmsSignOut) {
                Button("取消", role: .cancel) {}
                Button("退出登录", role: .destructive) {
                    Task {
                        await model.signOut()
                        dismiss()
                    }
                }
            } message: {
                Text("当前账号在本设备保存的登录凭据将被移除。你的服务器账号、连接设备与历史对话不会受影响。")
            }
            .task {
                #if DEBUG
                if !didApplyDebugSubpage,
                   let raw = ProcessInfo.processInfo.environment["AA_DEBUG_SETTINGS_SUBPAGE"],
                   let target = SettingsSubpageRoute(rawValue: raw)
                {
                    didApplyDebugSubpage = true
                    path = [target]
                }
                #endif
                await preloadDriveSummary()
            }
        }
        .environment(\.closeSettings, { dismiss() })
        .appSheetPresentation(.expanded)
    }

    private var pushShortSummary: String {
        guard model.pushEnabledByUser else { return "已关闭" }
        if model.pushState.lastError != nil { return "需检查" }
        if model.pushState.activeRoute == .disabled { return "服务端未开启" }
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

// MARK: - 1. 常规子页面

private struct AppearanceSettingsPage: View {
    @Bindable var model: AppModel

    var body: some View {
        List {
            Section {
                ForEach(AppAppearance.allCases) { option in
                    InlineSelectionButton(
                        title: option.title,
                        isSelected: model.appearance == option
                    ) {
                        model.appearance = option
                    }
                }
            }
        }
        .settingsPage("外观")
    }
}

private struct SettingsLanguagePage: View {
    @Environment(\.openURL) private var openURL

    var body: some View {
        List {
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
        Bundle.main.preferredLocalizations.first?.lowercased().hasPrefix("en") == true ? "English" : "简体中文"
    }
}

private struct ChatStepDetailSettingsPage: View {
    @Bindable var model: AppModel

    var body: some View {
        List {
            Section {
                ForEach(ChatStepDetail.allCases) { level in
                    InlineSelectionButton(
                        title: level.title,
                        isSelected: model.chatDetail == level
                    ) {
                        model.chatDetail = level
                    }
                }
            } footer: {
                Text("控制对话中工具调用与思考步骤的默认展开层级，随时也可在单条消息上手动展开。")
            }
        }
        .settingsPage("步骤展开程度")
    }
}

private struct SendWhileRunningSettingsPage: View {
    @Bindable var model: AppModel

    var body: some View {
        List {
            Section {
                ForEach(SendWhileRunningMode.allCases) { mode in
                    InlineSelectionButton(
                        title: mode.title,
                        isSelected: model.sendWhileRunning == mode
                    ) {
                        model.sendWhileRunning = mode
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

    var body: some View {
        List {
            Section {
                ForEach(NewSessionComposerPlacement.allCases) { placement in
                    InlineSelectionButton(
                        title: placement.title,
                        detail: placement.detail,
                        isSelected: model.newSessionComposerPlacement == placement
                    ) {
                        model.newSessionComposerPlacement = placement
                    }
                }
            } footer: {
                Text("居中模式与网页版一致，选型胶囊与输入卡片视线集中；底部模式更适合单手握持输入，发起对话后输入框保持在屏幕底部。")
            }
        }
        .settingsPage("新对话输入框位置")
    }
}

// MARK: - 2. 通知子页面 (`notifications`)

private struct NotificationsSettingsPage: View {
    @Bindable var model: AppModel
    var onRequestPushPermission: () -> Void

    @Environment(\.openURL) private var openURL
    @State private var authStatus: UNAuthorizationStatus = .notDetermined

    var body: some View {
        List {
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
                    Label("启用通知", appSymbol: "bell")
                        .labelStyle(.titleAndIcon)
                }
                .tint(.green)

                LabeledContent("系统通知权限", value: systemPermissionText)

                if authStatus == .denied {
                    Button("前往系统设置开启通知权限") {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            openURL(url)
                        }
                    }
                } else if authStatus == .notDetermined {
                    Button("请求系统通知权限") {
                        onRequestPushPermission()
                        Task {
                            try? await Task.sleep(for: .milliseconds(600))
                            await refreshAuthorizationStatus()
                        }
                    }
                }

                Toggle(isOn: $model.notifyOnlyWhenBackground) {
                    Label("仅在后台时横幅提醒", appSymbol: "moon")
                        .labelStyle(.titleAndIcon)
                }
                .tint(.green)
                .disabled(!model.pushEnabledByUser)

                Toggle(isOn: $model.notifySound) {
                    Label("提示音", appSymbol: "sparkles")
                        .labelStyle(.titleAndIcon)
                }
                .tint(.green)
                .disabled(!model.pushEnabledByUser)

                LabeledContent("推送通道", value: pushChannelDescription)
            } header: {
                Text("提醒方式")
            } footer: {
                Text("端到端加密设备仅推送不含对话标题与正文的通知提醒。")
            }

            Section("通知事件") {
                Toggle(isOn: $model.notifyOnApproval) {
                    Label("等待审批时", appSymbol: "hand.raised")
                        .labelStyle(.titleAndIcon)
                }
                .tint(.green)
                .disabled(!model.pushEnabledByUser)

                Toggle(isOn: $model.notifyOnComplete) {
                    Label("任务完成时", appSymbol: "checkmark.circle")
                        .labelStyle(.titleAndIcon)
                }
                .tint(.green)
                .disabled(!model.pushEnabledByUser)

                Toggle(isOn: $model.notifyOnError) {
                    Label("执行出错时", appSymbol: "exclamationmark.circle")
                        .labelStyle(.titleAndIcon)
                }
                .tint(.green)
                .disabled(!model.pushEnabledByUser)
            }

            Section {
                Button {
                    Task {
                        try? await LocalNotificationDispatcher.postTestNotification(from: model)
                        await refreshAuthorizationStatus()
                    }
                } label: {
                    Label("发送测试通知", appSymbol: "bell")
                }
                .disabled(!model.pushEnabledByUser)
            } footer: {
                Text("将发送一条带 Agent 标志与设备颜色圆点的本地通知横幅。")
            }
        }
        .settingsPage("通知")
        .task {
            await refreshAuthorizationStatus()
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
            return "服务端未启用推送"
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

// MARK: - 3. 模型供应商内嵌 WebView 子页面 (`chrome.route.kind == "providers"`)

private struct EmbeddedProvidersSettingsPage: View {
    @Bindable var model: AppModel

    var body: some View {
        EmbeddedProvidersWebContainer(model: model)
            .ignoresSafeArea(edges: .bottom)
            .navigationTitle("模型供应商")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                EmbeddedProvidersCloseToolbar()
            }
    }
}

private struct EmbeddedProvidersCloseToolbar: ToolbarContent {
    @Environment(\.closeSettings) private var close

    var body: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            SheetCloseButton(action: close)
        }
    }
}

private struct EmbeddedProvidersWebContainer: UIViewControllerRepresentable {
    let model: AppModel

    func makeUIViewController(context: Context) -> EmbeddedProvidersViewController {
        EmbeddedProvidersViewController(model: model)
    }

    func updateUIViewController(_ uiViewController: EmbeddedProvidersViewController, context: Context) {
        uiViewController.syncDevicesIfReady()
    }
}

private final class EmbeddedProvidersViewController: UIViewController {
    private let model: AppModel
    private let auxHost = NativeWebViewHost(opaqueBackground: true)
    private lazy var overlays = NativeOverlayCoordinator(presenter: self, model: model)
    private var webView: WKWebView?
    private let loadingSpinner = UIActivityIndicatorView(style: .medium)
    private var contentMounted = false
    private var fallbackRevealWorkItem: DispatchWorkItem?

    static let webCanvasBackgroundColor = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }

    init(model: AppModel) {
        self.model = model
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.webCanvasBackgroundColor

        loadingSpinner.hidesWhenStopped = true
        loadingSpinner.color = .secondaryLabel
        loadingSpinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(loadingSpinner)
        NSLayoutConstraint.activate([
            loadingSpinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            loadingSpinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
        loadingSpinner.startAnimating()

        bindBridge()

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.webView?.backgroundColor = Self.webCanvasBackgroundColor
            self.webView?.scrollView.backgroundColor = Self.webCanvasBackgroundColor
            self.webView?.underPageBackgroundColor = Self.webCanvasBackgroundColor
            self.pushThemeAndRoute()
        }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        attachWebViewIfNeeded()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        attachWebViewIfNeeded()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        attachWebViewIfNeeded()
        pushThemeOnly()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isMovingFromParent || isBeingDismissed || navigationController?.isBeingDismissed == true {
            fallbackRevealWorkItem?.cancel()
            fallbackRevealWorkItem = nil
            loadingSpinner.stopAnimating()
            auxHost.onMessage = nil
            auxHost.onReady = nil
            auxHost.teardownAuxiliaryWebView()
            webView = nil
        }
    }

    func syncDevicesIfReady() {
        guard auxHost.isReady else { return }
        pushRoute()
    }

    private func attachWebViewIfNeeded() {
        guard webView == nil, view.bounds.width > 0 else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        let insets = BridgeInsets(
            top: 0,
            bottom: Double(view.safeAreaInsets.bottom),
            left: Double(view.safeAreaInsets.left),
            right: Double(view.safeAreaInsets.right)
        )
        let wv = auxHost.ensureWebView(initialScheme: scheme, initialInsets: insets, initialFontScale: scale)
        wv.frame = view.bounds
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.scrollView.topEdgeEffect.isHidden = true
        wv.scrollView.bounces = true
        wv.scrollView.alwaysBounceVertical = true
        // Keep `wv` unoccluded and `alpha = 1` so WebKit never enters visual-idle throttling;
        // `wv` itself uses `opaqueBackground: true` (`#000000` / `#FFFFFF`), and `loadingSpinner` sits cleanly above it.
        wv.alpha = 1
        view.insertSubview(wv, belowSubview: loadingSpinner)
        setContentScrollView(wv.scrollView, for: .top)
        self.webView = wv
        pushThemeAndRoute()
    }

    private func markMounted() {
        guard !contentMounted else { return }
        contentMounted = true
        fallbackRevealWorkItem?.cancel()
        fallbackRevealWorkItem = nil
        loadingSpinner.stopAnimating()
    }

    private func pushThemeOnly() {
        guard isViewLoaded else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        let insets = BridgeInsets(
            top: 0,
            bottom: Double(view.safeAreaInsets.bottom),
            left: Double(view.safeAreaInsets.left),
            right: Double(view.safeAreaInsets.right)
        )
        auxHost.send(.chromeTheme(BridgeTheme(
            scheme: scheme,
            insets: insets,
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )))
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        auxHost.send(.chromeLocale(lang))
    }

    private func pushRoute() {
        let encodedDevices: JSONValue? = {
            guard let data = try? JSONEncoder().encode(model.devices),
                  let val = try? JSONDecoder().decode(JSONValue.self, from: data)
            else { return nil }
            return val
        }()
        auxHost.send(.chromeRoute(BridgeRoute(
            kind: "providers",
            userID: model.currentUser?.id,
            devices: encodedDevices
        )))
    }

    private func pushThemeAndRoute() {
        pushThemeOnly()
        pushRoute()
    }

    private func bindBridge() {
        auxHost.onReady = { [weak self] in
            guard let self else { return }
            self.pushThemeAndRoute()
            let fallback = DispatchWorkItem { [weak self] in
                self?.markMounted()
            }
            self.fallbackRevealWorkItem?.cancel()
            self.fallbackRevealWorkItem = fallback
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: fallback)
        }

        auxHost.onMessage = { [weak self] message in
            guard let self else { return }
            switch message {
            case .chromeActions:
                self.markMounted()
            case .haptic(let kind):
                self.overlays.triggerHaptic(kind)
            case .copy(let text):
                UIPasteboard.general.string = text
                self.overlays.triggerHaptic("success")
            case .navOpenLink(let url), .navOpenPreview(let url):
                self.overlays.presentSafari(urlString: url)
            case .uiConfirm(let reqID, let title, let msg, let confirmLabel, let cancelLabel, let destructive, let anchor):
                self.overlays.presentConfirm(
                    reqID: reqID,
                    title: title,
                    message: msg,
                    confirmLabel: confirmLabel,
                    cancelLabel: cancelLabel,
                    destructive: destructive,
                    anchor: anchor,
                    host: self.auxHost
                )
            case .uiMenu(let reqID, let title, let options, let anchor):
                self.overlays.presentMenu(reqID: reqID, title: title, options: options, anchor: anchor, host: self.auxHost)
            case .uiPrompt(let reqID, let title, let msg, let placeholder, let initialValue, let confirmLabel):
                self.overlays.presentPrompt(
                    reqID: reqID,
                    title: title,
                    message: msg,
                    placeholder: placeholder,
                    initialValue: initialValue,
                    confirmLabel: confirmLabel,
                    host: self.auxHost
                )
            case .uiToast(let message, let tone):
                self.overlays.presentToast(message: message, tone: tone)
            case .httpRequest(let reqID, let method, let path, let headers, let bodyBase64):
                self.overlays.forwardHTTPRequest(
                    reqID: reqID,
                    method: method,
                    path: path,
                    headers: headers,
                    bodyBase64: bodyBase64,
                    host: self.auxHost
                )
            case .rpcUnary(let reqID, let deviceID, let service, let method, let payload):
                Task {
                    do {
                        let res = try await self.model.tunnels.invokeWhitelistedUnary(
                            deviceID: deviceID, service: service, method: method, payload: payload
                        )
                        self.auxHost.send(.rpcUnaryResult(reqID: reqID, ok: true, data: res, errorCode: nil, errorMessage: nil))
                    } catch {
                        let mapped = BridgeErrorMapper.wireError(for: error)
                        self.auxHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: mapped.code, errorMessage: mapped.message))
                    }
                }
            default:
                break
            }
        }
    }
}

// MARK: - 4. 账户与配额、云盘存储、已授权应用 (`account`, `drive`, `apps`)

private struct AccountAndQuotaSettingsPage: View {
    @Bindable var model: AppModel

    @State private var authConfig: AuthConfigResponse?
    @State private var driveQuota: DriveQuotaResponse?
    @State private var isLoading = false
    @State private var loadError: String?
    @State private var copiedServer = false

    var body: some View {
        List {
            if let me = model.currentUser {
                Section("账户信息") {
                    LabeledContent("显示名称", value: me.label)
                    if !me.email.isEmpty {
                        LabeledContent("邮箱", value: me.email)
                    }
                    LabeledContent("角色", value: me.isAdmin == true ? "管理员" : "成员")
                    if let plan = me.plan, !plan.isEmpty {
                        LabeledContent("套餐", value: plan.uppercased())
                    }
                    LabeledContent(
                        "认证方式",
                        value: authConfig?.authMode == "oidc" ? "单点登录 (OIDC)" : "账号密码"
                    )
                    if let issuer = authConfig?.oidc?.issuer, let url = URL(string: issuer) {
                        Link(destination: url) {
                            Label("前往账号中心管理资料", appSymbol: "arrow.up.right")
                        }
                    }
                }
            }

            Section("服务器连接") {
                LabeledContent("状态", value: model.devicesError == nil ? "已连接" : "重连中")
                if !model.serverURLText.isEmpty {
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

            Section("账户配额") {
                if isLoading && driveQuota == nil && model.currentUser?.entitlements == nil {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("正在加载配额…")
                            .foregroundStyle(.secondary)
                    }
                } else if let loadError, driveQuota == nil {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("无法读取配额：\(loadError)")
                            .font(.footnote)
                            .foregroundStyle(.red)
                        Button("重试") {
                            Task { await loadDetails() }
                        }
                        .font(.footnote.weight(.medium))
                    }
                } else {
                    if let maxDev = model.currentUser?.entitlements?["aa.max_devices"]?.intValue {
                        LabeledContent("最大设备数", value: maxDev <= 0 ? "不限" : "\(maxDev) 台")
                    }
                    if let quota = driveQuota, quota.enabled {
                        LabeledContent(
                            "云盘总容量",
                            value: quota.quotaBytes > 0
                                ? ByteCountFormatter.string(fromByteCount: quota.quotaBytes, countStyle: .file)
                                : "不限"
                        )
                        LabeledContent(
                            "单文件上限",
                            value: quota.maxFileBytes > 0
                                ? ByteCountFormatter.string(fromByteCount: quota.maxFileBytes, countStyle: .file)
                                : "不限"
                        )
                        let days = max(1, Int(round(Double(quota.defaultTTLSeconds) / 86400.0)))
                        LabeledContent("默认文件保留期", value: "\(days) 天")
                    } else {
                        LabeledContent("云盘服务", value: "未启用")
                    }
                }
            }
        }
        .settingsPage("账户与配额")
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
        List {
            Section {
                if isLoading && quota == nil {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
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
        .settingsPage("云盘存储")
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
        List {
            Section {
                if isLoading && grants.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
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
                Text("通过 OAuth 授权的工具仅能在所选权限范围内操作未开启端到端加密的设备。")
            }
        }
        .settingsPage("已授权应用")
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
        List {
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
                                Text(rec.deviceNameHint ?? rec.deviceID)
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
                            HStack(spacing: 10) {
                                AppSymbol("exclamationmark.shield", size: 16)
                                    .foregroundStyle(.orange)
                                Text(dev.name)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Text("去核对")
                                    .font(.footnote.weight(.medium))
                                    .foregroundStyle(.secondary)
                                AppSymbol("chevron.right", size: 14)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
            }

            Section("缓存与密钥库") {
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
                    SettingsRow(title: "重置本机加密密钥库…", symbol: "bolt.horizontal.circle")
                        .foregroundStyle(.red)
                }
            }
        }
        .settingsPage("加密与信任")
        .onAppear(perform: reload)
        .alert(
            "取消信任「\(unpairingTarget?.deviceNameHint ?? unpairingTarget?.deviceID ?? "该设备")」？",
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
        .alert("重置本机加密密钥库？", isPresented: $confirmsResetVault) {
            Button("取消", role: .cancel) {}
            Button("清空并重置", role: .destructive) {
                Task {
                    await model.resetLocalEncryptionVault()
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    reload()
                }
            }
        } message: {
            Text("这将重新生成本机加密密钥并移除所有已配对设备的信任记录。你的账号与各台电脑上的本地数据不受影响，但所有端到端加密电脑均需重新核对 8 位安全码。")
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
    var body: some View {
        List {
            Section {
                LabeledContent("版本", value: Self.version)
                LabeledContent(
                    "构建号",
                    value: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "1"
                )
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
                    title: "模型供应商跨端同步与下发",
                    detail: "在设置中统一管理模型密钥，可一键同步并配置到各台在线电脑的 Agent。"
                )
            }

            Section {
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
        .settingsPage("关于与更新")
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
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "3.0.0"
    }

    private var lucideLicense: String {
        Bundle.main.url(forResource: "Lucide", withExtension: "txt")
            .flatMap { try? String(contentsOf: $0, encoding: .utf8) }
            ?? "Lucide · ISC License"
    }
}
