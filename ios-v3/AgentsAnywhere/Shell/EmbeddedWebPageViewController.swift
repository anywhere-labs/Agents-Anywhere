// Universal embedded-page container hosting `web-v3` body views (Chat / Device / Drive) underneath
// a 100% native Liquid Glass `UINavigationBar` with `setContentScrollView` scroll-edge penetration,
// declarative `chrome.actions` top-right glass buttons, whitelisted `rpc.*` / `http.request` proxying,
// and native UIKit overlay takeover (`ui.confirm`, `ui.menu`, `ui.prompt`, `ui.toast`, `SFSafariViewController`).

import AAClientCore
import MeshCall
import SafariServices
import SwiftUI
import UIKit
import WebKit

final class EmbeddedWebPageViewController: UIViewController {
    let model: AppModel
    let webHost: NativeWebViewHost
    var onMenuTapped: (() -> Void)?

    private var webView: WKWebView?
    private var currentDestination: MainDestination = .empty
    private var showsMenuButton = true
    private var dynamicActions: [NativeBarAction] = []
    private var activeStreams: [String: Task<Void, Never>] = [:]
    private var emptyHosting: UIHostingController<EmptyHomeView>?

    init(model: AppModel, webHost: NativeWebViewHost) {
        self.model = model
        self.webHost = webHost
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        bindBridge()

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.webView?.underPageBackgroundColor = .systemBackground
            self.pushThemeAndInsets()
        }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        attachWebViewIfNeeded()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        pushThemeAndInsets()
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushThemeAndInsets()
    }

    func configure(for destination: MainDestination, showsMenuButton: Bool) {
        self.currentDestination = destination
        self.showsMenuButton = showsMenuButton
        self.dynamicActions = []

        updateNavigationBar()

        switch destination {
        case .empty:
            showEmptyPlaceholder(true)
        case .conversation(let deviceID, let sessionID):
            showEmptyPlaceholder(false)
            let device = model.devices.first(where: { $0.id == deviceID })
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "chat",
                deviceID: deviceID,
                sessionID: sessionID,
                encrypted: device?.modeHint == "encrypted",
                me: model.currentUser?.label
            )))
        case .device(let deviceID):
            showEmptyPlaceholder(false)
            let device = model.devices.first(where: { $0.id == deviceID })
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "device",
                deviceID: deviceID,
                encrypted: device?.modeHint == "encrypted"
            )))
        case .drive(let path):
            showEmptyPlaceholder(false)
            webHost.send(.chromeRoute(BridgeRoute(kind: "drive", path: path)))
        }
        pushThemeAndInsets()
    }

    // MARK: - Native Liquid Glass Navigation Bar

    private func updateNavigationBar(customTitle: String? = nil) {
        if showsMenuButton {
            navigationItem.leftBarButtonItem = UIBarButtonItem(
                image: UIImage(systemName: "sidebar.left"),
                style: .plain,
                target: self,
                action: #selector(menuButtonPressed)
            )
        } else {
            navigationItem.leftBarButtonItem = nil
        }

        if let customTitle, !customTitle.isEmpty {
            navigationItem.title = customTitle
        } else {
            switch currentDestination {
            case .empty:
                navigationItem.title = "Agents Anywhere"
            case .conversation(let deviceID, _):
                let devName = model.devices.first(where: { $0.id == deviceID })?.name ?? "对话"
                navigationItem.title = devName
            case .device(let deviceID):
                navigationItem.title = model.devices.first(where: { $0.id == deviceID })?.name ?? "设备"
            case .drive:
                navigationItem.title = "云盘"
            }
        }

        if dynamicActions.isEmpty {
            navigationItem.rightBarButtonItems = nil
        } else {
            navigationItem.rightBarButtonItems = dynamicActions.map { action in
                let item = UIBarButtonItem(
                    image: UIImage(systemName: action.symbol) ?? UIImage(systemName: "ellipsis.circle"),
                    primaryAction: UIAction(title: action.label) { [weak self] _ in
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        self?.webHost.send(.chromeActionTrigger(actionID: action.id))
                    }
                )
                item.isEnabled = !(action.disabled ?? false)
                item.accessibilityLabel = action.label
                return item
            }
        }
    }

    @objc private func menuButtonPressed() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        onMenuTapped?()
    }

    // MARK: - WKWebView Setup & Insets

    private func attachWebViewIfNeeded() {
        guard webView == nil, view.window != nil else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let insets = currentInsets()
        let wv = webHost.ensureWebView(initialScheme: scheme, initialInsets: insets)
        wv.frame = view.bounds
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.alpha = webHost.isReady ? 1 : 0
        view.insertSubview(wv, at: 0)
        self.webView = wv

        // Critical for native Liquid Glass feel: top navigation bar scroll edge blur reacts directly to WebView scroll.
        setContentScrollView(wv.scrollView, for: .top)
        pushThemeAndInsets()
    }

    private func currentInsets() -> BridgeInsets {
        BridgeInsets(
            top: Double(view.safeAreaInsets.top),
            bottom: Double(view.safeAreaInsets.bottom),
            left: Double(view.safeAreaInsets.left),
            right: Double(view.safeAreaInsets.right)
        )
    }

    private func pushThemeAndInsets() {
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = Double(UIFontMetrics.default.scaledValue(for: 16.0) / 16.0)
        webHost.send(.chromeTheme(BridgeTheme(
            scheme: scheme,
            insets: currentInsets(),
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )))
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        webHost.send(.chromeLocale(lang))
    }

    private func showEmptyPlaceholder(_ show: Bool) {
        if show {
            if emptyHosting == nil {
                let host = UIHostingController(rootView: EmptyHomeView(onOpenSidebar: { [weak self] in
                    self?.onMenuTapped?()
                }))
                host.view.backgroundColor = .systemBackground
                host.view.frame = view.bounds
                host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                addChild(host)
                view.addSubview(host.view)
                host.didMove(toParent: self)
                emptyHosting = host
            }
            emptyHosting?.view.isHidden = false
        } else {
            emptyHosting?.view.isHidden = true
        }
    }

    // MARK: - `aa.native/3` Bridge Dispatch

    private func bindBridge() {
        webHost.onReady = { [weak self] in
            guard let self else { return }
            UIView.animate(withDuration: 0.14) {
                self.webView?.alpha = 1
            }
            self.pushThemeAndInsets()
        }

        webHost.onMessage = { [weak self] msg in
            self?.handleWebMessage(msg)
        }
    }

    private func handleWebMessage(_ message: WebToNativeMessage) {
        switch message {
        case .ready:
            break

        case .haptic(let kind):
            switch kind {
            case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
            case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
            case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
            case "selection": UISelectionFeedbackGenerator().selectionChanged()
            default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }

        case .copy(let text):
            UIPasteboard.general.string = text
            UINotificationFeedbackGenerator().notificationOccurred(.success)

        case .chromeActions(let title, _, let actions):
            self.dynamicActions = actions
            self.updateNavigationBar(customTitle: title)

        case .navOpenPreview(let urlString), .navOpenLink(let urlString):
            if let url = URL(string: urlString), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" {
                let safari = SFSafariViewController(url: url)
                safari.modalPresentationStyle = .pageSheet
                present(safari, animated: true)
            }

        case .navOpenDrive(let refOrPath):
            model.destination = .drive(path: refOrPath)
            configure(for: model.destination, showsMenuButton: showsMenuButton)

        case .uiConfirm(let reqID, let title, let msg, let confirmLabel, let cancelLabel, let destructive):
            presentNativeConfirm(reqID: reqID, title: title, message: msg, confirmLabel: confirmLabel, cancelLabel: cancelLabel, destructive: destructive)

        case .uiMenu(let reqID, let title, let options):
            presentNativeMenu(reqID: reqID, title: title, options: options)

        case .uiPrompt(let reqID, let title, let msg, let placeholder, let initialValue, let confirmLabel):
            presentNativePrompt(reqID: reqID, title: title, message: msg, placeholder: placeholder, initialValue: initialValue, confirmLabel: confirmLabel)

        case .uiToast(let message, let tone):
            if tone == "error" || tone == "warning" {
                UINotificationFeedbackGenerator().notificationOccurred(.warning)
            } else {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
            presentNativeToast(message: message)

        case .rpcUnary(let reqID, let deviceID, let service, let method, let payload):
            handleRPCUnary(reqID: reqID, deviceID: deviceID, service: service, method: method, payload: payload)

        case .rpcStreamOpen(let streamID, let deviceID, let service, let method, let payload):
            handleRPCStreamOpen(streamID: streamID, deviceID: deviceID, service: service, method: method, payload: payload)

        case .rpcStreamCancel(let streamID):
            activeStreams.removeValue(forKey: streamID)?.cancel()

        case .httpRequest(let reqID, let method, let path, let headers, let bodyBase64):
            handleHTTPProxy(reqID: reqID, method: method, path: path, headers: headers, bodyBase64: bodyBase64)

        default:
            break
        }
    }

    // MARK: - Native Overlay Takeover (Zero Web Dialogs / Menus / Prompts)

    private func presentNativeConfirm(
        reqID: String,
        title: String,
        message: String?,
        confirmLabel: String,
        cancelLabel: String?,
        destructive: Bool
    ) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .actionSheet)
        alert.addAction(UIAlertAction(title: confirmLabel, style: destructive ? .destructive : .default) { [weak self] _ in
            self?.webHost.send(.uiResult(reqID: reqID, result: .object(["confirmed": .bool(true)])))
        })
        alert.addAction(UIAlertAction(title: cancelLabel ?? "取消", style: .cancel) { [weak self] _ in
            self?.webHost.send(.uiResult(reqID: reqID, result: .object(["confirmed": .bool(false)])))
        })
        if let pop = alert.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        }
        present(alert, animated: true)
    }

    private func presentNativeMenu(reqID: String, title: String?, options: [NativeMenuOption]) {
        let sheet = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
        for opt in options {
            let action = UIAlertAction(title: opt.label, style: (opt.destructive ?? false) ? .destructive : .default) { [weak self] _ in
                self?.webHost.send(.uiResult(reqID: reqID, result: .object(["selected_id": .string(opt.id)])))
            }
            action.isEnabled = !(opt.disabled ?? false)
            sheet.addAction(action)
        }
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel) { [weak self] _ in
            self?.webHost.send(.uiResult(reqID: reqID, result: .object(["selected_id": .null])))
        })
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        }
        present(sheet, animated: true)
    }

    private func presentNativePrompt(
        reqID: String,
        title: String,
        message: String?,
        placeholder: String?,
        initialValue: String?,
        confirmLabel: String?
    ) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = placeholder
            field.text = initialValue
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { [weak self] _ in
            self?.webHost.send(.uiResult(reqID: reqID, result: .object(["cancelled": .bool(true)])))
        })
        alert.addAction(UIAlertAction(title: confirmLabel ?? "确定", style: .default) { [weak self] _ in
            let value = alert.textFields?.first?.text ?? ""
            self?.webHost.send(.uiResult(reqID: reqID, result: .object(["cancelled": .bool(false), "value": .string(value)])))
        })
        present(alert, animated: true)
    }

    private func presentNativeToast(message: String) {
        let label = UILabel()
        label.text = message
        label.font = .preferredFont(forTextStyle: .footnote)
        label.textColor = .label
        label.numberOfLines = 2
        label.textAlignment = .center

        let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
        blur.layer.cornerRadius = 18
        blur.clipsToBounds = true
        blur.translatesAutoresizingMaskIntoConstraints = false
        label.translatesAutoresizingMaskIntoConstraints = false
        blur.contentView.addSubview(label)
        view.addSubview(blur)

        NSLayoutConstraint.activate([
            label.topAnchor.constraint(equalTo: blur.contentView.topAnchor, constant: 10),
            label.bottomAnchor.constraint(equalTo: blur.contentView.bottomAnchor, constant: -10),
            label.leadingAnchor.constraint(equalTo: blur.contentView.leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(equalTo: blur.contentView.trailingAnchor, constant: -16),
            blur.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            blur.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -24),
            blur.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, constant: -40),
        ])

        blur.alpha = 0
        UIView.animate(withDuration: 0.2) { blur.alpha = 1 }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.2) {
            UIView.animate(withDuration: 0.25, animations: { blur.alpha = 0 }) { _ in
                blur.removeFromSuperview()
            }
        }
    }

    // MARK: - Whitelisted Transport Proxy (`rpc.*` & `http.request`)

    private func handleRPCUnary(reqID: String, deviceID: String, service: String, method: String, payload: JSONValue) {
        Task { [weak self] in
            guard let self else { return }
            do {
                let result = try await model.tunnels.invokeWhitelistedUnary(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload
                )
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: true, data: result, errorCode: nil, errorMessage: nil))
            } catch let error as MeshCallError {
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: error.code.rawValue, errorMessage: error.message))
            } catch let error as PairingError {
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: error.code.rawValue, errorMessage: error.message))
            } catch {
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: "internal", errorMessage: error.localizedDescription))
            }
        }
    }

    private func handleRPCStreamOpen(streamID: String, deviceID: String, service: String, method: String, payload: JSONValue) {
        activeStreams.removeValue(forKey: streamID)?.cancel()
        activeStreams[streamID] = Task { [weak self] in
            guard let self else { return }
            do {
                let stream = try await model.tunnels.openWhitelistedServerStream(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload
                )
                for try await item in stream {
                    if Task.isCancelled { break }
                    webHost.send(.rpcStreamFrame(streamID: streamID, item: item))
                }
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: nil, errorMessage: nil))
            } catch let error as MeshCallError {
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: error.code.rawValue, errorMessage: error.message))
            } catch let error as PairingError {
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: error.code.rawValue, errorMessage: error.message))
            } catch {
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: "internal", errorMessage: error.localizedDescription))
            }
            activeStreams.removeValue(forKey: streamID)
        }
    }

    private func handleHTTPProxy(reqID: String, method: String, path: String, headers: [String: String], bodyBase64: String?) {
        Task { [weak self] in
            guard let self else { return }
            do {
                let body = bodyBase64.flatMap { Data(base64Encoded: $0) }
                let resp = try await model.auth.authenticatedProxyRequest(
                    method: method,
                    relativePath: path,
                    headers: headers,
                    body: body
                )
                webHost.send(.httpResponse(
                    reqID: reqID,
                    status: resp.status,
                    headers: resp.headers,
                    bodyBase64: resp.body.base64EncodedString(),
                    error: nil
                ))
            } catch {
                webHost.send(.httpResponse(
                    reqID: reqID,
                    status: 0,
                    headers: [:],
                    bodyBase64: "",
                    error: error.localizedDescription
                ))
            }
        }
    }
}

private struct EmptyHomeView: View {
    let onOpenSidebar: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("选择设备或对话", systemImage: "laptopcomputer.and.iphone")
        } description: {
            Text("从左侧滑出菜单选择一台设备、一个最近对话或云盘空间。")
        } actions: {
            AppGlassButton("打开侧栏", systemImage: "sidebar.left", style: .prominent, maxWidth: nil) {
                onOpenSidebar()
            }
        }
    }
}
