import AAClientCore
import AuthenticationServices
import SwiftUI

/// Native sign-in view supporting both `local` email/password and `oidc` via `ASWebAuthenticationSession`.
struct SignInView: View {
    @Bindable var model: AppModel

    @State private var serverURL: String = ""
    @State private var email: String = ""
    @State private var password: String = ""
    @State private var authConfig: AuthConfigResponse?
    @State private var isProbing = false
    @State private var isSubmitting = false
    @State private var errorMessage: String?
    @State private var oauthContext = WebAuthPresentationContext()

    private let oauthRedirectURI = "agents-anywhere://auth/callback"

    var body: some View {
        NavigationStack {
            Form {
                Section("服务器") {
                    TextField("https://aa.example.com", text: $serverURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button(isProbing ? "正在检测登录方式…" : "检测服务器登录方式") {
                        Task { await probeServer() }
                    }
                    .disabled(serverURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isProbing)
                }

                if authConfig?.oauthEnabled == true || authConfig?.authMode == "oidc" {
                    Section("单点登录") {
                        AppGlassButton(
                            "使用 \(authConfig?.oauthProviderLabel ?? "SSO") 登录",
                            systemImage: "person.badge.key",
                            style: .prominent,
                            isLoading: isSubmitting
                        ) {
                            Task { await startOAuthSignIn() }
                        }
                    }
                }

                if authConfig == nil || authConfig?.authMode == "local" {
                    Section("账号密码登录") {
                        TextField("邮箱", text: $email)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        SecureField("密码", text: $password)
                        AppGlassButton("登录", style: .prominent, isLoading: isSubmitting) {
                            Task { await submitLocalLogin() }
                        }
                        .disabled(serverURL.isEmpty || email.isEmpty || password.isEmpty)
                    }
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("登录 Agents Anywhere")
            .onAppear {
                if serverURL.isEmpty {
                    serverURL = model.serverURLText.isEmpty ? "http://127.0.0.1:8080" : model.serverURLText
                }
            }
        }
    }

    private func probeServer() async {
        isProbing = true
        errorMessage = nil
        defer { isProbing = false }
        do {
            let client = try ControlHTTPClient(serverURLString: serverURL)
            authConfig = try await client.authConfig()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func submitLocalLogin() async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            try await model.signInLocal(serverURL: serverURL, email: email, password: password)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func startOAuthSignIn() async {
        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }
        do {
            let client = try ControlHTTPClient(serverURLString: serverURL)
            let started = try await client.oauthStart(redirectURI: oauthRedirectURI)
            guard let authorizeURL = URL(string: started.authorizeURL) else {
                throw ControlHTTPError.invalidServerURL(started.authorizeURL)
            }
            let callbackURL = try await runWebAuthSession(url: authorizeURL, scheme: "agents-anywhere")
            guard let items = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems,
                  let code = items.first(where: { $0.name == "code" })?.value
            else {
                throw ControlHTTPError.unauthorized("OAuth 回调缺少授权码")
            }
            let state = items.first(where: { $0.name == "state" })?.value ?? started.state
            try await model.completeOAuth(serverURL: serverURL, code: code, redirectURI: oauthRedirectURI, state: state)
        } catch {
            if (error as? ASWebAuthenticationSessionError)?.code != .canceledLogin {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func runWebAuthSession(url: URL, scheme: String) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let session = ASWebAuthenticationSession(url: url, callbackURLScheme: scheme) { callbackURL, error in
                if let callbackURL {
                    continuation.resume(returning: callbackURL)
                } else {
                    continuation.resume(throwing: error ?? ControlHTTPError.unauthorized("登录已取消"))
                }
            }
            session.presentationContextProvider = oauthContext
            session.prefersEphemeralWebBrowserSession = false
            session.start()
        }
    }
}

private final class WebAuthPresentationContext: NSObject, ASWebAuthenticationPresentationContextProviding {
    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? ASPresentationAnchor()
    }
}
