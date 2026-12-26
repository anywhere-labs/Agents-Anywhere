// Sheet container hosting the lazy auxiliary `WKWebView` (`chrome.route.kind == "panel"`):
// - Top-right uses a real native iOS 26 `UINavigationBar` Liquid Glass button group (`[+  ×]`) inside a
//   `PassthroughNavigationBar` that passes all left/center touches straight through to Web's `<SidePanel>` tab strip.
// - Synchronizes `--aa-inset-top`, `--aa-panel-tabbar-height`, and `--aa-panel-controls-clearance` with the measured
//   native Liquid Glass pill frame so `<SidePanel>`'s `[data-slot="panel-tabbar"]` aligns pixel-for-pixel in height
//   and vertical center with `[+  ×]`.
// - Mounts native `TerminalExtraKeysBar` above `keyboardLayoutGuide` whenever a terminal tab is active, and tears down
//   `auxHost.teardownAuxiliaryWebView()` immediately on dismiss.

import AAClientCore
import MeshCall
import SwiftUI
import UIKit
import WebKit

/// `UINavigationBar` subclass that only intercepts touches landing inside actual bar-button `UIControl`s
/// (the top-right `[+  ×]` Liquid Glass pill), allowing touches on the left/center to pass straight through
/// to Web's `<SidePanel>` tab strip on the exact same horizontal row.
final class PassthroughNavigationBar: UINavigationBar {
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event), hit !== self else {
            return nil
        }
        var cursor: UIView? = hit
        while let view = cursor, view !== self {
            if view is UIControl {
                return hit
            }
            cursor = view.superview
        }
        return nil
    }

    /// Union frame of all interactive bar-button controls converted to `targetView` coordinates.
    func controlGroupFrame(in targetView: UIView) -> CGRect? {
        var controls: [UIControl] = []
        func collect(from root: UIView) {
            if let control = root as? UIControl, !control.isHidden, control.alpha > 0.01, control.bounds.width > 0 {
                controls.append(control)
                return
            }
            for sub in root.subviews where !sub.isHidden && sub.alpha > 0.01 {
                collect(from: sub)
            }
        }
        collect(from: self)
        guard let first = controls.first else { return nil }
        var union = first.convert(first.bounds, to: targetView)
        for ctrl in controls.dropFirst() {
            union = union.union(ctrl.convert(ctrl.bounds, to: targetView))
        }
        return union
    }
}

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
    private let workspace: WorkspaceStore
    private let settings: SettingsStore
    private let conversationStore: ConversationStore
    private let telemetry: TelemetryReporter
    private let request: PanelSheetRequest
    private let auxHost: NativeWebViewHost
    private let onReturnWarmHost: ((NativeWebViewHost) -> Void)?
    private let terminalBridge = TerminalStreamBridge()
    private lazy var overlays = NativeOverlayCoordinator(presenter: self, tunnels: workspace.kernel.tunnels)

    private var webView: WKWebView?
    private var activeTab: String
    private var activePath: String?
    private var activeSlotID: String?
    private var activeTerminalID: String?
    private var extraKeysHost: UIHostingController<TerminalExtraKeysBar>?
    private var ctrlLatched = false
    private let panelBridgeSlot = ScopedTaskSlot()
    private var bridgeDispatcher: (any BridgeTransportDomain)?
    private let inertTopScrollView = UIScrollView(frame: .zero)
    private let loadingSpinner = WebSpinnerView(size: 20, color: .secondaryLabel)
    private var panelContentMounted = false
    private var delayedSpinnerWorkItem: DispatchWorkItem?
    private var fallbackRevealWorkItem: DispatchWorkItem?
    private var lastSyncedPanelCSS: String = ""

    /// Exact Web `--background` palette (`#FFFFFF` light / `#000000` dark) so the panel sheet
    /// displays Web's native opaque background instead of translucent sheet glass.
    static let webCanvasBackgroundColor = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }

    static func makeSheetController(
        workspace: WorkspaceStore,
        settings: SettingsStore,
        conversationStore: ConversationStore,
        telemetry: TelemetryReporter,
        request: PanelSheetRequest,
        warmHost: NativeWebViewHost? = nil,
        onReturnWarmHost: ((NativeWebViewHost) -> Void)? = nil
    ) -> UINavigationController {
        let panelVC = ConversationPanelViewController(
            workspace: workspace,
            settings: settings,
            conversationStore: conversationStore,
            telemetry: telemetry,
            request: request,
            warmHost: warmHost,
            onReturnWarmHost: onReturnWarmHost
        )
        let nav = UINavigationController(navigationBarClass: PassthroughNavigationBar.self, toolbarClass: nil)
        nav.view.backgroundColor = webCanvasBackgroundColor
        nav.setViewControllers([panelVC], animated: false)
        nav.navigationBar.tintColor = .label
        return nav
    }

    init(
        workspace: WorkspaceStore,
        settings: SettingsStore,
        conversationStore: ConversationStore,
        telemetry: TelemetryReporter,
        request: PanelSheetRequest,
        warmHost: NativeWebViewHost? = nil,
        onReturnWarmHost: ((NativeWebViewHost) -> Void)? = nil
    ) {
        self.workspace = workspace
        self.settings = settings
        self.conversationStore = conversationStore
        self.telemetry = telemetry
        self.request = request
        self.auxHost = warmHost ?? NativeWebViewHost(opaqueBackground: true)
        self.onReturnWarmHost = onReturnWarmHost
        self.activeTab = Self.normalizeTab(request.initialTab)
        self.activeSlotID = request.slotID
        self.activeTerminalID = request.terminalID
        super.init(nibName: nil, bundle: nil)
        self.activePath = request.path.map { SidebarTree.resolveDevicePath($0, cwd: self.sessionCwd()) }
        self.auxHost.deviceFileLoader = NativeOverlayCoordinator.makeDeviceFileLoader(
            tunnels: workspace.kernel.tunnels,
            cwdProvider: { [weak self] in self?.sessionCwd() }
        )
        rebindBridgeScope(under: workspace.kernel.accountScope)
        workspace.observeAccountScopeChanges(owner: self) { [weak self] nextAccount in
            guard let self, !self.isBeingDismissed else { return }
            self.rebindBridgeScope(under: nextAccount)
        }
    }

    private func rebindBridgeScope(under accountScope: Scope) {
        guard let nextScope = panelBridgeSlot.replaceScope(
            under: accountScope,
            name: "bridge-panel"
        ) else {
            bridgeDispatcher = nil
            terminalBridge.rebind(bridgeScope: nil)
            return
        }
        terminalBridge.rebind(bridgeScope: nextScope)
        let dispatcher = BridgeTransportDispatcher(
            bridgeScope: nextScope,
            tunnels: workspace.kernel.tunnels,
            auth: workspace.kernel.auth,
            sendToWeb: { [weak auxHost] msg in
                auxHost?.enqueueTransportMessage(msg)
            },
            registerHTTPBlob: { data, mimeType in
                NativeBlobStore.shared.store(data: data, mimeType: mimeType)
            },
            onDisposeTerminals: { [weak self] in
                if Thread.isMainThread {
                    MainActor.assumeIsolated {
                        self?.terminalBridge.detachAll()
                    }
                } else {
                    Task { @MainActor [weak self] in
                        self?.terminalBridge.detachAll()
                    }
                }
            }
        )
        bridgeDispatcher = dispatcher
        _ = try? nextScope.provide(DomainKeys.bridgeTransport, dispatcher)
    }

    private func sessionCwd() -> String? {
        if let observed = conversationStore.observedConversation,
           observed.deviceID == request.deviceID,
           observed.sessionID == request.sessionID,
           let cwd = observed.session?.cwd?.trimmingCharacters(in: .whitespacesAndNewlines),
           !cwd.isEmpty {
            return cwd
        }
        if let sid = request.sessionID,
           let merged = workspace.mergedSessions.first(where: { $0.deviceID == request.deviceID && $0.id == sid }),
           !merged.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return merged.cwd
        }
        return nil
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        panelBridgeSlot.clear()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = Self.webCanvasBackgroundColor
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.hidesBackButton = true
        navigationItem.titleView = nil
        navigationItem.title = nil

        // Prevent `UINavigationBar` from painting a scroll-edge blur across Web's tab strip.
        inertTopScrollView.isHidden = true
        inertTopScrollView.isUserInteractionEnabled = false
        inertTopScrollView.topEdgeEffect.isHidden = true
        view.addSubview(inertTopScrollView)
        setContentScrollView(inertTopScrollView, for: .top)

        loadingSpinner.hidesWhenStopped = true
        loadingSpinner.color = .secondaryLabel
        loadingSpinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(loadingSpinner)
        NSLayoutConstraint.activate([
            loadingSpinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            loadingSpinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
        if !auxHost.isReady {
            loadingSpinner.startAnimating()
        }

        let addTabItem = UIBarButtonItem(
            image: AppSymbolImage.named("plus", pointSize: 20),
            primaryAction: UIAction(title: "新建标签页") { [weak self] _ in
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self?.auxHost.send(.chromeActionTrigger(actionID: "panel.new_tab"))
            }
        )
        addTabItem.accessibilityLabel = "新建标签页"

        let closeItem = UIBarButtonItem(
            image: AppSymbolImage.named("xmark", pointSize: 19),
            primaryAction: UIAction(title: "关闭面板") { [weak self] _ in
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self?.dismiss(animated: true)
            }
        )
        closeItem.accessibilityLabel = "关闭面板"
        if #available(iOS 27.1, *) {
            addTabItem.axisBehavior = .verticalPreferred
            closeItem.axisBehavior = .verticalPreferred
        }
        navigationItem.rightBarButtonItems = [closeItem, addTabItem]

        terminalBridge.onActiveTerminalsChanged = { [weak self] _ in
            self?.updateExtraKeysVisibility()
        }
        terminalBridge.onTerminalAttached = { [weak self] in
            guard let self else { return }
            self.settings.recordTelemetryFeature(.terminal, telemetry: self.telemetry)
        }
        bindAuxBridge()

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.webView?.backgroundColor = Self.webCanvasBackgroundColor
            self.webView?.scrollView.backgroundColor = Self.webCanvasBackgroundColor
            self.webView?.underPageBackgroundColor = Self.webCanvasBackgroundColor
            self.pushThemeAndInsets()
        }
        if #available(iOS 27.1, *) {
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (self: Self, _) in
                self.pushThemeAndInsets()
            }
        }
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        attachAuxWebViewIfNeeded()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        attachAuxWebViewIfNeeded()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed || parent?.isBeingDismissed == true || navigationController?.isBeingDismissed == true {
            delayedSpinnerWorkItem?.cancel()
            delayedSpinnerWorkItem = nil
            fallbackRevealWorkItem?.cancel()
            fallbackRevealWorkItem = nil
            loadingSpinner.stopAnimating()
            workspace.removeAccountScopeObserver(owner: self)
            panelBridgeSlot.clear()
            auxHost.onMessage = nil
            auxHost.onReady = nil
            auxHost.onProcessTerminated = nil
            if let onReturnWarmHost {
                webView?.removeFromSuperview()
                webView = nil
                onReturnWarmHost(auxHost)
            } else {
                auxHost.teardownAuxiliaryWebView()
                webView = nil
            }
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        attachAuxWebViewIfNeeded()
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
        case "", "restore": return "restore"
        default: return raw
        }
    }

    private func switchTab(_ tab: String) {
        activeTab = Self.normalizeTab(tab)
        updateExtraKeysVisibility()
        sendRoute()
    }

    private func sendRoute() {
        let device = workspace.devices.first(where: { $0.id == request.deviceID })
        auxHost.send(.chromeRoute(BridgeRoute(
            kind: "panel",
            deviceID: request.deviceID,
            sessionID: request.sessionID,
            tab: activeTab,
            path: activePath,
            slotID: activeSlotID,
            terminalID: activeTerminalID,
            encrypted: device?.modeHint == "encrypted",
            paired: device?.modeHint == "encrypted" ? workspace.isDevicePaired(request.deviceID) : nil,
            me: workspace.currentUser?.label
        )))
    }

    private func attachAuxWebViewIfNeeded() {
        guard webView == nil, view.window != nil else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        let wv = auxHost.ensureWebView(initialScheme: scheme, initialInsets: currentInsets(), initialFontScale: scale)
        wv.frame = view.bounds
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        // Keep `wv` unoccluded and `alpha = 1` so WebKit never enters visual-idle throttling;
        // `wv` itself uses `opaqueBackground: true` (`#000000` / `#FFFFFF`), and `loadingSpinner` sits cleanly above it.
        wv.alpha = 1
        panelContentMounted = false
        if auxHost.isReady {
            let work = DispatchWorkItem { [weak self] in
                guard let self, !self.panelContentMounted else { return }
                self.view.bringSubviewToFront(self.loadingSpinner)
                self.loadingSpinner.startAnimating()
            }
            delayedSpinnerWorkItem?.cancel()
            delayedSpinnerWorkItem = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: work)
        } else {
            loadingSpinner.startAnimating()
        }
        // Lock the outer sheet WebView scrollView so pulling down inside `<SidePanel>` never rubber-bands
        // the Web tab strip away from the native `[+ ×]` Liquid Glass button group; inner panel views scroll
        // within their own overflow containers while downward sheet pulls drive native sheet dismissal.
        wv.scrollView.topEdgeEffect.isHidden = true
        wv.scrollView.bounces = false
        wv.scrollView.alwaysBounceVertical = false
        wv.scrollView.alwaysBounceHorizontal = false
        wv.scrollView.isScrollEnabled = false
        wv.scrollView.contentOffset = .zero
        view.insertSubview(wv, belowSubview: loadingSpinner)
        self.webView = wv

        sendRoute()
        updateExtraKeysVisibility()
        pushThemeAndInsets()
    }

    private var showsTerminalExtraKeys: Bool {
        activeTab == "terminal"
    }

    private func updateExtraKeysVisibility() {
        let show = showsTerminalExtraKeys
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
        if let hostView = extraKeysHost?.view {
            view.bringSubviewToFront(hostView)
        }
        pushThemeAndInsets()
    }

    /// Returns `(topOffset, barHeight, rightClearance)` aligned pixel-for-pixel with the native top-right
    /// `[+  ×]` Liquid Glass pill inside `PassthroughNavigationBar`. When iOS moves those controls into a
    /// vertical bar (e.g. folded iPhone Duo full-height sheet), `controlGroupFrame` is empty and clearance
    /// collapses to `4pt` so Web's tab-strip fade sits cleanly at the right edge of the Web panel rather
    /// than reserving 116pt of empty space.
    private func measuredPanelHeaderMetrics() -> (top: Double, height: Double, clearance: Double) {
        if let navBar = navigationController?.navigationBar as? PassthroughNavigationBar {
            navBar.layoutIfNeeded()
            let barFrame = navBar.convert(navBar.bounds, to: view)
            if let pillFrame = navBar.controlGroupFrame(in: view),
               pillFrame.height >= 28,
               pillFrame.minX < view.bounds.width - 12 {
                let height = Double(max(44.0, pillFrame.height.rounded()))
                let top = max(0.0, Double((pillFrame.midY - CGFloat(height) / 2.0).rounded()))
                let clearance = Double(max(108.0, ceil(view.bounds.width - pillFrame.minX + 12.0)))
                return (top, height, clearance)
            }
            if #available(iOS 27.1, *), traitCollection.verticalBarEdge != .unspecified {
                return (20.0, 44.0, 4.0)
            }
            if barFrame.height >= 28 {
                return (max(0.0, Double(barFrame.minY.rounded())), Double(barFrame.height.rounded()), 116.0)
            }
        }
        if #available(iOS 27.1, *), traitCollection.verticalBarEdge != .unspecified {
            return (20.0, 44.0, 4.0)
        }
        return (20.0, 44.0, 116.0)
    }

    private func currentInsets() -> BridgeInsets {
        let header = measuredPanelHeaderMetrics()
        let extraBarHeight: Double = showsTerminalExtraKeys ? 54.0 : 0.0
        return BridgeInsets(
            top: header.top,
            bottom: Double(view.safeAreaInsets.bottom) + extraBarHeight,
            left: Double(view.safeAreaInsets.left),
            right: Double(view.safeAreaInsets.right)
        )
    }

    private func syncPanelHeaderCSSVariables() {
        guard let webView, auxHost.isReady else { return }
        let header = measuredPanelHeaderMetrics()
        let signature = "\(Int(header.top)):\(Int(header.height)):\(Int(header.clearance))"
        guard signature != lastSyncedPanelCSS else { return }
        lastSyncedPanelCSS = signature
        let js = """
        document.documentElement.style.setProperty('--aa-inset-top', '\(Int(header.top))px');
        document.documentElement.style.setProperty('--aa-panel-tabbar-height', '\(Int(header.height))px');
        document.documentElement.style.setProperty('--aa-panel-controls-clearance', '\(Int(header.clearance))px');
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func pushThemeAndInsets() {
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        auxHost.send(.chromeTheme(BridgeTheme(
            scheme: scheme,
            insets: currentInsets(),
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )))
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        auxHost.send(.chromeLocale(lang))
        auxHost.send(.chromePrefs(settings.chromePrefsPayload()))
        syncPanelHeaderCSSVariables()
    }

    private func markPanelContentMounted() {
        guard !panelContentMounted else { return }
        panelContentMounted = true
        delayedSpinnerWorkItem?.cancel()
        delayedSpinnerWorkItem = nil
        fallbackRevealWorkItem?.cancel()
        fallbackRevealWorkItem = nil
        loadingSpinner.stopAnimating()
    }

    private func bindAuxBridge() {
        auxHost.onReady = { [weak self] in
            guard let self else { return }
            self.lastSyncedPanelCSS = ""
            self.pushThemeAndInsets()
            // Primary reveal is driven by `<EmbedPanelView>` emitting `chrome.actions` on mount;
            // keep a 2.5s safety fallback so an unexpected error never leaves the WebView hidden.
            let fallback = DispatchWorkItem { [weak self] in
                self?.markPanelContentMounted()
            }
            self.fallbackRevealWorkItem?.cancel()
            self.fallbackRevealWorkItem = fallback
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: fallback)
        }

        auxHost.onProcessTerminated = { [weak self] in
            guard let self else { return }
            self.settings.recordTelemetryClientError(module: .webview, errorCode: "webview_crash", telemetry: self.telemetry)
        }

        auxHost.onMessage = { [weak self] message in
            guard let self else { return }
            if self.bridgeDispatcher?.handle(message) == true {
                return
            }
            switch message {
            case .haptic(let kind):
                self.overlays.triggerHaptic(kind)

            case .copy(let text):
                UIPasteboard.general.string = text
                self.overlays.triggerHaptic("success")

            case .chromeActions(_, let subtitle, _):
                self.markPanelContentMounted()
                if let subtitle, !subtitle.isEmpty {
                    let normalized = Self.normalizeTab(subtitle)
                    if normalized != self.activeTab {
                        self.activeTab = normalized
                        self.updateExtraKeysVisibility()
                    }
                }

            case .navOpenFile(let deviceID, let path, _):
                let resolvedPath = SidebarTree.resolveDevicePath(path, cwd: self.sessionCwd())
                if NativeOverlayCoordinator.shouldUseQuickLook(path: resolvedPath) {
                    self.overlays.downloadAndPresentQuickLook(deviceID: deviceID, path: resolvedPath)
                } else {
                    self.activePath = resolvedPath
                    self.switchTab("file")
                }

            case .navDownloadFile(let deviceID, let path, let filename):
                let resolvedPath = SidebarTree.resolveDevicePath(path, cwd: self.sessionCwd())
                self.overlays.downloadAndShareFile(
                    deviceID: deviceID,
                    path: resolvedPath,
                    suggestedFilename: filename
                )

            case .navOpenPanel(let tab, let path, let slotID, let terminalID):
                if tab == "close" {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    self.dismiss(animated: true)
                    return
                }
                if let path { self.activePath = SidebarTree.resolveDevicePath(path, cwd: self.sessionCwd()) }
                if let slotID { self.activeSlotID = slotID }
                if let terminalID { self.activeTerminalID = terminalID }
                self.switchTab(tab)

            case .navOpenPreview(let urlString):
                self.settings.recordTelemetryFeature(.portPreview, telemetry: self.telemetry)
                self.overlays.presentSafari(urlString: urlString)

            case .navOpenLink(let urlString):
                self.overlays.presentSafari(urlString: urlString)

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

            case .uiImageViewer(let title, let dataBase64, let path, let deviceID):
                self.overlays.presentImageViewer(
                    title: title,
                    dataBase64: dataBase64,
                    deviceID: deviceID ?? self.request.deviceID,
                    path: path
                )

            case .termRaw(let type, let raw):
                self.terminalBridge.handle(
                    type: type,
                    raw: raw,
                    defaultDeviceID: self.request.deviceID,
                    tunnels: self.workspace.kernel.tunnels,
                    send: { [weak self] msg in self?.auxHost.send(msg) }
                )

            default:
                break
            }
        }
    }
}
