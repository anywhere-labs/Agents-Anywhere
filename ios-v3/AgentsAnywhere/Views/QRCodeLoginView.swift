// 1:1 port of V2 `QRCodeLoginView`:
//   Step 1: `QRScanStepView` (camera viewfinder + Liquid Glass guidance pill)
//   Step 2: `QRConfirmStepView` (Liquid Glass server & account card + "请求登录" -> `/auth/mobile-login/request`)
//   Step 3: `QRWaitingStepView` ("请在网页上确认" -> polls `/auth/mobile-login/status` -> `/auth/mobile-login/exchange`)
//   Step 4: `AuthResultView` ("登录成功" -> "进入工作台")

import AAClientCore
import SafariServices
import SwiftUI
import UIKit

private enum QRLoginRoute: Hashable {
    case confirm(MobileLoginPayload)
    case waiting(payload: MobileLoginPayload, requestSecret: String)
    case success
}

struct QRCodeLoginView: View {
    @Environment(WorkspaceStore.self) private var workspace
    var initialDebugPayloadJSON: String? = nil

    @Environment(\.dismiss) private var dismiss
    @State private var path: [QRLoginRoute] = []
    @State private var isEnteringWorkspace = false
    @State private var didApplyInitialDebugPayload = false

    var body: some View {
        NavigationStack(path: $path) {
            QRScanStepView(
                onCancel: { dismiss() },
                onPayload: { payload in
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    path.append(.confirm(payload))
                }
            )
            .navigationDestination(for: QRLoginRoute.self) { route in
                switch route {
                case .confirm(let payload):
                    QRConfirmStepView(
                        workspace: workspace,
                        payload: payload,
                        onCancel: { dismiss() },
                        onWaiting: { secret in
                            path.append(.waiting(payload: payload, requestSecret: secret))
                        }
                    )
                case .waiting(let payload, let requestSecret):
                    QRWaitingStepView(
                        workspace: workspace,
                        payload: payload,
                        requestSecret: requestSecret,
                        onCancel: { dismiss() },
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
        .appSheetPresentation(.expanded)
        .onAppear {
            if !didApplyInitialDebugPayload,
               let raw = initialDebugPayloadJSON,
               let data = raw.data(using: .utf8),
               let decoded = try? JSONDecoder().decode(MobileLoginPayload.self, from: data),
               decoded.isSupportedMobileLoginCode
            {
                didApplyInitialDebugPayload = true
                path.append(.confirm(decoded))
            }
        }
    }
}

private struct QRScanStepView: View {
    @Environment(\.colorScheme) private var colorScheme

    let onCancel: () -> Void
    let onPayload: (MobileLoginPayload) -> Void

    @State private var parseError: String?
    @State private var didReadPayload = false
    @State private var claimBrowserURL: URL?

    var body: some View {
        AuthScreen(
            title: "扫码登录",
            subtitle: "在已登录的网页或桌面端打开「手机扫码登录」，扫描屏幕上的二维码。",
            onCancel: onCancel
        ) {
            VStack(alignment: .leading, spacing: 16) {
                ZStack(alignment: .bottom) {
                    QRCodeScannerView(
                        onCode: { value in
                            guard !didReadPayload else { return }
                            parsePayload(value)
                        },
                        onError: { message in
                            parseError = message
                        },
                        onPasteRequested: {
                            if let pasted = UIPasteboard.general.string, !pasted.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                parsePayload(pasted)
                            } else {
                                parseError = "剪贴板中没有可识别的登录二维码内容。"
                            }
                        }
                    )
                    .frame(height: 380)
                    .clipShape(RoundedRectangle(cornerRadius: 32, style: .continuous))

                    Text("将取景框对准网页上的二维码")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(AppTheme.glassScrim(colorScheme), in: Capsule())
                        .glassEffect(.regular, in: Capsule())
                        .padding(.bottom, 18)
                }

                if let parseError {
                    Text(parseError)
                        .font(.footnote)
                        .foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .sheet(
            isPresented: Binding(
                get: { claimBrowserURL != nil },
                set: { if !$0 { claimBrowserURL = nil } }
            )
        ) {
            if let url = claimBrowserURL {
                QRClaimSafariSheet(url: url)
                    .ignoresSafeArea()
            }
        }
    }

    private func parsePayload(_ value: String) {
        parseError = nil
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if let url = URL(string: trimmed),
           let scheme = url.scheme?.lowercased(),
           (scheme == "https" || scheme == "http"),
           url.path.contains("/claim")
        {
            claimBrowserURL = url
            return
        }
        do {
            let data = Data(trimmed.utf8)
            let decoded = try JSONDecoder().decode(MobileLoginPayload.self, from: data)
            guard decoded.isSupportedMobileLoginCode else {
                parseError = "这不是有效的 Agents Anywhere 手机扫码登录二维码。"
                return
            }
            didReadPayload = true
            onPayload(decoded)
        } catch {
            parseError = "无法识别该二维码，请扫描网页端显示的 Agents Anywhere 登录二维码。"
        }
    }
}

private struct QRClaimSafariSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let vc = SFSafariViewController(url: url)
        vc.dismissButtonStyle = .close
        return vc
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}

private struct QRConfirmStepView: View {
    @Bindable var workspace: WorkspaceStore
    @Environment(\.colorScheme) private var colorScheme

    let payload: MobileLoginPayload
    let onCancel: () -> Void
    let onWaiting: (String) -> Void

    @State private var isRequesting = false
    @State private var alertMessage: String?
    @State private var requestTask: Task<Void, Never>?

    var body: some View {
        AuthScreen(
            title: "确认登录",
            subtitle: "要以「\(payload.userLabel)」的身份登录这台设备吗？",
            onCancel: onCancel
        ) {
            VStack(alignment: .leading, spacing: 22) {
                VStack(alignment: .leading, spacing: 14) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("服务器")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(payload.serverURL)
                            .font(.body.weight(.semibold))
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Divider()
                    VStack(alignment: .leading, spacing: 4) {
                        Text("账号")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(payload.userLabel)
                            .font(.body)
                            .foregroundStyle(AppTheme.primaryText(colorScheme))
                    }
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.groupedFill(colorScheme), in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 28, style: .continuous))

                AppGlassButton(
                    "请求登录",
                    style: .prominent,
                    isLoading: isRequesting,
                    disabled: isRequesting
                ) {
                    requestTask = Task { await requestWebConfirmation() }
                }
            }
        }
        .onDisappear {
            requestTask?.cancel()
            requestTask = nil
        }
        .onAppear {
            #if DEBUG
            if ProcessInfo.processInfo.environment["AA_DEBUG_AUTO_QR_REQUEST"] == "1", requestTask == nil {
                requestTask = Task {
                    try? await Task.sleep(for: .milliseconds(350))
                    await requestWebConfirmation()
                }
            }
            #endif
        }
        .alert(
            "无法发起登录请求",
            isPresented: Binding(
                get: { alertMessage != nil },
                set: { if !$0 { alertMessage = nil } }
            )
        ) {
            Button("知道了", role: .cancel) {}
        } message: {
            Text(alertMessage ?? "请刷新网页上的二维码后重试。")
        }
    }

    private func requestWebConfirmation() async {
        guard !isRequesting else { return }
        isRequesting = true
        defer { isRequesting = false }
        do {
            let secret = try await workspace.requestMobileQRLogin(payload: payload)
            if !Task.isCancelled {
                onWaiting(secret)
            }
        } catch {
            if !Task.isCancelled {
                alertMessage = error.localizedDescription
            }
        }
    }
}

private struct QRWaitingStepView: View {
    @Bindable var workspace: WorkspaceStore
    @Environment(\.colorScheme) private var colorScheme

    let payload: MobileLoginPayload
    let requestSecret: String
    let onCancel: () -> Void
    let onSignedIn: () -> Void

    @State private var statusText = "正在等待网页确认…"
    @State private var isFinishing = false
    @State private var alertMessage: String?
    @State private var pollingTask: Task<Void, Never>?

    var body: some View {
        AuthScreen(
            title: "请在网页上确认",
            subtitle: "在刚才显示二维码的网页或桌面端点击「批准登录」，随后返回此处。",
            showsCancel: !isFinishing,
            onCancel: onCancel
        ) {
            VStack(spacing: 24) {
                AppSymbol("desktopcomputer.and.arrow.down", size: 58)
                    .foregroundStyle(AppTheme.primaryText(colorScheme))

                Text(statusText)
                    .font(.headline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)

                WebSpinner(size: 24, color: AppTheme.primaryText(colorScheme))
                    .padding(.top, 4)
            }
            .padding(.vertical, 24)
        }
        .onAppear {
            startPolling()
        }
        .onDisappear {
            stopPolling()
        }
        .navigationBarBackButtonHidden(isFinishing)
        .alert(
            "登录未完成",
            isPresented: Binding(
                get: { alertMessage != nil },
                set: { if !$0 { alertMessage = nil } }
            )
        ) {
            Button("返回重新扫码", role: .cancel) {}
        } message: {
            Text(alertMessage ?? "请在网页端重新生成二维码后再试。")
        }
    }

    private func startPolling() {
        stopPolling()
        statusText = "正在等待网页确认…"
        pollingTask = Task {
            while !Task.isCancelled {
                let keepGoing = await pollApprovalOnce()
                if !keepGoing { return }
                try? await Task.sleep(for: .milliseconds(1500))
            }
        }
    }

    private func stopPolling() {
        pollingTask?.cancel()
        pollingTask = nil
    }

    @MainActor
    private func pollApprovalOnce() async -> Bool {
        let status: MobileLoginStatusResponse
        do {
            status = try await workspace.pollMobileQRLoginStatus(payload: payload, requestSecret: requestSecret)
        } catch {
            alertMessage = error.localizedDescription
            return false
        }

        switch status.status {
        case "approved":
            await finishLogin()
            return false
        case "pending_web_confirm":
            statusText = "正在等待网页确认…"
            return true
        case "rejected":
            alertMessage = "网页端已拒绝本次登录请求。"
            return false
        case "expired":
            alertMessage = "二维码已过期，请在网页端刷新后重新扫码。"
            return false
        case "consumed":
            alertMessage = "该登录二维码已被使用，请重新生成二维码。"
            return false
        default:
            return true
        }
    }

    private func finishLogin() async {
        guard !isFinishing else { return }
        isFinishing = true
        statusText = "正在完成登录…"
        do {
            try await workspace.exchangeMobileQRLogin(
                payload: payload,
                requestSecret: requestSecret,
                activateImmediately: false
            )
            onSignedIn()
        } catch {
            isFinishing = false
            alertMessage = error.localizedDescription
        }
    }
}
