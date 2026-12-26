// 1:1 port of V2 `ServiceEntryView` + `AuthLayout` + `ManualLoginView`, adapted to v3 control-plane contracts:
//   - Welcome Screen: `AAWordmark(fontSize: 42)` + "将这台设备连接到你的工作区。"
//       1. Primary `.prominent` Liquid Glass button: "扫码登录" (`qrcode.viewfinder`) -> `QRCodeLoginView` sheet
//       2. Secondary Liquid Glass button: "手动登录" (`link`) -> `ManualLoginView` sheet
//       3. Bottom safe-area link: "隐私政策" -> `PrivacyPolicySheet`
//   - Manual Login Sheet:
//       - "连接 Anywhere Cloud" (`https://v3.agents-anywhere.com/api/control`) or "连接自托管服务器"
//       - Automatic `/api/control` path probing for bare single-domain origins
//       - Pure OIDC servers (`auth_mode == "oidc"`): unified RFC 8628 `full`-tier browser authorization (`SFSafariViewController`)
//       - Local / Hybrid servers (`auth_mode == "local"`): Login / Register `UnderlinedTextField` form + optional OAuth
//       - Finishes on V2's `AuthResultView` ("登录成功" -> "进入工作台")

import AAClientCore
import AuthenticationServices
import SafariServices
import SwiftUI
import UIKit

// MARK: - Shared V2 Auth Layout Primitives

struct AuthScreen<Content: View>: View {
    let title: String
    let subtitle: String?
    let showsCancel: Bool
    let onCancel: () -> Void
    @ViewBuilder let content: Content
    @Environment(\.colorScheme) private var colorScheme

    init(
        title: String,
        subtitle: String? = nil,
        showsCancel: Bool = true,
        onCancel: @escaping () -> Void,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.subtitle = subtitle
        self.showsCancel = showsCancel
        self.onCancel = onCancel
        self.content = content()
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 28) {
                if let subtitle {
                    Text(subtitle)
                        .font(.title3)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }

                content
            }
            .padding(.horizontal, 22)
            .padding(.top, 22)
            .padding(.bottom, 34)
            .frame(maxWidth: 520, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.large)
        .toolbar {
            if showsCancel {
                SheetCloseToolbar(action: onCancel)
            }
        }
    }
}

struct AuthWelcomeLayout<Content: View>: View {
    @ViewBuilder let content: Content
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(spacing: 28) {
            Spacer()
            content
            Spacer()
        }
        .padding(.horizontal, 28)
        .padding(.vertical, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(AppTheme.appBackground(colorScheme).ignoresSafeArea())
    }
}

struct AuthBrandLockup: View {
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(spacing: 18) {
            AAWordmark(fontSize: AAWordmark.brandFontSize)
                .foregroundStyle(AppTheme.primaryText(colorScheme))

            Text("将这台设备连接到你的工作区。")
                .font(.body)
                .foregroundStyle(AppTheme.secondaryText(colorScheme))
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct AuthResultView: View {
    let title: String
    let message: String
    let buttonTitle: String
    let buttonSystemImage: String
    let symbolName: String
    let symbolColor: Color
    var isLoading = false
    let action: () -> Void

    var body: some View {
        AuthWelcomeLayout {
            VStack(spacing: 26) {
                VStack(spacing: 16) {
                    AppSymbol(symbolName, size: 56)
                        .foregroundStyle(symbolColor)

                    VStack(spacing: 8) {
                        Text(title)
                            .font(.system(size: 34, weight: .bold))
                            .multilineTextAlignment(.center)

                        Text(message)
                            .font(.body)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }

                AppGlassButton(
                    buttonTitle,
                    systemImage: buttonSystemImage,
                    style: .prominent,
                    isLoading: isLoading,
                    disabled: isLoading,
                    action: action
                )
                .frame(maxWidth: 340)
            }
        }
    }
}

// MARK: - 1:1 V2 Service Entry Welcome Screen

private enum ActiveAuthSheet: Identifiable {
    case qrCode(debugPayload: String?)
    case manual(ManualLoginView.InitialLaunch)
    case privacy

    var id: String {
        switch self {
        case .qrCode: return "qr"
        case .manual(let mode): return "manual-\(mode)"
        case .privacy: return "privacy"
        }
    }
}

struct SignInView: View {
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(NavigationStore.self) private var navigation
    @Environment(SettingsStore.self) private var settings

    @Environment(\.openURL) private var openURL
    @State private var activeSheet: ActiveAuthSheet?
    @State private var didApplyDebugSheet = false

    var body: some View {
        NavigationStack {
            AuthWelcomeLayout {
                AuthBrandLockup()

                VStack(spacing: 12) {
                    AppGlassButton(
                        "扫码登录",
                        systemImage: "qrcode.viewfinder",
                        style: .prominent
                    ) {
                        activeSheet = .qrCode(debugPayload: nil)
                    }

                    AppGlassButton(
                        "手动登录",
                        systemImage: "link"
                    ) {
                        activeSheet = .manual(.chooser)
                    }

                    AppGlassButton(
                        LanEntryCopy.useOnLocalNetwork,
                        systemImage: "wifi"
                    ) {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        navigation.showingLanConnectSheet = true
                    }
                    .accessibilityIdentifier("signin.lanDirect")
                }
                .frame(maxWidth: 340)
            }
            .navigationTitle("")
            .safeAreaInset(edge: .bottom) {
                HStack(spacing: 14) {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        openURL(workspace.helpCenterURL)
                    } label: {
                        HStack(spacing: 3) {
                            Text(HelpCenterCopy.title)
                            AppSymbol("arrow.up.right", size: 11)
                        }
                    }
                    .frame(minHeight: 44)
                    .buttonStyle(.plain)
                    .accessibilityHint(HelpCenterCopy.openInBrowserHint)
                    .accessibilityIdentifier("signin.helpCenter")

                    Text("·")
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)

                    Button(PrivacyPolicyCopy.title) {
                        activeSheet = .privacy
                    }
                    .frame(minHeight: 44)
                    .buttonStyle(.plain)
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 24)
            }
        }
        .sheet(item: $activeSheet) { item in
            Group {
                switch item {
                case .qrCode(let debugPayload):
                    QRCodeLoginView(initialDebugPayloadJSON: debugPayload)
                case .manual(let mode):
                    ManualLoginView(initialLaunch: mode)
                case .privacy:
                    PrivacyPolicySheet()
                }
            }
            .preferredColorScheme(settings.appearance.colorScheme)
            .tint(.primary)
        }
        .onAppear {
            #if DEBUG
            if !didApplyDebugSheet,
               let raw = ProcessInfo.processInfo.environment["AA_DEBUG_OPEN_LOGIN_SHEET"],
               !raw.isEmpty
            {
                didApplyDebugSheet = true
                if raw == "cloud" {
                    activeSheet = .manual(.connectCloud)
                } else if raw == "qr" {
                    activeSheet = .qrCode(debugPayload: ProcessInfo.processInfo.environment["AA_DEBUG_QR_PAYLOAD"])
                } else if raw == "self_hosted" {
                    activeSheet = .manual(.selfHosted)
                } else if raw == "manual" {
                    activeSheet = .manual(.chooser)
                } else if raw == "privacy" {
                    activeSheet = .privacy
                } else if raw == "lan" || raw == "lan_manual" || raw == "lan_scan" || raw == "lan_confirm" {
                    navigation.showingLanConnectSheet = true
                }
            }
            #endif
        }
    }
}

// MARK: - 1:1 V2 Manual Login Sheet

private enum ManualLoginRoute: Hashable {
    case selfHosted
    case credentials(serverURL: String, config: AuthConfigResponse)
    case deviceFlowWaiting(serverURL: String, started: DeviceAuthStartResponse)
    case success
}

struct ManualLoginView: View {
    enum InitialLaunch: String, Hashable {
        case chooser
        case connectCloud
        case selfHosted
    }

    @Environment(WorkspaceStore.self) private var workspace
    var initialLaunch: InitialLaunch = .chooser

    static var cloudServer: String { AppChannelConfig.current.defaultServerURL }

    @Environment(\.dismiss) private var dismiss
    @State private var path: [ManualLoginRoute] = []
    @State private var serverInput: String = ""
    @State private var isProbing = false
    @State private var isEnteringWorkspace = false
    @State private var didRunInitialLaunch = false
    @State private var cloudRootStarted: (serverURL: String, started: DeviceAuthStartResponse)?
    @State private var cloudRootError: String?
    @State private var probeTask: Task<Void, Never>?
    @State private var alertMessage: String?

    var body: some View {
        NavigationStack(path: $path) {
            rootStepView
            .navigationDestination(for: ManualLoginRoute.self) { route in
                switch route {
                case .selfHosted:
                    selfHostedAddressView
                case .credentials(let serverURL, let config):
                    ManualCredentialsView(
                        workspace: workspace,
                        serverURL: serverURL,
                        config: config,
                        onCancel: close,
                        onStartDeviceFlow: { started in
                            path.append(.deviceFlowWaiting(serverURL: serverURL, started: started))
                        },
                        onSignedIn: {
                            UINotificationFeedbackGenerator().notificationOccurred(.success)
                            path.append(.success)
                        }
                    )
                case .deviceFlowWaiting(let serverURL, let started):
                    DeviceFlowBrowserStepView(
                        workspace: workspace,
                        serverURL: serverURL,
                        started: started,
                        onCancel: close,
                        onSignedIn: {
                            UINotificationFeedbackGenerator().notificationOccurred(.success)
                            path.append(.success)
                        }
                    )
                case .success:
                    AuthResultView(
                        title: "登录成功",
                        message: "这台设备已完成登录，进入工作台即可开始使用。",
                        buttonTitle: "进入工作台",
                        buttonSystemImage: "arrow.right",
                        symbolName: "checkmark.circle.fill",
                        symbolColor: .green,
                        isLoading: isEnteringWorkspace
                    ) {
                        guard !isEnteringWorkspace else { return }
                        isEnteringWorkspace = true
                        Task {
                            dismiss()
                            await workspace.enterSignedInWorkspace()
                        }
                    }
                    .navigationBarBackButtonHidden(true)
                }
            }
        }
        .appSheetPresentation(
            initialLaunch == .chooser ? .compact : .expanded,
            preferLarge: !path.isEmpty,
            collapseWhenCompact: true
        )
        .onAppear {
            if serverInput.isEmpty && !workspace.serverURLText.isEmpty && workspace.serverURLText != Self.cloudServer {
                serverInput = workspace.serverURLText
            }
            guard !didRunInitialLaunch else { return }
            didRunInitialLaunch = true
            switch initialLaunch {
            case .chooser:
                break
            case .connectCloud:
                startProbe(rawServer: Self.cloudServer, isCloud: true)
            case .selfHosted:
                break
            }
        }
        .onDisappear { cancelProbe() }
        .alert(
            "无法连接服务器",
            isPresented: Binding(
                get: { alertMessage != nil },
                set: { if !$0 { alertMessage = nil } }
            )
        ) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(alertMessage ?? "请检查服务器地址与网络连接。")
        }
    }

    @ViewBuilder
    private var rootStepView: some View {
        switch initialLaunch {
        case .chooser:
            AuthScreen(title: "手动登录", onCancel: close) {
                VStack(spacing: 16) {
                    AppGlassButton(
                        "连接 Anywhere Cloud",
                        systemImage: "cloud",
                        style: .prominent,
                        isLoading: isProbing && path.isEmpty,
                        disabled: isProbing
                    ) {
                        startProbe(rawServer: Self.cloudServer, isCloud: true)
                    }

                    AppGlassButton(
                        "连接自托管服务器",
                        systemImage: "server.rack",
                        disabled: isProbing
                    ) {
                        path.append(.selfHosted)
                    }

                    if isProbing && path.isEmpty {
                        Button("取消连接") { cancelProbe() }
                            .font(.subheadline)
                    }
                }
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity)
            }

        case .selfHosted:
            selfHostedAddressView

        case .connectCloud:
            if let ready = cloudRootStarted {
                DeviceFlowBrowserStepView(
                    workspace: workspace,
                    serverURL: ready.serverURL,
                    started: ready.started,
                    onCancel: close,
                    onSignedIn: {
                        UINotificationFeedbackGenerator().notificationOccurred(.success)
                        path.append(.success)
                    }
                )
            } else {
                AuthScreen(
                    title: "连接 Anywhere Cloud",
                    subtitle: "正在准备安全登录…",
                    onCancel: close
                ) {
                    VStack(alignment: .leading, spacing: 20) {
                        if let cloudRootError {
                            Text(cloudRootError)
                                .font(.footnote)
                                .foregroundStyle(.red)
                                .fixedSize(horizontal: false, vertical: true)

                            AppGlassButton(
                                "重试连接",
                                systemImage: "arrow.clockwise",
                                style: .prominent,
                                isLoading: isProbing,
                                disabled: isProbing
                            ) {
                                startProbe(rawServer: Self.cloudServer, isCloud: true)
                            }
                        } else {
                            HStack(spacing: 12) {
                                WebSpinner(size: 18)
                                Text("正在准备浏览器授权…")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.top, 6)
                        }
                    }
                }
            }
        }
    }

    private var selfHostedAddressView: some View {
        AuthScreen(
            title: "输入服务器地址",
            subtitle: "输入你的 Agents Anywhere 服务器地址，随后按服务器配置完成登录。",
            onCancel: close
        ) {
            VStack(alignment: .leading, spacing: 18) {
                UnderlinedTextField(
                    placeholder: "https://your-server.example.com",
                    text: $serverInput,
                    keyboardType: .URL,
                    textContentType: .URL,
                    submitLabel: .continue,
                    onSubmit: {
                        startProbe(rawServer: serverInput, isCloud: false)
                    }
                )
                .disabled(isProbing)

                AppGlassButton(
                    "继续",
                    systemImage: "arrow.right",
                    style: .prominent,
                    isLoading: isProbing,
                    disabled: isProbing || serverInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ) {
                    startProbe(rawServer: serverInput, isCloud: false)
                }

                Text("支持自托管密码登录、单点登录（SSO）以及浏览器安全授权会话。")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func close() {
        cancelProbe()
        dismiss()
    }

    private func cancelProbe() {
        probeTask?.cancel()
        probeTask = nil
        isProbing = false
    }

    private func startProbe(rawServer: String, isCloud: Bool) {
        let trimmed = rawServer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isProbing, !trimmed.isEmpty else { return }
        isProbing = true
        alertMessage = nil
        cloudRootError = nil
        probeTask = Task {
            defer { isProbing = false }
            do {
                let (resolvedURL, cfg) = try await Self.resolveControlServer(
                    rawServer: trimmed,
                    tryApiControlFallback: !isCloud,
                    httpService: workspace.kernel.peripherals.http
                )
                guard !Task.isCancelled else { return }
                if cfg.authMode == "oidc" {
                    let client = try ControlHTTPClient(serverURLString: resolvedURL, httpService: workspace.kernel.peripherals.http)
                    let started = try await client.startDeviceFlow(
                        accessLevel: "full",
                        clientName: UIDevice.current.name,
                        platform: "ios"
                    )
                    guard !Task.isCancelled else { return }
                    if isCloud && initialLaunch == .connectCloud && path.isEmpty {
                        cloudRootStarted = (resolvedURL, started)
                    } else {
                        path.append(.deviceFlowWaiting(serverURL: resolvedURL, started: started))
                    }
                } else {
                    path.append(.credentials(serverURL: resolvedURL, config: cfg))
                }
            } catch {
                if !Task.isCancelled {
                    if isCloud && initialLaunch == .connectCloud && path.isEmpty {
                        cloudRootError = error.localizedDescription
                    } else {
                        alertMessage = error.localizedDescription
                    }
                }
            }
        }
    }

    static func resolveControlServer(
        rawServer: String,
        tryApiControlFallback: Bool,
        httpService: any HttpService
    ) async throws -> (String, AuthConfigResponse) {
        let candidate = (rawServer.hasPrefix("http://") || rawServer.hasPrefix("https://"))
            ? rawServer
            : "https://\(rawServer)"
        let directClient = try ControlHTTPClient(serverURLString: candidate, httpService: httpService)
        let pathOnly = directClient.baseURL.path
        let hasRootPathOnly = pathOnly.isEmpty || pathOnly == "/"

        do {
            let cfg = try await directClient.authConfig()
            return (directClient.baseURL.absoluteString, cfg)
        } catch {
            guard tryApiControlFallback && hasRootPathOnly else {
                throw error
            }
            let fallbackURL = directClient.baseURL.absoluteString + "/api/control"
            let nestedClient = try ControlHTTPClient(serverURLString: fallbackURL, httpService: httpService)
            let cfg = try await nestedClient.authConfig()
            return (nestedClient.baseURL.absoluteString, cfg)
        }
    }
}

// MARK: - Local / Hybrid Server Credentials View

private struct ManualCredentialsView: View {
    @Bindable var workspace: WorkspaceStore
    let serverURL: String
    let config: AuthConfigResponse
    let onCancel: () -> Void
    let onStartDeviceFlow: (DeviceAuthStartResponse) -> Void
    let onSignedIn: () -> Void

    @State private var isRegisterMode = false
    @State private var email = ""
    @State private var displayName = ""
    @State private var password = ""
    @State private var setupToken = ""
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    private var canRegister: Bool {
        config.registrationOpen || config.needsBootstrap
    }

    var body: some View {
        AuthScreen(
            title: isRegisterMode ? "创建账号" : "登录",
            subtitle: nil,
            onCancel: onCancel
        ) {
            VStack(alignment: .leading, spacing: 24) {
                HStack(spacing: 8) {
                    AppSymbol("server.rack", size: 16)
                        .foregroundStyle(.secondary)
                    Text(serverURL)
                        .font(.system(.subheadline, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                if config.oauthEnabled {
                    VStack(alignment: .leading, spacing: 10) {
                        AppGlassButton(
                            "使用 \(config.oauthProviderLabel ?? "单点登录") 登录",
                            systemImage: "globe",
                            style: .prominent,
                            isLoading: isSubmitting,
                            disabled: isSubmitting
                        ) {
                            Task { await startOAuthSignIn() }
                        }
                        Text("将在安全的系统网页会话中完成认证。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }

                    HStack(spacing: 12) {
                        VStack { Divider() }
                        Text("或使用账号密码")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        VStack { Divider() }
                    }
                }

                if canRegister {
                    Picker("模式", selection: $isRegisterMode) {
                        Text("登录").tag(false)
                        Text(config.needsBootstrap ? "初始化管理员" : "注册账号").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .disabled(isSubmitting)
                }

                VStack(alignment: .leading, spacing: 18) {
                    if isRegisterMode {
                        UnderlinedTextField(
                            placeholder: "显示名称（选填）",
                            text: $displayName,
                            textContentType: .name,
                            submitLabel: .next
                        )
                        .disabled(isSubmitting)
                    }

                    UnderlinedTextField(
                        placeholder: "邮箱",
                        text: $email,
                        keyboardType: .emailAddress,
                        textContentType: .username,
                        submitLabel: .next
                    )
                    .disabled(isSubmitting)

                    UnderlinedTextField(
                        placeholder: isRegisterMode ? "密码（至少 8 位）" : "密码",
                        text: $password,
                        isSecure: true,
                        textContentType: isRegisterMode ? .newPassword : .password,
                        submitLabel: config.needsBootstrap && isRegisterMode ? .next : .go,
                        onSubmit: {
                            if !(config.needsBootstrap && isRegisterMode) {
                                Task { await submitPasswordForm() }
                            }
                        }
                    )
                    .disabled(isSubmitting)

                    if isRegisterMode && config.needsBootstrap {
                        UnderlinedTextField(
                            placeholder: "初始化令牌（如服务器已配置）",
                            text: $setupToken,
                            isSecure: true,
                            submitLabel: .go,
                            onSubmit: {
                                Task { await submitPasswordForm() }
                            }
                        )
                        .disabled(isSubmitting)
                    }

                    AppGlassButton(
                        isRegisterMode ? "创建并登录" : "登录",
                        systemImage: "arrow.right",
                        style: config.oauthEnabled ? .regular : .prominent,
                        isLoading: isSubmitting,
                        disabled: isSubmitting
                            || email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            || (isRegisterMode ? password.count < 8 : password.isEmpty)
                    ) {
                        Task { await submitPasswordForm() }
                    }

                    AppGlassButton(
                        "在浏览器中授权登录",
                        systemImage: "globe",
                        disabled: isSubmitting
                    ) {
                        Task { await startBrowserDeviceFlow() }
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .onAppear {
            if config.needsBootstrap {
                isRegisterMode = true
            }
        }
    }

    private func submitPasswordForm() async {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedEmail.isEmpty, !password.isEmpty else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            if isRegisterMode {
                let token = setupToken.trimmingCharacters(in: .whitespacesAndNewlines)
                try await workspace.registerLocal(
                    serverURL: serverURL,
                    email: trimmedEmail,
                    password: password,
                    displayName: displayName.trimmingCharacters(in: .whitespacesAndNewlines),
                    setupToken: token.isEmpty ? nil : token,
                    webOrigin: config.webOrigin,
                    activateImmediately: false
                )
            } else {
                try await workspace.signInLocal(
                    serverURL: serverURL,
                    email: trimmedEmail,
                    password: password,
                    webOrigin: config.webOrigin,
                    activateImmediately: false
                )
            }
            onSignedIn()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func startOAuthSignIn() async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let client = try ControlHTTPClient(serverURLString: serverURL, httpService: workspace.kernel.peripherals.http)
            let redirectURI = AppChannelConfig.current.oidcRedirectURI
            let start = try await client.oauthStart(redirectURI: redirectURI)
            guard let authURL = URL(string: start.authorizeURL) else {
                throw ControlHTTPError.invalidServerURL(start.authorizeURL)
            }
            let callbackURL = try await WebAuthCoordinator.authenticate(
                url: authURL,
                callbackScheme: AppChannelConfig.current.urlScheme
            )
            let items = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard let code = items.first(where: { $0.name == "code" })?.value else {
                throw ControlHTTPError.serverError(status: 400, code: "missing_code", message: "授权回调缺少 code 参数")
            }
            let returnedState = items.first(where: { $0.name == "state" })?.value ?? start.state
            try await workspace.completeOAuth(
                serverURL: client.baseURL.absoluteString,
                code: code,
                redirectURI: redirectURI,
                state: returnedState,
                webOrigin: config.webOrigin,
                activateImmediately: false
            )
            onSignedIn()
        } catch is CancellationError {
            // User cancelled ASWebAuthenticationSession.
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func startBrowserDeviceFlow() async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let client = try ControlHTTPClient(serverURLString: serverURL, httpService: workspace.kernel.peripherals.http)
            let started = try await client.startDeviceFlow(
                accessLevel: "full",
                clientName: UIDevice.current.name,
                platform: "ios"
            )
            onStartDeviceFlow(started)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Unified Browser Authorization Step (`POST /auth/device/start` + `SFSafariViewController`)

private struct DeviceFlowBrowserStepView: View {
    @Bindable var workspace: WorkspaceStore
    @Environment(\.colorScheme) private var colorScheme

    let serverURL: String
    let started: DeviceAuthStartResponse
    let onCancel: () -> Void
    let onSignedIn: () -> Void

    @State private var safariURL: IdentifiableURL?
    @State private var pollTask: Task<Void, Never>?
    @State private var errorMessage: String?

    var body: some View {
        AuthScreen(
            title: "在浏览器中确认",
            subtitle: "核对下方确认码并在浏览器中批准登录，完成后将自动返回。",
            onCancel: onCancel
        ) {
            VStack(alignment: .leading, spacing: 22) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("确认码")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(started.userCode)
                        .font(.system(size: 30, weight: .bold, design: .monospaced))
                        .foregroundStyle(AppTheme.primaryText(colorScheme))
                        .textSelection(.enabled)
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.groupedFill(colorScheme), in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 28, style: .continuous))

                AppGlassButton(
                    "打开浏览器继续登录",
                    systemImage: "globe",
                    style: .prominent
                ) {
                    openVerificationBrowser()
                }

                if errorMessage == nil {
                    HStack(spacing: 10) {
                        WebSpinner(size: 15)
                        Text("正在等待浏览器完成授权…")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .sheet(item: $safariURL) { item in
            InAppSafariSheet(url: item.url)
                .ignoresSafeArea()
        }
        .onAppear {
            startPolling()
        }
        .onDisappear {
            pollTask?.cancel()
            pollTask = nil
        }
    }

    private func openVerificationBrowser() {
        if let url = URL(string: started.verificationURIComplete) ?? URL(string: started.verificationURI) {
            safariURL = IdentifiableURL(url: url)
        }
    }

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task {
            var waitSeconds = max(1, started.interval)
            guard let client = try? ControlHTTPClient(serverURLString: serverURL, httpService: workspace.kernel.peripherals.http) else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(waitSeconds))
                guard !Task.isCancelled else { return }
                let outcome: DeviceFlowPollOutcome
                do {
                    outcome = try await client.pollDeviceFlow(deviceCode: started.deviceCode)
                } catch {
                    waitSeconds = min(10, waitSeconds + 1)
                    continue
                }
                switch outcome {
                case .pending(let nextInterval):
                    waitSeconds = max(1, nextInterval)
                case .approved(let tokens):
                    do {
                        try await workspace.completeTokenLogin(
                            serverURL: serverURL,
                            response: tokens,
                            activateImmediately: false
                        )
                    } catch {
                        safariURL = nil
                        errorMessage = "保存登录状态失败：\(error.localizedDescription)"
                        return
                    }
                    if safariURL != nil {
                        safariURL = nil
                        try? await Task.sleep(for: .milliseconds(380))
                    }
                    onSignedIn()
                    return
                case .denied:
                    safariURL = nil
                    errorMessage = "浏览器中已拒绝本次登录授权。"
                    return
                case .expired:
                    safariURL = nil
                    errorMessage = "授权码已过期，请返回重新发起连接。"
                    return
                }
            }
        }
    }
}

private struct IdentifiableURL: Identifiable {
    var id: String { url.absoluteString }
    let url: URL
}

private struct InAppSafariSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let vc = SFSafariViewController(url: url)
        vc.dismissButtonStyle = .close
        return vc
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}

@MainActor
private final class WebAuthCoordinator: NSObject, ASWebAuthenticationPresentationContextProviding {
    static func authenticate(url: URL, callbackScheme: String) async throws -> URL {
        let coordinator = WebAuthCoordinator()
        return try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: callbackScheme) { callbackURL, error in
                _ = coordinator
                if let callbackURL {
                    continuation.resume(returning: callbackURL)
                } else {
                    continuation.resume(throwing: error ?? CancellationError())
                }
            }
            session.prefersEphemeralWebBrowserSession = false
            session.presentationContextProvider = coordinator
            session.start()
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
}
