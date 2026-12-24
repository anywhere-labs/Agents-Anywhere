// Single-WebView main card host (`newSession` | `conversation` | `device` | `drive` | `orches`):
//
// Performance & memory invariant:
// - Holds strictly ONE persistent `WKWebView` (`webHost`) for the entire main shell lifetime.
// - Switching between `NewSessionView`, `Conversation`, `Device`, and `Cloud Drive` NEVER destroys or recreates
//   the `WKWebView` (on `.newSession`, the WebView simply hides underneath `newSessionHosting` while staying warm).
// - Uses `LeadingTitleView` + `AppSymbolImage` (Web's Lucide template vectors) across 100% of `UINavigationBar` items.
//
// Responsibilities are decomposed into focused sibling files:
// - `EmbeddedWebPageViewController+NavigationBar.swift`: persistent bar items, context menus, navigation bar sync
// - `EmbeddedWebPageViewController+ConversationChrome.swift`: conversation/device chrome mount, watch, send & route sync
// - `EmbeddedWebPageViewController+KeyboardAndInsets.swift`: keyboard lift, dynamic bottom inset & theme/safe-area sync
// - `EmbeddedWebPageViewController+ActionsAndSheets.swift`: Drive pickers/uploads, session actions, export & panel sheets
// - `EmbeddedWebPageViewController+Bridge.swift`: `aa.native/3` message routing & whitelisted RPC proxy
// - `EmbeddedWebChromeViews.swift`: SwiftUI chrome overlay views (recovery banners, top wordmark, account avatar)

import AAClientCore
import MeshCall
import SwiftUI
import UIKit
import WebKit

final class EmbeddedWebPageViewController: UIViewController {
    static let panelSheetDetentDefaultsKey = "aa.v3.panelSheetDetent"
    var pendingDriveUploadFolder: String = "/"
    let model: AppModel
    let webHost: NativeWebViewHost
    var onMenuTapped: (() -> Void)?

    var webView: WKWebView?
    var currentDestination: MainDestination = .newSession()
    var dynamicTitle: String?
    var dynamicSubtitle: String?
    var dynamicActions: [NativeBarAction] = []
    var isChromeModalOpen = false
    var lastSyncedSafeTop: Int = -1
    var activeStreams: [String: Task<Void, Never>] = [:]
    let terminalBridge = TerminalStreamBridge()
    var deviceExtraKeysHost: UIHostingController<TerminalExtraKeysBar>?
    var deviceCtrlLatched = false
    lazy var overlays = NativeOverlayCoordinator(presenter: self, model: model)

    let headerModel = NavigationHeaderModel()
    var titleHost: UIHostingController<PageLeadingTitleView>!
    var leadingTitleView: LeadingTitleView!
    var wordmarkHost: UIHostingController<NewSessionTopWordmarkView>!
    var wordmarkTitleView: LeadingTitleView!
    let webViewportVC = UIViewController()

    var isExpandedSplit = false
    var isPrimaryTiled = false
    var isCompactDrawerObscuringDetail = false

    nonisolated(unsafe) private var lifecycleObservers: [any NSObjectProtocol] = []

    // Native main-card New Session canvas (overlays hidden persistent WKWebView)
    lazy var newSessionController = NewSessionController(appModel: model)
    var newSessionHosting: UIHostingController<NewSessionView>?

    // Conversation-specific native chrome layers (siblings above WKWebView):
    // - `chromeLayer`: constant-height bottom layer pinned to `keyboardLayoutGuide.topAnchor` so the composer
    //   rides smoothly with the iOS keyboard animation instead of snapping via a SwiftUI `Spacer` resize.
    // - `bannerLayer`: independent top layer pinned beneath the navigation bar.
    var conversationModel: ConversationModel?
    let conversationPresentation = ConversationChromePresentation()
    let editorController = ComposerEditorController()
    let chromeLayer = ChromeLayerView()
    var chromeHosting: UIHostingController<ConversationChromeOverlay>?
    let bannerLayer = ChromeLayerView()
    var bannerHosting: UIHostingController<ConversationBannerOverlay>?
    var deviceRecoveryBannerHosting: UIHostingController<DeviceRecoveryBannerOverlay>?
    var deviceRecoveryBannerDeviceID: String?
    var bottomBarMetrics: ConversationBottomBarMetrics?
    var barHeightModel = ConversationBottomBarHeightModel()
    var currentKeyboardOverlap: CGFloat = 0
    var insetSyncTask: Task<Void, Never>?
    var barInsetSyncTask: Task<Void, Never>?
    var keyboardAnimatingWatchdogTask: Task<Void, Never>?
    var isKeyboardAnimating = false
    var pendingSendCollapseForecast = false
    var lastSyncedInsets: BridgeInsets?
    var lastPushedTheme: BridgeTheme?
    var lastPushedLocale: String?
    var lastPushedPrefs: [String: JSONValue]?

    // Bridge route deduplication state
    var lastSyncedDeviceRouteRecord: ListDevicesResponseDeviceRecord?
    var lastSyncedDeviceRoutePaired: Bool?
    var lastSyncedDeviceRouteTrustRevision: UInt64 = 0
    var lastSyncedDeviceRouteLanRevision: UInt64 = 0
    var lastSyncedOrchesDevices: [ListDevicesResponseDeviceRecord] = []
    var lastSyncedOrchesTrustRevision: UInt64 = 0
    var lastSyncedOrchesLanRevision: UInt64 = 0
    var lastSyncedChatRouteKey: String?
    var lastSyncedChatRouteIsShared: Bool?
    var lastSyncedChatRouteOwnerName: String?
    var lastConversationTrustRevision: UInt64 = 0

    // Persistent `UIBarButtonItem` instances so streaming `session_upsert` / `devices` updates
    // NEVER replace bar button instances and NEVER dismiss an open native context `UIMenu`.
    lazy var sidebarToggleBarItem: UIBarButtonItem = makeSidebarToggleBarItem()
    lazy var conversationPanelBarItem: UIBarButtonItem = makeConversationPanelBarItem()
    lazy var conversationContextMenu: UIMenu = makeConversationContextMenu()
    lazy var conversationMenuBarItem: UIBarButtonItem = makeConversationMenuBarItem()
    lazy var homeAccountAvatarHost: UIHostingController<HomeAccountAvatarView> = makeHomeAccountAvatarHost()
    lazy var homeAccountBarItem: UIBarButtonItem = makeHomeAccountBarItem()
    lazy var deviceNewSessionBarItem: UIBarButtonItem = makeDeviceNewSessionBarItem()
    lazy var deviceSettingsBarItem: UIBarButtonItem = makeDeviceSettingsBarItem()
    lazy var driveNewFolderBarItem: UIBarButtonItem = makeDriveNewFolderBarItem()
    lazy var driveUploadContextMenu: UIMenu = makeDriveUploadContextMenu()
    lazy var driveUploadBarItem: UIBarButtonItem = makeDriveUploadBarItem()

    #if DEBUG
    var didPresentDebugPanel = false
    #endif

    init(model: AppModel, webHost: NativeWebViewHost) {
        self.model = model
        self.webHost = webHost
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        for observer in lifecycleObservers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        edgesForExtendedLayout = .all
        extendedLayoutIncludesOpaqueBars = true

        addChild(webViewportVC)
        webViewportVC.view.backgroundColor = .clear
        webViewportVC.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(webViewportVC.view)
        NSLayoutConstraint.activate([
            webViewportVC.view.topAnchor.constraint(equalTo: view.topAnchor),
            webViewportVC.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webViewportVC.view.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor),
            webViewportVC.view.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor),
        ])
        webViewportVC.didMove(toParent: self)

        titleHost = UIHostingController(rootView: PageLeadingTitleView(header: headerModel))
        titleHost.sizingOptions = [.intrinsicContentSize]
        titleHost.view.backgroundColor = .clear
        leadingTitleView = LeadingTitleView(content: titleHost.view)
        navigationItem.titleView = nil
        navigationItem.largeTitleDisplayMode = .never
        navigationItem.leftBarButtonItems = [sidebarToggleBarItem]
        if #available(iOS 27.0, *) {
            // Keep `view.safeAreaInsets.top` stable while the navigation bar minimizes on scroll
            // (e.g. iPhone Duo unfolded). Otherwise shrinking `--aa-inset-top` mid-scroll reduces
            // WebView document height and forces `contentOffset.y` upward, creating a bounce/flicker
            // loop with UIKit's scroll-driven bar minimization.
            var minimization = navigationItem.navigationBarMinimization
            minimization.safeAreaAdjustment = .disabled
            navigationItem.navigationBarMinimization = minimization
        }

        wordmarkHost = UIHostingController(rootView: NewSessionTopWordmarkView())
        wordmarkHost.sizingOptions = [.intrinsicContentSize]
        wordmarkHost.view.backgroundColor = .clear
        wordmarkTitleView = LeadingTitleView(content: wordmarkHost.view)

        setupChromeLayer()
        terminalBridge.onActiveTerminalsChanged = { [weak self] _ in
            self?.updateDeviceTerminalExtraKeys()
        }
        terminalBridge.onTerminalAttached = { [weak self] in
            self?.model.recordTelemetryFeature(.terminal)
        }
        bindBridge()
        observeAppModelDevices()

        registerForTraitChanges([
            UITraitUserInterfaceStyle.self,
            UITraitPreferredContentSizeCategory.self,
            UITraitHorizontalSizeClass.self,
            UITraitVerticalSizeClass.self,
            UITraitSplitViewControllerLayoutEnvironment.self,
        ]) { (self: Self, _) in
            self.webView?.underPageBackgroundColor = .systemBackground
            self.leadingTitleView.invalidateIntrinsicContentSize()
            self.updateNavigationBar()
            self.updateTopScrollEdgeMode()
            self.pushThemeAndInsets()
        }
        if #available(iOS 27.1, *) {
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (self: Self, _) in
                self.updateNavigationBar()
                self.pushThemeAndInsets()
            }
        }

        let nc = NotificationCenter.default
        lifecycleObservers = [
            nc.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] notification in
                let endFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
                let duration = (notification.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double) ?? 0.25
                let curveRaw = (notification.userInfo?[UIResponder.keyboardAnimationCurveUserInfoKey] as? Int) ?? UIView.AnimationCurve.easeInOut.rawValue
                MainActor.assumeIsolated {
                    self?.handleKeyboardWillChangeFrame(endFrameScreen: endFrame, duration: duration, curveRaw: curveRaw)
                }
            },
            nc.addObserver(forName: UIResponder.keyboardDidChangeFrameNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.handleKeyboardDidChangeFrame()
                }
            },
        ]
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        attachWebViewIfNeeded()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        updateTopScrollEdgeMode()
    }

    private func ensureChromeZOrder() {
        var desiredTopOrder: [UIView] = []
        if !chromeLayer.isHidden { desiredTopOrder.append(chromeLayer) }
        if !bannerLayer.isHidden { desiredTopOrder.append(bannerLayer) }
        if let extraView = deviceExtraKeysHost?.view, !extraView.isHidden {
            desiredTopOrder.append(extraView)
        }
        guard !desiredTopOrder.isEmpty else { return }
        let suffix = view.subviews.suffix(desiredTopOrder.count)
        let alreadyOrdered = suffix.count == desiredTopOrder.count
            && zip(suffix, desiredTopOrder).allSatisfy { $0 === $1 }
        guard !alreadyOrdered else { return }
        for sub in desiredTopOrder {
            view.bringSubviewToFront(sub)
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        ensureChromeZOrder()
        guard !isKeyboardAnimating else { return }
        pushThemeAndInsets(deferBottomInset: true)
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushThemeAndInsets()
    }

    func updateSplitPresentation(isExpandedSplit: Bool, isPrimaryTiled: Bool) {
        let changed = (self.isExpandedSplit != isExpandedSplit) || (self.isPrimaryTiled != isPrimaryTiled)
        self.isExpandedSplit = isExpandedSplit
        self.isPrimaryTiled = isPrimaryTiled
        guard changed, isViewLoaded else { return }
        updateNavigationBar()
        pushThemeAndInsets()
    }

    func setCompactDrawerObscuringDetail(_ obscuring: Bool) {
        guard isCompactDrawerObscuringDetail != obscuring else { return }
        isCompactDrawerObscuringDetail = obscuring
        guard isViewLoaded, hasVerticalBar else { return }
        updateNavigationBar()
    }

    private func syncNavigationBarHidden(_ hidden: Bool) {
        guard let nav = navigationController, nav.isNavigationBarHidden != hidden else { return }
        nav.setNavigationBarHidden(hidden, animated: false)
    }

    func updateTopScrollEdgeMode() {
        switch currentDestination {
        case .conversation:
            syncNavigationBarHidden(false)
            if let sv = webView?.scrollView {
                sv.topEdgeEffect.style = .soft
                sv.topEdgeEffect.isHidden = false
                setContentScrollView(sv, for: .top)
            }
        case .device, .drive, .orches:
            syncNavigationBarHidden(isChromeModalOpen)
            if let sv = webView?.scrollView {
                sv.topEdgeEffect.style = .soft
                sv.topEdgeEffect.isHidden = isChromeModalOpen
                setContentScrollView(isChromeModalOpen ? nil : sv, for: .top)
            } else {
                setContentScrollView(nil, for: .top)
            }
        case .newSession:
            setContentScrollView(nil, for: .top)
            syncNavigationBarHidden(false)
            if let sv = webView?.scrollView {
                sv.topEdgeEffect.isHidden = true
            }
        }
    }

    private func setupChromeLayer() {
        let guide = view.safeAreaLayoutGuide

        // Pin `heightAnchor == guide.heightAnchor` and ONLY `bottomAnchor == view.keyboardLayoutGuide.topAnchor`
        // so `chromeHosting.view.bounds.size` stays constant while the keyboard rises/falls or is dragged
        // interactively. CoreAnimation then animates `chromeLayer.layer.position.y` 1:1 with the system keyboard
        // spring curve instead of SwiftUI snapping its `Spacer()` to the destination on frame 0.
        chromeLayer.translatesAutoresizingMaskIntoConstraints = false
        chromeLayer.backgroundColor = .clear
        chromeLayer.isHidden = true
        view.addSubview(chromeLayer)
        NSLayoutConstraint.activate([
            chromeLayer.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            chromeLayer.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
            chromeLayer.heightAnchor.constraint(equalTo: guide.heightAnchor),
            chromeLayer.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])

        bannerLayer.translatesAutoresizingMaskIntoConstraints = false
        bannerLayer.backgroundColor = .clear
        bannerLayer.isHidden = true
        view.addSubview(bannerLayer)
        NSLayoutConstraint.activate([
            bannerLayer.topAnchor.constraint(equalTo: guide.topAnchor),
            bannerLayer.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            bannerLayer.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
        ])
    }

    func configure(for destination: MainDestination) {
        let destinationChanged = (currentDestination != destination)
        self.currentDestination = destination

        if destinationChanged {
            self.dynamicTitle = nil
            self.dynamicSubtitle = nil
            self.dynamicActions = []
            self.isChromeModalOpen = false
            self.webHost.resetHorizontalGestureLock()
            self.terminalBridge.detachAll()
            for task in activeStreams.values { task.cancel() }
            activeStreams.removeAll()
        }

        switch destination {
        case .newSession(let deviceID, let agentID, let cwd):
            webHost.resetHorizontalGestureLock()
            teardownConversationChrome()
            setWebViewCoveredByNativeCanvas(true)
            showNewSessionCanvas(true)
            Task {
                await newSessionController.applyPreset(deviceID: deviceID, agentID: agentID, cwd: cwd)
                updateNavigationBar()
            }

        case .conversation(let deviceID, let sessionID):
            showNewSessionCanvas(false)
            setWebViewCoveredByNativeCanvas(false)
            if destinationChanged || conversationModel?.deviceID != deviceID || conversationModel?.sessionID != sessionID {
                mountConversationChrome(deviceID: deviceID, sessionID: sessionID)
            }
            let device = model.devices.first(where: { $0.id == deviceID })
            let isEncrypted = device?.modeHint == "encrypted"
            let isShared: Bool? = device?.isShared
            let ownerName: String? = isShared == true ? device?.ownerDisplayName : nil
            lastSyncedChatRouteKey = "\(deviceID):\(sessionID)"
            lastSyncedChatRouteIsShared = isShared
            lastSyncedChatRouteOwnerName = ownerName
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "chat",
                deviceID: deviceID,
                sessionID: sessionID,
                encrypted: isEncrypted,
                paired: isEncrypted ? model.isDevicePaired(deviceID) : nil,
                me: model.currentUser?.label,
                userID: model.currentUser?.id,
                isShared: isShared,
                sharedOwnerName: ownerName
            )))

        case .device(let deviceID):
            teardownConversationChrome()
            showNewSessionCanvas(false)
            setWebViewCoveredByNativeCanvas(false)
            let device = model.devices.first(where: { $0.id == deviceID })
            let isEncrypted = device?.modeHint == "encrypted"
            let paired: Bool? = isEncrypted ? model.isDevicePaired(deviceID) : nil
            lastSyncedDeviceRouteRecord = device
            lastSyncedDeviceRoutePaired = paired
            lastSyncedDeviceRouteTrustRevision = model.trustRevision
            let requestedTab: String?
            if let pending = model.pendingDeviceTab, pending.deviceID == deviceID {
                requestedTab = pending.tab
                model.pendingDeviceTab = nil
            } else {
                requestedTab = nil
            }
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "device",
                deviceID: deviceID,
                tab: requestedTab,
                encrypted: isEncrypted,
                paired: paired,
                userID: model.currentUser?.id,
                devices: encodedDevicesJSON()
            )))

        case .drive(let path):
            teardownConversationChrome()
            showNewSessionCanvas(false)
            setWebViewCoveredByNativeCanvas(false)
            webHost.send(.chromeRoute(BridgeRoute(kind: "drive", path: path)))

        case .orches:
            teardownConversationChrome()
            showNewSessionCanvas(false)
            setWebViewCoveredByNativeCanvas(false)
            lastSyncedOrchesDevices = model.devices
            lastSyncedOrchesTrustRevision = model.trustRevision
            lastSyncedOrchesLanRevision = model.lanRevision
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "orches",
                userID: model.currentUser?.id,
                devices: encodedDevicesJSON(),
                pairedDeviceIDs: pairedDeviceIDsForBridge()
            )))
        }

        updateDeviceRecoveryBanner()
        updateDeviceTerminalExtraKeys()
        updateNavigationBar()
        updateTopScrollEdgeMode()
        pushThemeAndInsets()

        #if DEBUG
        if destinationChanged {
            scheduleDebugWebAutomationsIfNeeded()
        }
        #endif
    }

    // MARK: - Persistent Single `WKWebView` & Native `NewSessionView` Canvas

    private func attachWebViewIfNeeded() {
        guard webView == nil, view.window != nil else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        let wv = webHost.ensureWebView(initialScheme: scheme, initialInsets: currentInsets(), initialFontScale: scale)
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.alpha = webHost.isReady ? 1 : 0
        webViewportVC.view.addSubview(wv)
        NSLayoutConstraint.activate([
            wv.topAnchor.constraint(equalTo: webViewportVC.view.topAnchor),
            wv.bottomAnchor.constraint(equalTo: webViewportVC.view.bottomAnchor),
            wv.leadingAnchor.constraint(equalTo: webViewportVC.view.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: webViewportVC.view.trailingAnchor),
        ])
        self.webView = wv

        if case .newSession = currentDestination {
            setWebViewCoveredByNativeCanvas(true)
        }
        updateTopScrollEdgeMode()
        pushThemeAndInsets()
    }

    /// Keeps `WKWebView.isHidden == false` until initial boot completes (`webHost.isReady`) so WebKit does not
    /// throttle startup; once ready, hides the occluded WebView while covered by `NewSessionView` so WebKit
    /// suspends rendering and animations without discarding the mounted chat DOM or scroll position.
    func setWebViewCoveredByNativeCanvas(_ covered: Bool) {
        webView?.isUserInteractionEnabled = !covered
        webView?.accessibilityElementsHidden = covered
        webView?.isHidden = covered && webHost.isReady
    }

    private func showNewSessionCanvas(_ show: Bool) {
        if show {
            if newSessionHosting == nil {
                let host = UIHostingController(rootView: NewSessionView(
                    controller: newSessionController,
                    onOpenSidebar: { [weak self] in self?.onMenuTapped?() }
                ))
                host.view.backgroundColor = .systemBackground
                host.view.translatesAutoresizingMaskIntoConstraints = false
                addChild(host)
                view.insertSubview(host.view, belowSubview: chromeLayer)
                NSLayoutConstraint.activate([
                    host.view.topAnchor.constraint(equalTo: view.topAnchor),
                    host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
                    host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                    host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                ])
                host.didMove(toParent: self)
                newSessionHosting = host
            }
            newSessionHosting?.view.isHidden = false
        } else {
            newSessionHosting?.view.isHidden = true
        }
    }

    #if DEBUG
    private func scheduleDebugWebAutomationsIfNeeded() {
        switch currentDestination {
        case .newSession:
            return
        case .conversation, .device, .drive, .orches:
            break
        }
        if let rawScroll = ProcessInfo.processInfo.environment["AA_DEBUG_SCROLL_Y"],
           let offsetY = Double(rawScroll), offsetY > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.6) { [weak self] in
                guard let self, let sv = self.webView?.scrollView else { return }
                self.webView?.evaluateJavaScript(
                    "document.body.style.paddingBottom = '640px'; window.scrollTo(0, \(offsetY));",
                    completionHandler: { [weak sv] _, _ in
                        sv?.setContentOffset(CGPoint(x: 0, y: offsetY), animated: false)
                    }
                )
            }
        }
        if let selector = ProcessInfo.processInfo.environment["AA_DEBUG_CLICK_SELECTOR"], !selector.isEmpty {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.6) { [weak self] in
                let escaped = selector.replacingOccurrences(of: "'", with: "\\'")
                self?.webView?.evaluateJavaScript(
                    "(function(){ const el = document.querySelector('\(escaped)'); if (el) { el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); el.click(); } })();",
                    completionHandler: nil
                )
            }
        }
    }
    #endif
}
