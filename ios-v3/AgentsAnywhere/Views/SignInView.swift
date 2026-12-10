// V2 `AuthWelcomeLayout` + `AuthBrandLockup` + `AuthScreen` + `UnderlinedTextField`,
// wired to v3 `GET /auth/config` discovery, OIDC `ASWebAuthenticationSession`, and Local Password login.

import AAClientCore
import AuthenticationServices
import SwiftUI

private enum SignInRoute: Hashable {
    case selfHosted
    case credentials(serverURL: String, config: AuthConfigResponse)
}

struct SignInView: View {
    @Bindable var model: AppModel

    static let cloudServer = "https://web.agents-anywhere.com"

    @State private var path: [SignInRoute] = []
    @State private var serverInput: String = ""
    @State private var email: String = ""
    @State private var password: String = ""
    @State private var isProbing = false
    @State private var isSubmitting = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack(path: $path) {
            welcomePage
                .navigationDestination(for: SignInRoute.self) { route in
                    switch route {
                    case .selfHosted:
                        selfHostedPage
                    case .credentials(let serverURL, let config):
                        credentialsPage(serverURL: serverURL, config: config)
                    }
                }
        }
        .onAppear {
            if serverInput.isEmpty && !model.serverURLText.isEmpty {
                serverInput = model.serverURLText
            }
        }
    }

    // MARK: - 1. Welcome Page (`AAWordmark` + Liquid Glass Buttons)

    private var welcomePage: some View {
        VStack(spacing: 28) {
            Spacer()

            VStack(spacing: 18) {
                AAWordmark(fontSize: 42)
                    .foregroundStyle(.primary)

                Text("将这台设备连接到你的工作区。")
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(spacing: 12) {
                AppGlassButton(
                    "连接 Anywhere Cloud",
                    systemImage: "cloud",
                    style: .prominent,
                    isLoading: isProbing && path.isEmpty,
                    disabled: isProbing
                ) {
                    Task { await probeAndOpen(rawServer: Self.cloudServer) }
                }

                AppGlassButton(
                    "连接自托管服务器",
                    systemImage: "server.rack",
                    disabled: isProbing
                ) {
                    errorMessage = nil
                    path.append(.selfHosted)
                }
            }
            .frame(maxWidth: 340)

            if let errorMessage, path.isEmpty {
                Text(errorMessage)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 340)
            }

            Spacer()
        }
        .padding(.horizontal, 28)
        .padding(.vertical, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground))
        .navigationTitle("")
    }

    // MARK: - 2. Self-Hosted Server Address Page

    private var selfHostedPage: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                Text("输入你的控制面地址，随后验证服务器支持的登录方式。")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)

                VStack(alignment: .leading, spacing: 18) {
                    UnderlinedTextField(
                        placeholder: "https://aa.example.com",
                        text: $serverInput,
                        keyboardType: .URL,
                        textContentType: .URL,
                        submitLabel: .continue,
                        onSubmit: {
                            Task { await probeAndOpen(rawServer: serverInput) }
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
                        Task { await probeAndOpen(rawServer: serverInput) }
                    }

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
            }
            .padding(.horizontal, 22)
            .padding(.top, 22)
            .padding(.bottom, 34)
            .frame(maxWidth: 520, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("服务器地址")
        .navigationBarTitleDisplayMode(.large)
    }

    // MARK: - 3. Credentials / OIDC Page

    private func credentialsPage(serverURL: String, config: AuthConfigResponse) -> some View {
        let supportsLocal = config.authMode != "oauth_only"
        return ScrollView {
            VStack(alignment: .leading, spacing: 28) {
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
                            Task { await startOIDCSignIn(serverURL: serverURL) }
                        }
                        Text("将在安全的系统网页会话中完成认证。")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }

                if config.oauthEnabled && supportsLocal {
                    HStack(spacing: 12) {
                        VStack { Divider() }
                        Text("或使用账号密码")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                        VStack { Divider() }
                    }
                }

                if supportsLocal {
                    VStack(alignment: .leading, spacing: 18) {
                        UnderlinedTextField(
                            placeholder: "邮箱",
                            text: $email,
                            keyboardType: .emailAddress,
                            textContentType: .username,
                            submitLabel: .next
                        )
                        .disabled(isSubmitting)

                        UnderlinedTextField(
                            placeholder: "密码",
                            text: $password,
                            isSecure: true,
                            textContentType: .password,
                            submitLabel: .go,
                            onSubmit: {
                                Task { await submitLocalLogin(serverURL: serverURL) }
                            }
                        )
                        .disabled(isSubmitting)

                        AppGlassButton(
                            "登录",
                            systemImage: "arrow.right",
                            style: config.oauthEnabled ? .regular : .prominent,
                            isLoading: isSubmitting,
                            disabled: isSubmitting
                                || email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                || password.isEmpty
                        ) {
                            Task { await submitLocalLogin(serverURL: serverURL) }
                        }
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.footnote)
                        .foregroundStyle(.red)
                }
            }
            .padding(.horizontal, 22)
            .padding(.top, 18)
            .padding(.bottom, 34)
            .frame(maxWidth: 520, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .navigationTitle("登录")
        .navigationBarTitleDisplayMode(.large)
    }

    // MARK: - Actions

    private func probeAndOpen(rawServer: String) async {
        isProbing = true
        errorMessage = nil
        defer { isProbing = false }
        do {
            let trimmed = rawServer.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalized = (trimmed.hasPrefix("http://") || trimmed.hasPrefix("https://"))
                ? trimmed
                : "https://\(trimmed)"
            let client = try ControlHTTPClient(serverURLString: normalized)
            let cfg = try await client.authConfig()
            path.append(.credentials(serverURL: client.baseURL.absoluteString, config: cfg))
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func submitLocalLogin(serverURL: String) async {
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedEmail.isEmpty, !password.isEmpty else { return }
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            try await model.signInLocal(serverURL: serverURL, email: trimmedEmail, password: password)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func startOIDCSignIn(serverURL: String) async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let client = try ControlHTTPClient(serverURLString: serverURL)
            let redirectURI = "agents-anywhere://auth/callback"
            let start = try await client.oauthStart(redirectURI: redirectURI)
            guard let authURL = URL(string: start.authorizeURL) else {
                throw ControlHTTPError.invalidServerURL(start.authorizeURL)
            }

            let callbackURL = try await WebAuthCoordinator.authenticate(url: authURL, callbackScheme: "agents-anywhere")
            let items = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard let code = items.first(where: { $0.name == "code" })?.value else {
                throw ControlHTTPError.serverError(status: 400, code: "missing_code", message: "授权回调缺少 code 参数")
            }
            let returnedState = items.first(where: { $0.name == "state" })?.value ?? start.state
            try await model.completeOAuth(serverURL: client.baseURL.absoluteString, code: code, redirectURI: redirectURI, state: returnedState)
        } catch {
            errorMessage = error.localizedDescription
        }
    }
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
