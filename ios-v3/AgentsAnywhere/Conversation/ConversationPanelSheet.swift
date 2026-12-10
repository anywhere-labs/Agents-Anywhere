// Native Liquid Glass Side Panel Sheet hosting the lazy auxiliary `WKWebView` (files, git diff,
// xterm terminal, file preview, subagent/plan slots) without disturbing the underlying conversation
// WebView's scroll position. Bridges `aa.v3.Terminals/attach` duplex streams, QuickLook for PDF/Office,
// and native overlays (`ui.*`, `ui.image_viewer`, `SFSafariViewController`).

import AAClientCore
import MeshCall
import SwiftUI
import UIKit
import WebKit

struct PanelSheetRequest: Identifiable, Hashable {
    let id = UUID()
    let deviceID: String
    let sessionID: String?
    /// Aligned with `docs/v3/mobile-bridge-v3.md` §3:
    /// `"files" | "diff" | "terminal" | "file" | "subagent" | "blank"` (also accepts `"changes"` / `"slot"` aliases).
    let initialTab: String
    let path: String?
    let slotID: String?
    let terminalID: String?
}

final class ConversationPanelViewController: UIViewController {
    private let model: AppModel
    private let request: PanelSheetRequest
    private let auxHost = NativeWebViewHost()
    private let terminalBridge = TerminalStreamBridge()
    private lazy var overlays = NativeOverlayCoordinator(presenter: self, model: model)

    private var webView: WKWebView?
    private var activeTab: String
    private var activePath: String?
    private var activeSlotID: String?
    private var activeTerminalID: String?
    private var extraKeysHost: UIHostingController<TerminalExtraKeysBar>?
    private var ctrlLatched = false
    private var activeStreams: [String: Task<Void, Never>] = [:]
    private var segmentedControl: UISegmentedControl?

    private static let primaryTabs: [(key: String, label: String)] = [
        ("files", "文件"),
        ("diff", "变更"),
        ("terminal", "终端"),
    ]

    init(model: AppModel, request: PanelSheetRequest) {
        self.model = model
        self.request = request
        self.activeTab = Self.normalizeTab(request.initialTab)
        self.activePath = request.path
        self.activeSlotID = request.slotID
        self.activeTerminalID = request.terminalID
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        for task in activeStreams.values {
            task.cancel()
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        configureNavBar()
        bindAuxBridge()

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.webView?.underPageBackgroundColor = .systemBackground
            self.pushThemeAndInsets()
        }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        attachAuxWebViewIfNeeded()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || navigationController?.isBeingDismissed == true {
            terminalBridge.detachAll()
            for task in activeStreams.values { task.cancel() }
            activeStreams.removeAll()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        pushThemeAndInsets()
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushThemeAndInsets()
    }

    private static func normalizeTab(_ raw: String) -> String {
        switch raw {
        case "changes": return "diff"
        case "slot": return "subagent"
        default: return raw
        }
    }

    private func configureNavBar() {
        let segmented = UISegmentedControl(items: Self.primaryTabs.map(\.label))
        if let idx = Self.primaryTabs.firstIndex(where: { $0.key == activeTab }) {
            segmented.selectedSegmentIndex = idx
        } else if activeTab == "file" {
            segmented.selectedSegmentIndex = 0
        } else {
            segmented.selectedSegmentIndex = UISegmentedControl.noSegment
        }
        segmented.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            let idx = segmented.selectedSegmentIndex
            guard Self.primaryTabs.indices.contains(idx) else { return }
            self.switchTab(Self.primaryTabs[idx].key)
        }, for: .valueChanged)
        self.segmentedControl = segmented

        navigationItem.titleView = segmented
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            systemItem: .close,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            }
        )
    }

    private func switchTab(_ tab: String) {
        activeTab = Self.normalizeTab(tab)
        if let idx = Self.primaryTabs.firstIndex(where: { $0.key == activeTab }) {
            segmentedControl?.selectedSegmentIndex = idx
        }
        updateExtraKeysVisibility()
        sendRoute()
    }

    private func sendRoute() {
        let device = model.devices.first(where: { $0.id == request.deviceID })
        auxHost.send(.chromeRoute(BridgeRoute(
            kind: "panel",
            deviceID: request.deviceID,
            sessionID: request.sessionID,
            tab: activeTab,
            path: activePath,
            slotID: activeSlotID,
            terminalID: activeTerminalID,
            encrypted: device?.modeHint == "encrypted",
            me: model.currentUser?.label
        )))
    }

    private func attachAuxWebViewIfNeeded() {
        guard webView == nil, view.window != nil else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let wv = auxHost.ensureWebView(initialScheme: scheme, initialInsets: currentInsets())
        wv.frame = view.bounds
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.alpha = auxHost.isReady ? 1 : 0
        view.insertSubview(wv, at: 0)
        self.webView = wv
        setContentScrollView(wv.scrollView, for: .top)

        sendRoute()
        updateExtraKeysVisibility()
        pushThemeAndInsets()
    }

    private func updateExtraKeysVisibility() {
        let show = (activeTab == "terminal")
        if show && extraKeysHost == nil {
            let bar = TerminalExtraKeysBar(
                ctrlLatched: Binding(
                    get: { [weak self] in self?.ctrlLatched ?? false },
                    set: { [weak self] in self?.ctrlLatched = $0 }
                ),
                onKey: { [weak self] key, ctrl in
                    self?.auxHost.send(.termKey(key: key, ctrl: ctrl, alt: false, shift: false))
                }
            )
            let host = UIHostingController(rootView: bar)
            host.view.backgroundColor = .clear
            host.view.translatesAutoresizingMaskIntoConstraints = false
            addChild(host)
            view.addSubview(host.view)
            NSLayoutConstraint.activate([
                host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                host.view.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
            ])
            host.didMove(toParent: self)
            extraKeysHost = host
        }
        extraKeysHost?.view.isHidden = !show
        pushThemeAndInsets()
    }

    private func currentInsets() -> BridgeInsets {
        let extraBarHeight: CGFloat = (activeTab == "terminal") ? 54 : 0
        return BridgeInsets(
            top: Double(view.safeAreaInsets.top),
            bottom: Double(view.safeAreaInsets.bottom + extraBarHeight),
            left: Double(view.safeAreaInsets.left),
            right: Double(view.safeAreaInsets.right)
        )
    }

    private func pushThemeAndInsets() {
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = Double(UIFontMetrics.default.scaledValue(for: 16.0) / 16.0)
        auxHost.send(.chromeTheme(BridgeTheme(
            scheme: scheme,
            insets: currentInsets(),
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )))
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        auxHost.send(.chromeLocale(lang))
    }

    private func bindAuxBridge() {
        auxHost.onReady = { [weak self] in
            guard let self else { return }
            UIView.animate(withDuration: 0.14) { self.webView?.alpha = 1 }
            self.pushThemeAndInsets()
        }

        auxHost.onMessage = { [weak self] message in
            guard let self else { return }
            switch message {
            case .haptic(let kind):
                self.overlays.triggerHaptic(kind)

            case .copy(let text):
                UIPasteboard.general.string = text
                self.overlays.triggerHaptic("success")

            case .navOpenFile(let deviceID, let path, _):
                if NativeOverlayCoordinator.shouldUseQuickLook(path: path) {
                    self.overlays.downloadAndPresentQuickLook(deviceID: deviceID, path: path)
                } else {
                    self.activePath = path
                    self.switchTab("file")
                }

            case .navOpenPanel(let tab, let path, let slotID, let terminalID):
                if let path { self.activePath = path }
                if let slotID { self.activeSlotID = slotID }
                if let terminalID { self.activeTerminalID = terminalID }
                self.switchTab(tab)

            case .navOpenPreview(let urlString), .navOpenLink(let urlString):
                self.overlays.presentSafari(urlString: urlString)

            case .uiConfirm(let reqID, let title, let msg, let confirmLabel, let cancelLabel, let destructive):
                self.overlays.presentConfirm(
                    reqID: reqID,
                    title: title,
                    message: msg,
                    confirmLabel: confirmLabel,
                    cancelLabel: cancelLabel,
                    destructive: destructive,
                    host: self.auxHost
                )

            case .uiMenu(let reqID, let title, let options):
                self.overlays.presentMenu(reqID: reqID, title: title, options: options, host: self.auxHost)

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

            case .uiImageViewer(let title, let dataBase64, let path, let deviceID):
                self.overlays.presentImageViewer(
                    title: title,
                    dataBase64: dataBase64,
                    deviceID: deviceID ?? self.request.deviceID,
                    path: path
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

            case .rpcStreamOpen(let streamID, let deviceID, let service, let method, let payload):
                self.activeStreams.removeValue(forKey: streamID)?.cancel()
                self.activeStreams[streamID] = Task {
                    do {
                        let stream = try await self.model.tunnels.openWhitelistedServerStream(
                            deviceID: deviceID, service: service, method: method, payload: payload
                        )
                        for try await item in stream {
                            if Task.isCancelled { break }
                            self.auxHost.send(.rpcStreamFrame(streamID: streamID, item: item))
                        }
                        self.auxHost.send(.rpcStreamClose(streamID: streamID, errorCode: nil, errorMessage: nil))
                    } catch {
                        let mapped = BridgeErrorMapper.wireError(for: error)
                        self.auxHost.send(.rpcStreamClose(streamID: streamID, errorCode: mapped.code, errorMessage: mapped.message))
                    }
                    self.activeStreams.removeValue(forKey: streamID)
                }

            case .rpcStreamCancel(let streamID):
                self.activeStreams.removeValue(forKey: streamID)?.cancel()

            case .httpRequest(let reqID, let method, let path, let headers, let bodyBase64):
                self.overlays.forwardHTTPRequest(
                    reqID: reqID,
                    method: method,
                    path: path,
                    headers: headers,
                    bodyBase64: bodyBase64,
                    host: self.auxHost
                )

            case .termRaw(let type, let raw):
                self.terminalBridge.handle(
                    type: type,
                    raw: raw,
                    defaultDeviceID: self.request.deviceID,
                    tunnels: self.model.tunnels,
                    send: { [weak self] msg in self?.auxHost.send(msg) }
                )

            default:
                break
            }
        }
    }
}
