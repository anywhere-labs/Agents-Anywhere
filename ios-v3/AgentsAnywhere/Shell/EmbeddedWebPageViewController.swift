// Single-WebView main card host (`newSession` | `conversation` | `device` | `drive`):
//
// Performance & memory invariant:
// - Holds strictly ONE persistent `WKWebView` (`webHost`) for the entire main shell lifetime.
// - Switching between `NewSessionView`, `Conversation`, `Device`, and `Cloud Drive` NEVER destroys or recreates
//   the `WKWebView` (on `.newSession`, the WebView simply hides underneath `newSessionHosting` while staying warm).
// - Uses `LeadingTitleView` + `AppSymbolImage` (Web's Lucide template vectors) across 100% of `UINavigationBar` items.

import AAClientCore
import MeshCall
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import WebKit

final class EmbeddedWebPageViewController: UIViewController, UISheetPresentationControllerDelegate, UIDocumentPickerDelegate, PHPickerViewControllerDelegate {
    private static let panelSheetDetentDefaultsKey = "aa.v3.panelSheetDetent"
    private var pendingDriveUploadFolder: String = "/"
    let model: AppModel
    let webHost: NativeWebViewHost
    var onMenuTapped: (() -> Void)?

    private var webView: WKWebView?
    private var currentDestination: MainDestination = .newSession()
    private var dynamicTitle: String?
    private var dynamicSubtitle: String?
    private var dynamicActions: [NativeBarAction] = []
    private var isChromeModalOpen = false
    private var lastSyncedSafeTop: Int = -1
    private var activeStreams: [String: Task<Void, Never>] = [:]
    private let terminalBridge = TerminalStreamBridge()
    private var deviceExtraKeysHost: UIHostingController<TerminalExtraKeysBar>?
    private var deviceCtrlLatched = false
    private lazy var overlays = NativeOverlayCoordinator(presenter: self, model: model)

    private let headerModel = NavigationHeaderModel()
    private var titleHost: UIHostingController<PageLeadingTitleView>!
    private var leadingTitleView: LeadingTitleView!
    private var wordmarkHost: UIHostingController<NewSessionTopWordmarkView>!
    private var wordmarkTitleView: LeadingTitleView!
    private let webViewportVC = UIViewController()

    private var isExpandedSplit = false
    private var isPrimaryTiled = false
    private var isCompactDrawerObscuringDetail = false

    private static func preferVerticalBarIfSupported(_ item: UIBarButtonItem) {
        if #available(iOS 27.1, *) {
            item.axisBehavior = .verticalPreferred
        }
    }

    private var hasVerticalBar: Bool {
        if #available(iOS 27.1, *) {
            return traitCollection.verticalBarEdge != .unspecified
        }
        return false
    }

    private lazy var sidebarToggleBarItem: UIBarButtonItem = {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("sidebar.left", pointSize: 22),
            primaryAction: UIAction { [weak self] _ in
                self?.menuButtonPressed()
            }
        )
        item.accessibilityLabel = "侧边栏"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()

    nonisolated(unsafe) private var lifecycleObservers: [any NSObjectProtocol] = []

    // Native main-card New Session canvas (overlays hidden persistent WKWebView)
    private lazy var newSessionController = NewSessionController(appModel: model)
    private var newSessionHosting: UIHostingController<NewSessionView>?

    // Conversation-specific native chrome layers (siblings above WKWebView):
    // - `chromeLayer`: constant-height bottom layer pinned to `keyboardLayoutGuide.topAnchor` so the composer
    //   rides smoothly with the iOS keyboard animation instead of snapping via a SwiftUI `Spacer` resize.
    // - `bannerLayer`: independent top layer pinned beneath the navigation bar.
    private var conversationModel: ConversationModel?
    private let conversationPresentation = ConversationChromePresentation()
    private let editorController = ComposerEditorController()
    private let chromeLayer = ChromeLayerView()
    private var chromeHosting: UIHostingController<ConversationChromeOverlay>?
    private let bannerLayer = ChromeLayerView()
    private var bannerHosting: UIHostingController<ConversationBannerOverlay>?
    private var deviceRecoveryBannerHosting: UIHostingController<DeviceRecoveryBannerOverlay>?
    private var deviceRecoveryBannerDeviceID: String?
    private var bottomBarMetrics: ConversationBottomBarMetrics?
    private var barHeightModel = ConversationBottomBarHeightModel()
    private var currentKeyboardOverlap: CGFloat = 0
    private var insetSyncTask: Task<Void, Never>?
    private var barInsetSyncTask: Task<Void, Never>?
    private var keyboardAnimatingWatchdogTask: Task<Void, Never>?
    private var isKeyboardAnimating = false
    private var pendingSendCollapseForecast = false
    private var lastSyncedInsets: BridgeInsets?
    private var lastPushedTheme: BridgeTheme?
    private var lastPushedLocale: String?
    private var lastPushedPrefs: [String: JSONValue]?

    // Persistent `UIBarButtonItem` instances so streaming `session_upsert` / `devices` updates
    // NEVER replace bar button instances and NEVER dismiss an open native context `UIMenu`.
    private lazy var conversationPanelBarItem: UIBarButtonItem = {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("panel.bottom", pointSize: 19),
            primaryAction: UIAction(title: "工作区面板") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                guard case .conversation(let deviceID, let sessionID) = self.currentDestination else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    initialTab: "restore",
                    path: nil,
                    slotID: nil,
                    terminalID: nil
                ))
            }
        )
        item.accessibilityLabel = "工作区面板"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()

    private lazy var conversationContextMenu: UIMenu = UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] completion in
            guard let self, !self.isCompactDrawerObscuringDetail,
                  case .conversation(let deviceID, let sessionID) = self.currentDestination
            else {
                completion([])
                return
            }
            completion(self.conversationMenuItems(deviceID: deviceID, sessionID: sessionID))
        }
    ])

    private lazy var conversationMenuBarItem: UIBarButtonItem = {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("ellipsis", pointSize: 20),
            menu: conversationContextMenu
        )
        item.accessibilityLabel = "对话菜单"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()

    private lazy var homeAccountAvatarHost: UIHostingController<HomeAccountAvatarView> = {
        let host = UIHostingController(rootView: HomeAccountAvatarView(model: model))
        host.view.backgroundColor = .clear
        host.view.isUserInteractionEnabled = false
        host.view.translatesAutoresizingMaskIntoConstraints = false
        return host
    }()

    private lazy var homeAccountBarItem: UIBarButtonItem = {
        let button = UIButton(type: .custom)
        button.translatesAutoresizingMaskIntoConstraints = false
        button.accessibilityLabel = "账号与设置"
        let avatarView = homeAccountAvatarHost.view!
        button.addSubview(avatarView)
        NSLayoutConstraint.activate([
            button.widthAnchor.constraint(equalToConstant: 36),
            button.heightAnchor.constraint(equalToConstant: 36),
            avatarView.centerXAnchor.constraint(equalTo: button.centerXAnchor),
            avatarView.centerYAnchor.constraint(equalTo: button.centerYAnchor),
            avatarView.widthAnchor.constraint(equalToConstant: 32),
            avatarView.heightAnchor.constraint(equalToConstant: 32),
        ])
        button.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            if self.isCompactDrawerObscuringDetail {
                self.menuButtonPressed()
                return
            }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            self.model.showingSettings = true
        }, for: .touchUpInside)
        let item = UIBarButtonItem(customView: button)
        item.accessibilityLabel = "账号与设置"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()

    private lazy var deviceNewSessionBarItem: UIBarButtonItem = {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("plus", pointSize: 20),
            primaryAction: UIAction(title: "新对话") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                guard case .device(let deviceID) = self.currentDestination else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.model.destination = .newSession(deviceID: deviceID)
                self.configure(for: self.model.destination)
            }
        )
        item.accessibilityLabel = "新对话"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()

    private lazy var deviceSettingsBarItem: UIBarButtonItem = {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("slider.horizontal.2", pointSize: 19),
            primaryAction: UIAction(title: "设备设置") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                guard case .device(let deviceID) = self.currentDestination else { return }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: nil)
            }
        )
        item.accessibilityLabel = "设备设置"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()

    private lazy var driveNewFolderBarItem: UIBarButtonItem = {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("folder.badge.plus", pointSize: 19),
            primaryAction: UIAction(title: "新建文件夹") { [weak self] _ in
                guard let self else { return }
                if self.isCompactDrawerObscuringDetail {
                    self.menuButtonPressed()
                    return
                }
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                self.webHost.send(.chromeActionTrigger(actionID: "drive.new_folder"))
            }
        )
        item.accessibilityLabel = "新建文件夹"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()

    private lazy var driveUploadContextMenu: UIMenu = UIMenu(children: [
        UIDeferredMenuElement.uncached { [weak self] completion in
            guard let self, !self.isCompactDrawerObscuringDetail else {
                completion([])
                return
            }
            let fallbackPath: String = {
                if case .drive(let path) = self.currentDestination { return path ?? "/" }
                return "/"
            }()
            let folder = self.dynamicSubtitle ?? fallbackPath
            completion([
                UIAction(
                    title: "选择文件",
                    image: AppSymbolImage.named("folder", pointSize: 18)
                ) { [weak self] _ in
                    self?.presentDriveDocumentPicker(targetFolder: folder)
                },
                UIAction(
                    title: "从相册选择",
                    image: AppSymbolImage.named("photo.on.rectangle", pointSize: 18)
                ) { [weak self] _ in
                    self?.presentDrivePhotoPicker(targetFolder: folder)
                },
            ])
        }
    ])

    private lazy var driveUploadBarItem: UIBarButtonItem = {
        let item = UIBarButtonItem(
            image: AppSymbolImage.named("arrow.up.to.line", pointSize: 19),
            menu: driveUploadContextMenu
        )
        item.accessibilityLabel = "上传"
        Self.preferVerticalBarIfSupported(item)
        return item
    }()
    #if DEBUG
    private var didPresentDebugPanel = false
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

    private var lastSyncedDeviceRouteRecord: ListDevicesResponseDeviceRecord?
    private var lastSyncedDeviceRoutePaired: Bool?
    private var lastSyncedDeviceRouteTrustRevision: UInt64 = 0
    private var lastSyncedDeviceRouteLanRevision: UInt64 = 0
    private var lastSyncedOrchesDevices: [ListDevicesResponseDeviceRecord] = []
    private var lastSyncedOrchesTrustRevision: UInt64 = 0
    private var lastSyncedOrchesLanRevision: UInt64 = 0
    private var lastSyncedChatRouteKey: String?
    private var lastSyncedChatRouteIsShared: Bool?
    private var lastSyncedChatRouteOwnerName: String?
    private var lastConversationTrustRevision: UInt64 = 0

    private func encodedDevicesJSON() -> JSONValue? {
        model.devicesJsonForBridge()
    }

    private func pairedDeviceIDsForBridge() -> [String] {
        model.devices.filter { model.isDevicePaired($0.id) }.map(\.id)
    }

    private func observeAppModelDevices() {
        withObservationTracking {
            _ = model.devices
            _ = model.devicesLoaded
            _ = model.chatFontSize
            _ = model.trustRevision
            _ = model.lanRevision
        } onChange: { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                self.syncActiveDeviceRouteIfNeeded()
                self.syncActiveConversationTrustChangeIfNeeded()
                self.updateDeviceRecoveryBanner()
                self.updateNavigationBar()
                self.pushThemeAndInsets()
                self.observeAppModelDevices()
            }
        }
    }

    private func syncActiveConversationTrustChangeIfNeeded() {
        guard model.trustRevision != lastConversationTrustRevision else { return }
        lastConversationTrustRevision = model.trustRevision
        guard case .conversation(let deviceID, _) = currentDestination,
              let conv = conversationModel,
              let dev = model.devices.first(where: { $0.id == deviceID }),
              model.isDeviceAccessible(dev)
        else { return }
        // User just confirmed standard-mode fallback or completed re-pairing while viewing a conversation:
        // immediately clear stale error and reconnect the conversation watch stream.
        conv.errorBanner = nil
        conv.reconnectIfNeeded(force: true)
    }

    private func syncActiveDeviceRouteIfNeeded() {
        switch currentDestination {
        case .conversation(let deviceID, let sessionID):
            let device = model.devices.first(where: { $0.id == deviceID })
            let routeKey = "\(deviceID):\(sessionID)"
            let isShared: Bool? = device?.isShared
            let ownerName: String? = isShared == true ? device?.ownerDisplayName : nil
            guard routeKey != lastSyncedChatRouteKey
                || isShared != lastSyncedChatRouteIsShared
                || ownerName != lastSyncedChatRouteOwnerName
            else { return }
            lastSyncedChatRouteKey = routeKey
            lastSyncedChatRouteIsShared = isShared
            lastSyncedChatRouteOwnerName = ownerName
            let isEncrypted = device?.modeHint == "encrypted"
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
            return
        case .device(let deviceID):
            let device = model.devices.first(where: { $0.id == deviceID })
            let isEncrypted = device?.modeHint == "encrypted"
            let paired: Bool? = isEncrypted ? model.isDevicePaired(deviceID) : nil
            let trustRev = model.trustRevision
            let lanRev = model.lanRevision
            guard device != lastSyncedDeviceRouteRecord
                || paired != lastSyncedDeviceRoutePaired
                || trustRev != lastSyncedDeviceRouteTrustRevision
                || lanRev != lastSyncedDeviceRouteLanRevision
            else { return }
            lastSyncedDeviceRouteRecord = device
            lastSyncedDeviceRoutePaired = paired
            lastSyncedDeviceRouteTrustRevision = trustRev
            lastSyncedDeviceRouteLanRevision = lanRev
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
        case .orches:
            let devicesSnapshot = model.devices
            let trustRev = model.trustRevision
            let lanRev = model.lanRevision
            guard devicesSnapshot != lastSyncedOrchesDevices
                || trustRev != lastSyncedOrchesTrustRevision
                || lanRev != lastSyncedOrchesLanRevision
            else { return }
            lastSyncedOrchesDevices = devicesSnapshot
            lastSyncedOrchesTrustRevision = trustRev
            lastSyncedOrchesLanRevision = lanRev
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "orches",
                userID: model.currentUser?.id,
                devices: encodedDevicesJSON(),
                pairedDeviceIDs: pairedDeviceIDsForBridge()
            )))
        default:
            return
        }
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

    private func updateTopScrollEdgeMode() {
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

    private var showsDeviceTerminalExtraKeys: Bool {
        if case .device = currentDestination {
            return terminalBridge.hasActiveTerminals
        }
        return false
    }

    private func updateDeviceTerminalExtraKeys() {
        let show = showsDeviceTerminalExtraKeys
        if show && deviceExtraKeysHost == nil {
            let bar = TerminalExtraKeysBar(
                ctrlLatched: Binding(
                    get: { [weak self] in self?.deviceCtrlLatched ?? false },
                    set: { [weak self] in self?.deviceCtrlLatched = $0 }
                ),
                onKey: { [weak self] key, ctrl in
                    self?.webHost.send(.termKey(key: key, ctrl: ctrl, alt: false, shift: false))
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
            deviceExtraKeysHost = host
        }
        deviceExtraKeysHost?.view.isHidden = !show
        if let hostView = deviceExtraKeysHost?.view {
            view.bringSubviewToFront(hostView)
        }
        pushThemeAndInsets()
    }

    // MARK: - Conversation Native Chrome Mount / Teardown

    private func mountConversationChrome(deviceID: String, sessionID: String) {
        teardownConversationChrome()
        conversationPresentation.showsModelSheet = false

        let conv = ConversationModel(deviceID: deviceID, sessionID: sessionID, appModel: model, webHost: webHost)
        conv.onSessionTitleChanged = { [weak self] _ in
            self?.updateNavigationBar()
        }
        conv.onNotice = { [weak self] message, tone in
            self?.overlays.presentToast(message: message, tone: tone)
        }
        conv.onOpenContinuedSession = { [weak self] newSessionID in
            guard let self else { return }
            self.model.destination = .conversation(deviceID: deviceID, sessionID: newSessionID)
            self.configure(for: self.model.destination)
        }
        conv.onLiveActivityRelevantChange = { [weak self] in
            self?.model.syncLiveActivity()
        }
        self.conversationModel = conv
        self.model.observedConversation = conv

        let fallbackAgentID = model.mergedSessions.first {
            $0.deviceID == deviceID && $0.sessionID == sessionID
        }?.agent ?? ""
        let overlay = ConversationChromeOverlay(
            conversation: conv,
            appModel: model,
            presentation: conversationPresentation,
            webHost: webHost,
            editor: editorController,
            fallbackAgentID: fallbackAgentID,
            onSend: { [weak self] delivery in
                self?.triggerSend(delivery: delivery)
            },
            onStop: { [weak conv] in
                guard let conv else { return }
                Task { await conv.interrupt() }
            },
            onScrollToBottom: { [weak self] in
                guard let self else { return }
                // Halt any residual upward fling deceleration so smooth scroll-to-bottom starts cleanly from rest.
                if let sv = self.webView?.scrollView, sv.isDecelerating || sv.isDragging {
                    sv.setContentOffset(sv.contentOffset, animated: false)
                }
                self.webHost.scrollToBottom(forSend: false)
            },
            onOpenURL: { [weak self] url in
                self?.overlays.presentSafari(urlString: url.absoluteString)
            },
            onOpenSlot: { [weak self] slotID in
                self?.presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    initialTab: "subagent",
                    path: nil,
                    slotID: slotID,
                    terminalID: nil
                ))
            },
            onRegionsChanged: { [weak self] regions, metrics in
                guard let self else { return }
                if self.chromeLayer.regions != regions {
                    self.chromeLayer.regions = regions
                }
                if self.bottomBarMetrics != metrics {
                    self.bottomBarMetrics = metrics
                    self.observeBottomBarBaselinesIfNeeded()
                    if !self.isKeyboardAnimating {
                        self.scheduleCoalescedBarInsetSync()
                    }
                }
            }
        )

        let host = UIHostingController(rootView: overlay)
        host.safeAreaRegions = []
        host.view.backgroundColor = .clear
        host.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(host)
        chromeLayer.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: chromeLayer.topAnchor),
            host.view.leadingAnchor.constraint(equalTo: chromeLayer.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: chromeLayer.trailingAnchor),
            host.view.bottomAnchor.constraint(equalTo: chromeLayer.bottomAnchor),
        ])
        host.didMove(toParent: self)
        chromeHosting = host
        chromeLayer.isHidden = false
        view.bringSubviewToFront(chromeLayer)

        teardownDeviceRecoveryBanner()
        let bannerOverlay = ConversationBannerOverlay(
            conversation: conv,
            appModel: model,
            onRegionsChanged: { [weak self] regions in
                guard let self else { return }
                if self.bannerLayer.regions != regions {
                    self.bannerLayer.regions = regions
                }
            }
        )
        let bannerHost = UIHostingController(rootView: bannerOverlay)
        bannerHost.safeAreaRegions = []
        bannerHost.sizingOptions = [.intrinsicContentSize]
        bannerHost.view.backgroundColor = .clear
        bannerHost.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(bannerHost)
        bannerLayer.addSubview(bannerHost.view)
        NSLayoutConstraint.activate([
            bannerHost.view.topAnchor.constraint(equalTo: bannerLayer.topAnchor),
            bannerHost.view.leadingAnchor.constraint(equalTo: bannerLayer.leadingAnchor),
            bannerHost.view.trailingAnchor.constraint(equalTo: bannerLayer.trailingAnchor),
            bannerHost.view.bottomAnchor.constraint(equalTo: bannerLayer.bottomAnchor),
        ])
        bannerHost.didMove(toParent: self)
        bannerHosting = bannerHost
        bannerLayer.isHidden = false
        view.bringSubviewToFront(bannerLayer)

        conv.start()
        observeConversationChanges(conv)

        #if DEBUG
        if !didPresentDebugPanel, let tab = ProcessInfo.processInfo.environment["AA_DEBUG_OPEN_PANEL"], !tab.isEmpty {
            didPresentDebugPanel = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
                guard let self else { return }
                self.presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    initialTab: tab == "1" ? "files" : tab,
                    path: nil,
                    slotID: nil,
                    terminalID: nil
                ))
            }
        }
        #endif
    }

    private func observeConversationChanges(_ conv: ConversationModel) {
        let lastEpoch = model.connectivityEpoch
        withObservationTracking {
            _ = conv.session?.title
            _ = conv.session?.status
            _ = conv.session?.agent.id
            _ = conv.session?.selections
            _ = conv.interactions.count
            _ = conv.errorBanner
            _ = model.connectivityEpoch
            _ = model.mergedSessions
        } onChange: { [weak self, weak conv] in
            DispatchQueue.main.async {
                guard let self, let conv, self.conversationModel === conv else { return }
                if self.model.connectivityEpoch != lastEpoch {
                    conv.reconnectIfNeeded()
                }
                self.updateNavigationBar()
                self.observeConversationChanges(conv)
            }
        }
    }

    private func teardownDeviceRecoveryBanner() {
        if let host = deviceRecoveryBannerHosting {
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
            deviceRecoveryBannerHosting = nil
        }
        deviceRecoveryBannerDeviceID = nil
        if bannerHosting == nil {
            bannerLayer.regions = []
            bannerLayer.isHidden = true
        }
    }

    private func updateDeviceRecoveryBanner() {
        guard case .device(let deviceID) = currentDestination,
              let dev = model.devices.first(where: { $0.id == deviceID }),
              (model.isLanDevice(dev.id)
                || model.isDeviceDowngraded(dev)
                || (dev.modeHint == "encrypted" && !model.isDevicePaired(dev.id)))
        else {
            teardownDeviceRecoveryBanner()
            return
        }
        if deviceRecoveryBannerHosting != nil && deviceRecoveryBannerDeviceID == deviceID {
            bannerLayer.isHidden = false
            view.bringSubviewToFront(bannerLayer)
            return
        }
        teardownDeviceRecoveryBanner()
        let overlay = DeviceRecoveryBannerOverlay(
            appModel: model,
            deviceID: deviceID,
            onRegionsChanged: { [weak self] regions in
                guard let self else { return }
                if self.bannerLayer.regions != regions {
                    self.bannerLayer.regions = regions
                    self.scheduleInsetOnlySync(delayNanoseconds: 60_000_000)
                }
            }
        )
        let host = UIHostingController(rootView: overlay)
        host.safeAreaRegions = []
        host.sizingOptions = [.intrinsicContentSize]
        host.view.backgroundColor = .clear
        host.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(host)
        bannerLayer.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: bannerLayer.topAnchor),
            host.view.leadingAnchor.constraint(equalTo: bannerLayer.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: bannerLayer.trailingAnchor),
            host.view.bottomAnchor.constraint(equalTo: bannerLayer.bottomAnchor),
        ])
        host.didMove(toParent: self)
        deviceRecoveryBannerHosting = host
        deviceRecoveryBannerDeviceID = deviceID
        bannerLayer.isHidden = false
        view.bringSubviewToFront(bannerLayer)
        scheduleInsetOnlySync(delayNanoseconds: 60_000_000)
    }

    private func teardownConversationChrome() {
        if model.observedConversation === conversationModel {
            model.observedConversation = nil
        }
        conversationModel?.stopWatching()
        conversationModel = nil
        if let host = chromeHosting {
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
            chromeHosting = nil
        }
        chromeLayer.regions = []
        chromeLayer.isHidden = true
        if let bannerHost = bannerHosting {
            bannerHost.willMove(toParent: nil)
            bannerHost.view.removeFromSuperview()
            bannerHost.removeFromParent()
            bannerHosting = nil
        }
        if deviceRecoveryBannerHosting == nil {
            bannerLayer.regions = []
            bannerLayer.isHidden = true
        }
        bottomBarMetrics = nil
        barInsetSyncTask?.cancel()
        barInsetSyncTask = nil
        keyboardAnimatingWatchdogTask?.cancel()
        keyboardAnimatingWatchdogTask = nil
        currentKeyboardOverlap = 0
        isKeyboardAnimating = false
        pendingSendCollapseForecast = false
        webHost.resetDynamicBottomInset()
    }

    private func triggerSend(delivery: String) {
        guard let conv = conversationModel, conv.draft.canAttemptSend else { return }
        Task { [weak self, weak conv] in
            guard let self, let conv else { return }
            let pendingAttachments = conv.draft.attachments
            let keyboardWasVisible = self.currentKeyboardOverlap > 0.5 || self.isKeyboardAnimating
            self.pendingSendCollapseForecast = true
            self.webHost.beginSendFollowToBottom(durationSeconds: 2.2)
            guard let committed = await self.editorController.committedSegmentsForSend() else {
                self.pendingSendCollapseForecast = false
                self.webHost.cancelSendFollowToBottom()
                return
            }
            self.pendingSendCollapseForecast = false
            guard ComposerMentions.hasComposerContent(committed) || !pendingAttachments.isEmpty else {
                self.webHost.cancelSendFollowToBottom()
                return
            }

            // Optimistically clear draft & textView right on frame 0 so the composer collapses smoothly
            // into its 1-row resting pill IN LOCKSTEP with the falling keyboard instead of waiting for RPC.
            // (`conv.send` restores the exact draft automatically if upload or RPC fails.)
            conv.draft.clear()
            self.editorController.clearEditorTextImmediately()
            UIImpactFeedbackGenerator(style: .light).impactOccurred()

            if !keyboardWasVisible && !self.isKeyboardAnimating {
                self.barInsetSyncTask?.cancel()
                self.barInsetSyncTask = nil
                let targetDynamic = self.computeConversationDynamicBottomInset(
                    keyboardOverlap: self.currentKeyboardOverlap,
                    expectExpandedComposer: false
                )
                let directSmooth = self.webHost.isWithinDirectSmoothScrollRange
                if directSmooth {
                    self.webHost.applyDynamicBottomInset(
                        targetDynamic,
                        duration: 0.25,
                        curveOptions: .curveEaseOut,
                        allowOffsetFollow: true,
                        forceScrollToBottom: true,
                        onSettled: { [weak self] in
                            self?.webHost.handoffSendFollowToJSIfActive()
                        }
                    )
                } else {
                    self.webHost.applyDynamicBottomInset(
                        targetDynamic,
                        duration: 0.25,
                        curveOptions: .curveEaseOut,
                        allowOffsetFollow: true,
                        forceScrollToBottom: false
                    )
                    self.webHost.scrollToBottom(forSend: true)
                }
            } else if !self.webHost.isWithinDirectSmoothScrollRange {
                self.webHost.scrollToBottom(forSend: true)
            }

            let succeeded = await conv.send(
                committedSegments: committed,
                preclearedAttachments: pendingAttachments,
                delivery: delivery
            )
            if succeeded {
                self.webHost.extendSendFollowToBottomIfActive(durationSeconds: 1.6)
            } else {
                self.webHost.cancelSendFollowToBottom()
            }
        }
    }

    // MARK: - Native Liquid Glass Navigation Bar (`LeadingTitleView` + Lucide `AppSymbolImage`)

    private func syncRightBarItems(_ desired: [UIBarButtonItem]?, on navItem: UINavigationItem) {
        let current = navItem.rightBarButtonItems ?? []
        let target = desired ?? []
        if current.count == target.count && zip(current, target).allSatisfy({ $0 === $1 }) {
            return
        }
        navItem.rightBarButtonItems = desired
    }

    private func syncTitleView(_ desired: UIView?, on navItem: UINavigationItem) {
        guard navItem.titleView !== desired else { return }
        navItem.titleView = desired
    }

    private func updateNavigationBar() {
        guard isViewLoaded else { return }
        // Keep the exact same Lucide `sidebar.left` icon across phone, foldable, and iPad.
        let toggleImage = AppSymbolImage.named("sidebar.left", pointSize: 22)
        if sidebarToggleBarItem.image !== toggleImage {
            sidebarToggleBarItem.image = toggleImage
        }
        // Keep all vertical-bar buttons visible in place when the compact drawer is open,
        // redirecting taps (including menu buttons) to dismiss the drawer instead of firing page actions.
        let interceptForDrawer = isCompactDrawerObscuringDetail && hasVerticalBar

        switch currentDestination {
        case .newSession:
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            // When the native sidebar is visibly tiled right beside New Session, avoid duplicating
            // the `Agents Anywhere` wordmark and account avatar that already sit in the sidebar.
            syncTitleView(isPrimaryTiled ? nil : wordmarkTitleView, on: navigationItem)
            syncRightBarItems(isPrimaryTiled ? nil : [homeAccountBarItem], on: navigationItem)

        case .conversation(let deviceID, let sessionID):
            syncTitleView(leadingTitleView, on: navigationItem)

            let device = model.devices.first { $0.id == deviceID }
            let summary = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }
            let resolvedTitle = SessionTitles.conversationTitle(
                live: conversationModel?.session?.title,
                summary: summary?.title
            )
            let nextTitle = (resolvedTitle?.isEmpty == false) ? resolvedTitle! : "对话"
            if headerModel.title != nextTitle { headerModel.title = nextTitle }

            let agentID = conversationModel?.session?.agent.id ?? summary?.agent ?? ""
            let agentDisplay = agentID.isEmpty
                ? nil
                : SessionAgentIcon.displayName(for: agentID, fallback: conversationModel?.session?.agent.title)
            let nextSubtitle = [agentDisplay, device?.name]
                .compactMap { $0 }
                .filter { !$0.isEmpty }
                .joined(separator: " · ")
            if headerModel.subtitle != nextSubtitle { headerModel.subtitle = nextSubtitle }

            let normalizedAgentID = agentID.isEmpty ? nil : agentID
            if !headerModel.showsIdentityMark { headerModel.showsIdentityMark = true }
            if headerModel.agentID != normalizedAgentID { headerModel.agentID = normalizedAgentID }
            if headerModel.agentName != agentDisplay { headerModel.agentName = agentDisplay }
            if headerModel.deviceID != deviceID { headerModel.deviceID = deviceID }
            if headerModel.deviceName != device?.name { headerModel.deviceName = device?.name }
            if headerModel.deviceColor != device?.color { headerModel.deviceColor = device?.color }

            let deviceOnline = (device?.presence == "online")
            let nextStatus: ChatHeaderStatus?
            if !deviceOnline && device != nil {
                nextStatus = .deviceOffline
            } else if conversationModel?.isWaitingInteraction == true {
                nextStatus = .waitingForResponse
            } else if conversationModel?.isStreaming == true {
                nextStatus = .working
            } else if conversationModel?.session?.status == "error" {
                nextStatus = .failed(conversationModel?.errorBanner ?? "执行出错")
            } else {
                nextStatus = nil
            }
            if headerModel.status != nextStatus { headerModel.status = nextStatus }

            syncMenuBarItem(
                conversationMenuBarItem,
                menu: conversationContextMenu,
                image: AppSymbolImage.named("ellipsis", pointSize: 20),
                interceptToDismissDrawer: interceptForDrawer
            )
            syncRightBarItems([conversationMenuBarItem, conversationPanelBarItem], on: navigationItem)

        case .device(let deviceID):
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            syncTitleView(nil, on: navigationItem)

            let device = model.devices.first { $0.id == deviceID }
            let canCreateSession = device.map { $0.presence == "online" && model.isDeviceAccessible($0) } ?? true
            deviceNewSessionBarItem.isEnabled = interceptForDrawer ? true : canCreateSession

            syncRightBarItems([deviceSettingsBarItem, deviceNewSessionBarItem], on: navigationItem)

        case .drive:
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            syncTitleView(nil, on: navigationItem)

            let newFolderAction = dynamicActions.first { $0.id == "drive.new_folder" }
            let uploadAction = dynamicActions.first { $0.id == "drive.upload" }
            driveNewFolderBarItem.isEnabled = interceptForDrawer ? true : (newFolderAction.map { !($0.disabled ?? false) } ?? false)
            driveUploadBarItem.isEnabled = interceptForDrawer ? true : (uploadAction.map { !($0.disabled ?? false) } ?? false)
            syncMenuBarItem(
                driveUploadBarItem,
                menu: driveUploadContextMenu,
                image: AppSymbolImage.named("arrow.up.to.line", pointSize: 19),
                interceptToDismissDrawer: interceptForDrawer
            )

            syncRightBarItems([driveUploadBarItem, driveNewFolderBarItem], on: navigationItem)

        case .orches:
            syncTitleView(leadingTitleView, on: navigationItem)
            if headerModel.title != "Orches" { headerModel.title = "Orches" }
            headerModel.subtitle = nil
            headerModel.status = nil
            headerModel.showsIdentityMark = false
            syncRightBarItems(nil, on: navigationItem)
        }
    }

    private func syncMenuBarItem(
        _ item: UIBarButtonItem,
        menu: UIMenu,
        image: UIImage?,
        interceptToDismissDrawer: Bool
    ) {
        if interceptToDismissDrawer {
            if item.menu != nil || item.primaryAction == nil {
                item.menu = nil
                item.primaryAction = UIAction(title: "", image: image) { [weak self] _ in
                    self?.menuButtonPressed()
                }
            }
        } else {
            if item.menu !== menu || item.primaryAction != nil {
                item.primaryAction = nil
                item.image = image
                item.menu = menu
            }
        }
    }

    private func presentDriveDocumentPicker(targetFolder: String) {
        pendingDriveUploadFolder = targetFolder
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = self
        present(picker, animated: true)
    }

    private func presentDrivePhotoPicker(targetFolder: String) {
        pendingDriveUploadFolder = targetFolder
        var config = PHPickerConfiguration(photoLibrary: .shared())
        config.selectionLimit = 0
        config.filter = .any(of: [.images, .videos])
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = self
        present(picker, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard !urls.isEmpty else { return }
        let folder = pendingDriveUploadFolder
        var payloads: [(filename: String, mimeType: String?, data: Data)] = []
        for url in urls {
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            if let data = try? Data(contentsOf: url) {
                let mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
                payloads.append((url.lastPathComponent, mime, data))
            }
        }
        uploadDrivePayloads(payloads, toFolder: folder)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard !results.isEmpty else { return }
        let folder = pendingDriveUploadFolder
        Task { [weak self] in
            guard let self else { return }
            var payloads: [(filename: String, mimeType: String?, data: Data)] = []
            for (index, item) in results.enumerated() {
                let provider = item.itemProvider
                let targetType: UTType = provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
                    ? .movie
                    : .image
                if let loaded = await Self.loadItemProviderData(provider, type: targetType) {
                    let ext = loaded.ext ?? (targetType == .movie ? "mp4" : "jpg")
                    let base = provider.suggestedName ?? "media-\(Int(Date().timeIntervalSince1970))-\(index + 1)"
                    let filename = base.contains(".") ? base : "\(base).\(ext)"
                    payloads.append((filename, loaded.mimeType, loaded.data))
                }
            }
            self.uploadDrivePayloads(payloads, toFolder: folder)
        }
    }

    private static func loadItemProviderData(
        _ provider: NSItemProvider,
        type: UTType
    ) async -> (data: Data, mimeType: String?, ext: String?)? {
        await withCheckedContinuation { continuation in
            provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
                guard let url, let data = try? Data(contentsOf: url) else {
                    continuation.resume(returning: nil)
                    return
                }
                let ext = url.pathExtension.isEmpty ? type.preferredFilenameExtension : url.pathExtension
                let mime = UTType(filenameExtension: ext ?? "")?.preferredMIMEType ?? type.preferredMIMEType
                continuation.resume(returning: (data, mime, ext))
            }
        }
    }

    private func uploadDrivePayloads(
        _ payloads: [(filename: String, mimeType: String?, data: Data)],
        toFolder folder: String
    ) {
        guard !payloads.isEmpty else { return }
        overlays.presentToast(message: "正在上传 \(payloads.count) 个文件…", tone: "info")
        let uploader = AttachmentTransferService(auth: model.auth, tunnels: model.tunnels)
        Task { [weak self] in
            guard let self else { return }
            var succeeded = 0
            var lastError: String?
            for item in payloads {
                do {
                    _ = try await uploader.uploadToDriveFolder(
                        filename: item.filename,
                        mimeType: item.mimeType,
                        data: item.data,
                        folder: folder,
                        onUploadCreated: { [weak self] _ in
                            Task { @MainActor [weak self] in
                                self?.webHost.send(.chromeActionTrigger(actionID: "drive.transfers_refresh"))
                            }
                        }
                    )
                    succeeded += 1
                } catch {
                    lastError = error.localizedDescription
                }
            }
            if succeeded > 0 {
                self.webHost.send(.chromeActionTrigger(actionID: "drive.refresh"))
            } else {
                self.webHost.send(.chromeActionTrigger(actionID: "drive.transfers_refresh"))
            }
            if let lastError, succeeded == 0 {
                self.overlays.presentToast(message: "上传失败：\(lastError)", tone: "error")
            } else if let lastError {
                self.overlays.presentToast(message: "已上传 \(succeeded) 个文件，部分失败：\(lastError)", tone: "warning")
            } else {
                self.overlays.presentToast(message: "已上传 \(succeeded) 个文件", tone: "success")
            }
        }
    }

    private func makeDynamicBarButtonItems() -> [UIBarButtonItem]? {
        guard !dynamicActions.isEmpty else { return nil }
        return dynamicActions.reversed().map { action in
            let item = UIBarButtonItem(
                image: AppSymbolImage.named(action.symbol, pointSize: 20),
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

    /// Synced 1:1 with Web v3 `conversation-header.tsx` 3-section `...` menu.
    private func conversationMenuItems(deviceID: String, sessionID: String) -> [UIMenuElement] {
        let conv = conversationModel
        let isPinned = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }?.pinned ?? false
        let isRunning = (conv?.isStreaming == true) || (conv?.isWaitingInteraction == true)

        let renameAction = UIAction(
            title: "重命名",
            image: AppSymbolImage.named("pencil", pointSize: 18),
            attributes: (conv?.canRename ?? true) ? [] : .disabled
        ) { [weak self] _ in
            self?.promptRenameSession()
        }

        let pinAction = UIAction(
            title: isPinned ? "取消置顶" : "置顶",
            image: AppSymbolImage.named(isPinned ? "pin.slash" : "pin", pointSize: 18)
        ) { [weak self] _ in
            guard let self,
                  let item = self.model.mergedSessions.first(where: { $0.deviceID == deviceID && $0.sessionID == sessionID })
            else { return }
            Task { await self.model.toggleSessionPinned(item) }
        }

        let forkAction = UIAction(
            title: "分叉",
            image: AppSymbolImage.named("tuningfork", pointSize: 18),
            attributes: (conv?.canFork ?? false) ? [] : .disabled
        ) { [weak self] _ in
            guard let self, let conv = self.conversationModel else { return }
            Task {
                if let forked = await conv.forkSession() {
                    self.model.prependSession(forked, deviceID: deviceID, forkedFromSessionID: sessionID)
                    self.model.destination = .conversation(deviceID: deviceID, sessionID: forked.id)
                    self.configure(for: self.model.destination)
                }
            }
        }

        let canCompact = conv?.canCompact ?? false
        let compactAction = UIAction(
            title: canCompact ? "压缩上下文" : "此 Agent 不支持压缩上下文",
            image: AppSymbolImage.named("shrink", pointSize: 18),
            attributes: canCompact ? [] : .disabled
        ) { [weak self] _ in
            guard let conv = self?.conversationModel else { return }
            Task { await conv.compactContext() }
        }

        let canReload = conv?.canReload ?? false
        let reloadAction = UIAction(
            title: isRunning ? "停止会话后可重载" : "重载",
            image: AppSymbolImage.named("arrow.clockwise", pointSize: 18),
            attributes: canReload ? [] : .disabled
        ) { [weak self] _ in
            guard let conv = self?.conversationModel else { return }
            Task { await conv.reloadSession() }
        }

        let isLivePinned = model.liveActivity.isPinned(deviceID: deviceID, sessionID: sessionID)
        let liveActivityAction = UIAction(
            title: isLivePinned ? "取消固定灵动岛" : "固定到灵动岛",
            image: AppSymbolImage.named(isLivePinned ? "bell.slash" : "bell", pointSize: 18),
            attributes: model.liveActivitiesEnabled ? [] : .disabled
        ) { [weak self] _ in
            guard let self else { return }
            let device = self.model.devices.first(where: { $0.id == deviceID })
            let summary = self.model.mergedSessions.first(where: { $0.deviceID == deviceID && $0.sessionID == sessionID })
            self.model.liveActivity.togglePin(
                deviceID: deviceID,
                sessionID: sessionID,
                device: device,
                conversation: self.conversationModel,
                summary: summary,
                enabled: self.model.liveActivitiesEnabled,
                isLanDirect: self.model.isLanDirectOrLanOnly(deviceID)
            )
            let nowPinned = self.model.liveActivity.isPinned(deviceID: deviceID, sessionID: sessionID)
            if !nowPinned
                || self.conversationModel?.isStreaming == true
                || self.conversationModel?.isWaitingInteraction == true
                || summary?.hasPendingNonBlockingQuestion == true
            {
                self.model.syncLiveActivity()
            }
            self.overlays.presentToast(
                message: nowPinned ? "已固定到灵动岛" : "已取消固定灵动岛",
                tone: "info"
            )
        }

        let primaryGroup = UIMenu(options: .displayInline, children: [
            renameAction,
            pinAction,
            liveActivityAction,
            forkAction,
            compactAction,
            reloadAction,
        ])

        let detailsAction = UIAction(
            title: "详情",
            image: AppSymbolImage.named("info.circle", pointSize: 18)
        ) { [weak self] _ in
            self?.presentSessionDetails(deviceID: deviceID, sessionID: sessionID)
        }

        let copyIDAction = UIAction(
            title: "复制对话 ID",
            image: AppSymbolImage.named("doc.on.doc", pointSize: 18)
        ) { [weak self] _ in
            UIPasteboard.general.string = sessionID
            self?.overlays.presentToast(message: "已复制对话 ID", tone: "success")
        }

        let exportContextAction = UIAction(
            title: "导出上下文",
            image: AppSymbolImage.named("file.output", pointSize: 18)
        ) { [weak self] _ in
            self?.presentExportContextSheet(deviceID: deviceID, sessionID: sessionID)
        }

        let exportJSONAction = UIAction(
            title: "导出已加载的消息 (JSON)",
            image: AppSymbolImage.named("arrow.down.to.line", pointSize: 18)
        ) { [weak self] _ in
            self?.exportLoadedMessagesJSON()
        }

        let openDeviceAction = UIAction(
            title: "打开设备",
            image: AppSymbolImage.named("laptopcomputer", pointSize: 18)
        ) { [weak self] _ in
            guard let self else { return }
            self.model.destination = .device(deviceID: deviceID)
            self.configure(for: self.model.destination)
        }

        let infoGroup = UIMenu(options: .displayInline, children: [
            detailsAction,
            copyIDAction,
            exportContextAction,
            exportJSONAction,
            openDeviceAction,
        ])

        let summary = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }
        let isHidden = summary?.archived ?? conv?.session?.isArchived ?? false
        let device = model.devices.first { $0.id == deviceID }
        let canHide = device.map { $0.presence == "online" && model.isDeviceAccessible($0) } ?? true
        let hideAction = UIAction(
            title: isHidden ? "恢复显示" : "隐藏对话",
            image: AppSymbolImage.named(isHidden ? "eye" : "eye.slash", pointSize: 18),
            attributes: canHide ? [] : .disabled
        ) { [weak self] _ in
            self?.toggleHideCurrentSession(deviceID: deviceID, sessionID: sessionID, currentlyHidden: isHidden, wasPinned: isPinned)
        }

        let hideGroup = UIMenu(options: .displayInline, children: [hideAction])
        return [primaryGroup, infoGroup, hideGroup]
    }

    private func presentSessionDetails(deviceID: String, sessionID: String) {
        editorController.finishEditing()
        let deviceName = model.devices.first(where: { $0.id == deviceID })?.name ?? deviceID
        let sheet = SessionDetailsSheet(
            deviceID: deviceID,
            deviceName: deviceName,
            sessionID: sessionID,
            session: conversationModel?.session,
            onCopy: { [weak self] label, value in
                UIPasteboard.general.string = value
                self?.overlays.presentToast(message: "已复制\(label)", tone: "success")
            }
        )
        let host = UIHostingController(rootView: sheet)
        present(host, animated: true)
    }

    private func presentExportContextSheet(deviceID: String, sessionID: String) {
        model.recordTelemetryFeature(.exportContext)
        editorController.finishEditing()
        let sheet = ExportContextSheet(
            deviceID: deviceID,
            sessionID: sessionID,
            tunnels: model.tunnels,
            onCopyMarkdown: { [weak self] artifact in
                UIPasteboard.general.string = artifact.content
                self?.overlays.presentToast(message: "已复制上下文（约 \(artifact.estimatedTokens) tokens）", tone: "success")
            },
            onShareFile: { [weak self] artifact in
                self?.shareExportArtifact(artifact)
            },
            onHandoffNewSession: { [weak self] artifact in
                guard let self else { return }
                let cwd = self.conversationModel?.session?.cwd
                let data = Data(artifact.content.utf8)
                self.newSessionController.draft.attachments.append(
                    DraftAttachment(filename: artifact.fileName, mimeType: "text/markdown", data: data)
                )
                if self.newSessionController.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    self.newSessionController.draft.text = "请先阅读附件中的上下文摘要，然后继续推进这项工作。"
                }
                let next = MainDestination.newSession(deviceID: deviceID, agentID: nil, cwd: cwd)
                self.model.destination = next
                self.configure(for: next)
                self.overlays.presentToast(message: "已附加 \(artifact.fileName) 到新对话", tone: "success")
            }
        )
        let host = UIHostingController(rootView: sheet)
        present(host, animated: true)
    }

    private func exportLoadedMessagesJSON() {
        guard let artifact = SessionExportBuilder.buildPrettyJSON(
            snapshot: conversationModel?.latestRawSnapshot,
            session: conversationModel?.session
        ) else {
            overlays.presentToast(message: "暂无可导出的消息数据", tone: "warning")
            return
        }
        shareExportArtifact(artifact)
    }

    private func shareExportArtifact(_ artifact: SessionExportArtifact) {
        let tempURL = FileManager.default.temporaryDirectory.appendingPathComponent(artifact.fileName)
        do {
            try artifact.content.write(to: tempURL, atomically: true, encoding: .utf8)
            let activity = UIActivityViewController(activityItems: [tempURL], applicationActivities: nil)
            if let pop = activity.popoverPresentationController {
                pop.sourceItem = conversationMenuBarItem
            }
            present(activity, animated: true)
        } catch {
            overlays.presentToast(message: "导出文件失败：\(error.localizedDescription)", tone: "error")
        }
    }

    private func promptRenameSession() {
        let alert = UIAlertController(title: "重命名对话", message: nil, preferredStyle: .alert)
        alert.addTextField { field in
            field.text = self.conversationModel?.session?.title
            field.placeholder = "输入新标题"
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "保存", style: .default) { [weak self] _ in
            guard let title = alert.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !title.isEmpty,
                  let conv = self?.conversationModel
            else { return }
            Task { await conv.rename(title: title) }
        })
        present(alert, animated: true)
    }

    private func toggleHideCurrentSession(
        deviceID: String,
        sessionID: String,
        currentlyHidden: Bool,
        wasPinned: Bool
    ) {
        let nextHidden = !currentlyHidden
        Task { [weak self] in
            guard let self else { return }
            do {
                let restoredParent = try await self.model.setSessionHidden(
                    deviceID: deviceID,
                    sessionID: sessionID,
                    hidden: nextHidden,
                    unpin: nextHidden && wasPinned
                )
                if nextHidden {
                    let next = MainDestination.newSession(deviceID: deviceID)
                    self.model.destination = next
                    self.configure(for: next)
                    self.overlays.presentToast(
                        message: "已隐藏对话，可在设备设置中找回。",
                        tone: "success",
                        actionTitle: "撤销"
                    ) { [weak self] in
                        guard let self else { return }
                        Task {
                            do {
                                _ = try await self.model.setSessionHidden(
                                    deviceID: deviceID,
                                    sessionID: sessionID,
                                    hidden: false
                                )
                                if wasPinned {
                                    let client = try await self.model.tunnels.deviceClient(for: deviceID)
                                    _ = try? await client.setSessionPinned(sessionID: sessionID, pinned: true)
                                    await self.model.refreshDeviceSessionsDirect(deviceID: deviceID)
                                }
                                self.overlays.presentToast(message: "对话已恢复显示。", tone: "success")
                            } catch {
                                self.overlays.presentToast(message: error.localizedDescription, tone: "error")
                            }
                        }
                    }
                } else if let parent = restoredParent {
                    let projName = SidebarTree.formatProjectDisplayName(
                        cwd: parent.cwd,
                        customName: parent.name,
                        homeLabel: "主目录"
                    )
                    self.overlays.presentToast(
                        message: "已恢复显示，所属项目「\(projName)」已同步恢复。",
                        tone: "success"
                    )
                } else {
                    self.overlays.presentToast(message: "对话已恢复显示。", tone: "success")
                }
            } catch {
                self.overlays.presentToast(message: error.localizedDescription, tone: "error")
            }
        }
    }

    private func presentPanelSheet(_ request: PanelSheetRequest) {
        model.recordTelemetryPanelTab(request.initialTab)
        // Create the auxiliary panel WebView on demand and tear it down immediately on dismiss so we never
        // keep a second 3-process WebKit stack (WebContent + GPU + Networking, ~92 MiB) burning RAM/wakeups
        // in the background while the user is only chatting.
        let nav = ConversationPanelViewController.makeSheetController(
            model: model,
            request: request,
            warmHost: nil,
            onReturnWarmHost: nil
        )
        nav.modalPresentationStyle = .pageSheet
        let isRegularWidth = traitCollection.horizontalSizeClass == .regular
        let isCompactHeight = traitCollection.verticalSizeClass == .compact
        if isRegularWidth {
            nav.preferredContentSize = CGSize(width: 720, height: 760)
        }
        if let sheet = nav.sheetPresentationController {
            if isRegularWidth || isCompactHeight {
                sheet.detents = [.large()]
                sheet.selectedDetentIdentifier = .large
                sheet.prefersGrabberVisible = !isRegularWidth
                sheet.prefersEdgeAttachedInCompactHeight = true
                sheet.widthFollowsPreferredContentSizeWhenEdgeAttached = false
            } else {
                let savedDetent = UserDefaults.standard.string(forKey: Self.panelSheetDetentDefaultsKey)
                let initialDetent: UISheetPresentationController.Detent.Identifier =
                    (savedDetent == "large") ? .large : .medium
                sheet.detents = [.medium(), .large()]
                sheet.selectedDetentIdentifier = initialDetent
                sheet.prefersGrabberVisible = true
            }
            sheet.delegate = self
        }
        present(nav, animated: true)
    }

    func sheetPresentationControllerDidChangeSelectedDetentIdentifier(
        _ sheetPresentationController: UISheetPresentationController
    ) {
        guard traitCollection.horizontalSizeClass != .regular,
              traitCollection.verticalSizeClass != .compact
        else { return }
        let raw = (sheetPresentationController.selectedDetentIdentifier == .large) ? "large" : "medium"
        UserDefaults.standard.set(raw, forKey: Self.panelSheetDetentDefaultsKey)
    }

    private func menuButtonPressed() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        editorController.finishEditing()
        newSessionController.editor.finishEditing()
        onMenuTapped?()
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
    private func setWebViewCoveredByNativeCanvas(_ covered: Bool) {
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

    private func restingConversationBarHeight() -> CGFloat {
        CGFloat(barHeightModel.resolvedCollapsedComposerHeight)
    }

    private func observeBottomBarBaselinesIfNeeded() {
        guard case .conversation = currentDestination, let metrics = bottomBarMetrics else { return }
        let conv = conversationModel
        let hasUpperDockOrBlocking =
            metrics.hasBlockingInteraction ||
            !(conv?.interactions.isEmpty ?? true) ||
            !(conv?.queued.isEmpty ?? true)
        let isDraftEmptySingleLine =
            !(conv?.draft.hasVisualContent ?? false) &&
            (conv?.draft.attachments.isEmpty ?? true)
        let collapsedChanged = barHeightModel.observeRestingMeasurement(
            barHeight: Double(metrics.barFrame.height),
            composerHeight: metrics.composerHeight.map { Double($0) },
            keyboardOverlap: Double(currentKeyboardOverlap),
            composerExpanded: metrics.composerExpanded,
            isDraftEmptySingleLine: isDraftEmptySingleLine,
            hasUpperDockOrBlocking: hasUpperDockOrBlocking,
            hasBlockingInteraction: metrics.hasBlockingInteraction,
            blockingDockHeight: metrics.blockingDockHeight.map { Double($0) }
        )
        if collapsedChanged {
            scheduleInsetOnlySync(delayNanoseconds: 60_000_000)
        }
    }

    private func computeConversationDynamicBottomInset(
        keyboardOverlap: CGFloat,
        expectExpandedComposer: Bool? = nil
    ) -> CGFloat {
        guard case .conversation = currentDestination else { return 0 }
        observeBottomBarBaselinesIfNeeded()
        let conv = conversationModel
        let metrics = bottomBarMetrics
        let measuredHasBlocking = metrics?.hasBlockingInteraction ?? false
        let hasBlocking = (conv?.hasBlockingInteraction ?? false) || measuredHasBlocking
        let hasUpperDockOrBlocking =
            hasBlocking ||
            !(conv?.interactions.isEmpty ?? true) ||
            !(conv?.queued.isEmpty ?? true)
        let dynamic = barHeightModel.computeDynamicBottomInset(
            safeBottom: Double(view.safeAreaInsets.bottom),
            keyboardOverlap: Double(keyboardOverlap),
            measuredBarHeight: metrics.map { Double($0.barFrame.height) },
            measuredComposerHeight: metrics?.composerHeight.map { Double($0) },
            measuredComposerExpanded: metrics?.composerExpanded ?? (conv?.draft.isExpanded ?? false),
            hasUpperDockOrBlocking: hasUpperDockOrBlocking,
            hasBlockingInteraction: hasBlocking,
            expectExpandedComposer: expectExpandedComposer,
            measuredHasBlockingInteraction: measuredHasBlocking,
            measuredBlockingDockHeight: metrics?.blockingDockHeight.map { Double($0) }
        )
        return CGFloat(dynamic)
    }

    /// Coalesces composer / dock height updates by a brief window (~40ms) so focus/blur composer morphs
    /// never fire a premature `.curveEaseOut` scroll animation 1ms before `keyboardWillChangeFrame`
    /// arrives with the real UIKit keyboard curve.
    private func scheduleCoalescedBarInsetSync() {
        barInsetSyncTask?.cancel()
        guard case .conversation = currentDestination, !isKeyboardAnimating else { return }
        barInsetSyncTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(40))
            guard let self, !Task.isCancelled, !self.isKeyboardAnimating else { return }
            self.barInsetSyncTask = nil
            self.syncConversationDynamicBottomInset(
                duration: 0.18,
                curveOptions: .curveEaseOut,
                allowOffsetFollow: true
            )
        }
    }

    private func handleKeyboardWillChangeFrame(endFrameScreen: CGRect?, duration: Double, curveRaw: Int) {
        barInsetSyncTask?.cancel()
        barInsetSyncTask = nil
        keyboardAnimatingWatchdogTask?.cancel()
        keyboardAnimatingWatchdogTask = nil

        guard let endFrameScreen else {
            isKeyboardAnimating = true
            insetSyncTask?.cancel()
            return
        }

        let endFrameInWindow = view.window?.convert(endFrameScreen, from: nil) ?? endFrameScreen
        let endFrameInView = view.convert(endFrameInWindow, from: nil)
        // Only treat docked bottom keyboards as lifting the conversation (ignore iPad floating/undocked keyboard).
        let isDocked = endFrameInView.maxY >= view.bounds.maxY - 2 && endFrameInView.width >= view.bounds.width * 0.7
        let overlap = isDocked ? max(0, view.bounds.maxY - endFrameInView.minY) : 0
        currentKeyboardOverlap = overlap

        guard case .conversation = currentDestination else {
            isKeyboardAnimating = duration > 0
            insetSyncTask?.cancel()
            return
        }

        let animating = duration > 0
        let isKeyboardSpring = curveRaw == 7
        isKeyboardAnimating = animating
        if animating {
            webHost.beginKeyboardTransition()
        } else {
            webHost.endKeyboardTransitionFlagOnly()
        }
        insetSyncTask?.cancel()

        if animating {
            let watchdogDelayMs = DynamicBottomInsetScrollPlanner.recommendedKeyboardWatchdogMs(
                duration: duration,
                isKeyboardSpring: isKeyboardSpring
            )
            keyboardAnimatingWatchdogTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(watchdogDelayMs))
                guard let self, !Task.isCancelled, self.isKeyboardAnimating else { return }
                self.handleKeyboardDidChangeFrame()
            }
        }

        let conv = conversationModel
        let hasDraftContent = !pendingSendCollapseForecast && (
            (conv?.draft.hasVisualContent ?? false) ||
            !(conv?.draft.attachments.isEmpty ?? true)
        )
        let expectExpanded = overlap > 0 || hasDraftContent
        let forceScrollToBottom = (overlap <= 0.5)
            && (pendingSendCollapseForecast || webHost.isFollowingSendToBottom)
            && webHost.isWithinDirectSmoothScrollRange
        let targetDynamic = computeConversationDynamicBottomInset(
            keyboardOverlap: overlap,
            expectExpandedComposer: expectExpanded
        )
        let curveOptions = UIView.AnimationOptions(rawValue: UInt(curveRaw) << 16)
        webHost.applyDynamicBottomInset(
            targetDynamic,
            duration: duration,
            curveOptions: curveOptions,
            allowOffsetFollow: true,
            forceScrollToBottom: forceScrollToBottom,
            isKeyboardSpring: isKeyboardSpring
        )
    }

    private func handleKeyboardDidChangeFrame() {
        keyboardAnimatingWatchdogTask?.cancel()
        keyboardAnimatingWatchdogTask = nil
        barInsetSyncTask?.cancel()
        barInsetSyncTask = nil
        isKeyboardAnimating = false
        guard case .conversation = currentDestination else {
            webHost.refreshEndButtonAfterKeyboardTransition()
            scheduleInsetOnlySync(delayNanoseconds: 40_000_000)
            return
        }
        // Reconcile any residual difference between predicted and actual settled bar height.
        // When a residual animation is needed, run `refreshEndButtonAfterKeyboardTransition()` inside
        // its completion callback so it never races or cancels the reconciliation on the same frame.
        let settledDynamic = computeConversationDynamicBottomInset(keyboardOverlap: currentKeyboardOverlap)
        if abs(settledDynamic - webHost.dynamicBottomInset) >= 2 {
            let forceBottom = webHost.isFollowingSendToBottom && webHost.isWithinDirectSmoothScrollRange
            webHost.applyDynamicBottomInset(
                settledDynamic,
                duration: 0.14,
                curveOptions: .curveEaseOut,
                allowOffsetFollow: true,
                forceScrollToBottom: forceBottom,
                onSettled: { [weak self] in
                    self?.webHost.refreshEndButtonAfterKeyboardTransition()
                }
            )
        } else {
            webHost.refreshEndButtonAfterKeyboardTransition()
        }
    }

    private func syncConversationDynamicBottomInset(
        duration: TimeInterval,
        curveOptions: UIView.AnimationOptions,
        allowOffsetFollow: Bool
    ) {
        guard case .conversation = currentDestination else { return }
        let targetDynamic = computeConversationDynamicBottomInset(keyboardOverlap: currentKeyboardOverlap)
        webHost.applyDynamicBottomInset(
            targetDynamic,
            duration: duration,
            curveOptions: curveOptions,
            allowOffsetFollow: allowOffsetFollow
        )
    }

    private func currentInsets() -> BridgeInsets {
        var extraTop: CGFloat = 0
        if case .device(let deviceID) = currentDestination,
           deviceRecoveryBannerHosting != nil,
           model.isLanDevice(deviceID) {
            let measured = bannerLayer.regions.map(\.maxY).max() ?? 0
            extraTop = measured > 10 ? (measured + 4) : 56
        }
        let top = Double((view.safeAreaInsets.top + extraTop).rounded())
        let bottom: Double
        if case .conversation = currentDestination {
            // Keep CSS `--aa-inset-bottom` fixed at the resting collapsed bottom bar height.
            // All dynamic keyboard & expanded-composer/dock lift rides natively on `WKWebView.scrollView.contentInset.bottom`
            // so keyboard open/close & interactive swipe-to-dismiss stay 120Hz spring-locked with zero post-dismiss snap.
            bottom = Double((view.safeAreaInsets.bottom + restingConversationBarHeight()).rounded())
        } else if showsDeviceTerminalExtraKeys {
            bottom = Double((view.safeAreaInsets.bottom + 54.0).rounded())
        } else {
            bottom = Double(view.safeAreaInsets.bottom.rounded())
        }
        // `webViewportVC.view` is already pinned horizontally to `view.safeAreaLayoutGuide` so WebView content
        // centers cleanly inside the visible detail column (clearing both iPadOS 26 floating sidebar insets and
        // iPhone Landscape Dynamic Island safe areas without double-insetting `mx-auto` containers).
        return BridgeInsets(
            top: top,
            bottom: bottom,
            left: 0,
            right: 0
        )
    }

    /// Debounces bottom-bar inset updates into `WKWebView` during keyboard / Liquid Glass composer animations
    /// so we never stall the 120Hz animation with per-frame `callAsyncJavaScript` + React reflows.
    private func scheduleInsetOnlySync(delayNanoseconds: UInt64 = 360_000_000) {
        insetSyncTask?.cancel()
        guard !isKeyboardAnimating else { return }
        insetSyncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delayNanoseconds)
            guard !Task.isCancelled, let self, self.isViewLoaded, !self.isKeyboardAnimating else { return }
            let insets = self.currentInsets()
            if let prev = self.lastSyncedInsets,
               abs(prev.top - insets.top) < 1,
               abs(prev.bottom - insets.bottom) < 1,
               abs(prev.left - insets.left) < 1,
               abs(prev.right - insets.right) < 1 {
                return
            }
            self.lastSyncedInsets = insets
            let scheme = self.traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
            let fontMultiplier: Double = {
                if case .conversation = self.currentDestination {
                    return self.model.chatFontSize.scaleMultiplier
                }
                return 1.0
            }()
            let scale = NativeWebViewHost.bodyAnchoredWebFontScale(
                for: self.traitCollection,
                multiplier: fontMultiplier
            )
            let theme = BridgeTheme(
                scheme: scheme,
                insets: insets,
                fontScale: scale,
                reduceMotion: UIAccessibility.isReduceMotionEnabled,
                highContrast: UIAccessibility.isDarkerSystemColorsEnabled
            )
            if self.lastPushedTheme != theme {
                self.lastPushedTheme = theme
                self.webHost.send(.chromeTheme(theme))
            }
        }
    }

    private func pushThemeAndInsets(force: Bool = false, deferBottomInset: Bool = false) {
        guard isViewLoaded else { return }
        let liveInsets = currentInsets()
        let effectiveInsets: BridgeInsets
        let bottomChanged: Bool
        if deferBottomInset, !force, let prev = lastPushedTheme {
            bottomChanged = abs(prev.insets.bottom - liveInsets.bottom) >= 1
            effectiveInsets = BridgeInsets(
                top: liveInsets.top,
                bottom: prev.insets.bottom,
                left: liveInsets.left,
                right: liveInsets.right
            )
        } else {
            insetSyncTask?.cancel()
            lastSyncedInsets = liveInsets
            effectiveInsets = liveInsets
            bottomChanged = false
        }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let fontMultiplier: Double = {
            if case .conversation = currentDestination {
                return model.chatFontSize.scaleMultiplier
            }
            return 1.0
        }()
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(
            for: traitCollection,
            multiplier: fontMultiplier
        )
        let theme = BridgeTheme(
            scheme: scheme,
            insets: effectiveInsets,
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )
        if force || lastPushedTheme != theme {
            lastPushedTheme = theme
            lastSyncedInsets = effectiveInsets
            webHost.send(.chromeTheme(theme))
        }
        if bottomChanged {
            scheduleInsetOnlySync()
        }
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        if force || lastPushedLocale != lang {
            lastPushedLocale = lang
            webHost.send(.chromeLocale(lang))
        }
        let prefs = model.chromePrefsPayload()
        if force || lastPushedPrefs != prefs {
            lastPushedPrefs = prefs
            webHost.send(.chromePrefs(prefs))
        }
        let windowSafeTop = view.window?.safeAreaInsets.top ?? view.safeAreaInsets.top
        let safeTopPx = Int(max(0, windowSafeTop.rounded()))
        if webHost.isReady && safeTopPx != lastSyncedSafeTop {
            lastSyncedSafeTop = safeTopPx
            webHost.updateSafeTopCSSVariable(Double(safeTopPx))
        }
    }

    // MARK: - `aa.native/3` Bridge Dispatch

    private func activeConversationCwd() -> String? {
        if let live = conversationModel?.session?.cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !live.isEmpty {
            return live
        }
        if case .conversation(let deviceID, let sessionID) = currentDestination,
           let merged = model.mergedSessions.first(where: { $0.deviceID == deviceID && $0.id == sessionID }),
           !merged.cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return merged.cwd
        }
        return nil
    }

    private func bindBridge() {
        webHost.deviceFileLoader = NativeOverlayCoordinator.makeDeviceFileLoader(
            tunnels: model.tunnels,
            cwdProvider: { [weak self] in self?.activeConversationCwd() }
        )

        webHost.onReady = { [weak self] in
            guard let self else { return }
            self.lastSyncedSafeTop = -1
            if case .newSession = self.currentDestination {
                self.webView?.alpha = 1
                self.setWebViewCoveredByNativeCanvas(true)
            } else {
                UIView.animate(withDuration: 0.14) {
                    self.webView?.alpha = 1
                }
            }
            self.pushThemeAndInsets(force: true)
            self.seedWebViewSubscriptionUsageCacheIfNeeded()
            self.conversationModel?.replaySnapshotToWebView()
        }

        webHost.onProcessTerminated = { [weak self] in
            self?.model.recordTelemetryClientError(module: .webview, errorCode: "webview_crash")
            self?.conversationModel?.replaySnapshotToWebView()
        }

        webHost.onMessage = { [weak self] msg in
            self?.handleWebMessage(msg)
        }

        model.onChromePrefsChanged = { [weak self] prefs in
            self?.lastPushedPrefs = prefs
            self?.webHost.send(.chromePrefs(prefs))
        }

        model.onPresentToast = { [weak self] message, tone, actionTitle, onAction in
            self?.overlays.presentToast(message: message, tone: tone, actionTitle: actionTitle, onAction: onAction)
        }
    }

    private func handleWebMessage(_ message: WebToNativeMessage) {
        switch message {
        case .ready:
            break

        case .scrollState(let atBottom, _):
            if conversationModel?.isAtBottom != atBottom {
                conversationModel?.isAtBottom = atBottom
            }

        case .haptic(let kind):
            overlays.triggerHaptic(kind)

        case .copy(let text):
            UIPasteboard.general.string = text
            overlays.triggerHaptic("success")

        case .chromeActions(let title, let subtitle, let actions):
            self.dynamicTitle = title
            self.dynamicSubtitle = subtitle
            self.dynamicActions = actions
            self.updateNavigationBar()

        case .chromeModal(let open):
            self.isChromeModalOpen = open
            self.updateTopScrollEdgeMode()

        case .chromeGestureLock:
            break

        case .aapLoadOlder(_, _, let beforeSeq, let epoch):
            guard let conv = conversationModel else { return }
            Task { await conv.loadOlder(beforeTurnSeq: beforeSeq, requestedEpoch: epoch) }

        case .aapInteract(_, _, let interactionID, let actionID, let input):
            guard let conv = conversationModel else { return }
            Task { await conv.interact(interactionID: interactionID, actionID: actionID, input: input) }

        case .aapOpenSlot(let deviceID, let sessionID, let slotID):
            presentPanelSheet(PanelSheetRequest(
                deviceID: deviceID,
                sessionID: sessionID,
                initialTab: "subagent",
                path: nil,
                slotID: slotID,
                terminalID: nil
            ))

        case .navOpenFile(let deviceID, let path, _):
            let resolvedPath = SidebarTree.resolveDevicePath(path, cwd: activeConversationCwd())
            if NativeOverlayCoordinator.shouldUseQuickLook(path: resolvedPath) {
                overlays.downloadAndPresentQuickLook(deviceID: deviceID, path: resolvedPath)
            } else {
                presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: conversationModel?.sessionID,
                    initialTab: "file",
                    path: resolvedPath,
                    slotID: nil,
                    terminalID: nil
                ))
            }

        case .navDownloadFile(let deviceID, let path, let filename):
            let resolvedPath = SidebarTree.resolveDevicePath(path, cwd: activeConversationCwd())
            overlays.downloadAndShareFile(
                deviceID: deviceID,
                path: resolvedPath,
                suggestedFilename: filename
            )

        case .navOpenPanel(let tab, let path, let slotID, let terminalID):
            if let deviceID = activeDeviceID() {
                let resolvedPath = path.map { SidebarTree.resolveDevicePath($0, cwd: activeConversationCwd()) }
                presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: conversationModel?.sessionID,
                    initialTab: tab,
                    path: resolvedPath,
                    slotID: slotID,
                    terminalID: terminalID
                ))
            }

        case .navOpenPreview(let urlString):
            model.recordTelemetryFeature(.portPreview)
            overlays.presentSafari(urlString: urlString)

        case .navOpenLink(let urlString):
            overlays.presentSafari(urlString: urlString)

        case .navOpenDrive(let refOrPath):
            if model.isLanOnlyMode {
                overlays.presentToast(message: "云盘需要登录云端账号后使用。", tone: "info")
                return
            }
            model.destination = .drive(path: refOrPath)
            configure(for: model.destination)

        case .navOpenSession(let deviceID, let sessionID):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            Task { await model.markSessionRead(deviceID: deviceID, sessionID: sessionID) }
            model.destination = .conversation(deviceID: deviceID, sessionID: sessionID)
            configure(for: model.destination)

        case .navOpenNewSession(let deviceID, let agentID, let cwd):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            model.destination = .newSession(deviceID: deviceID, agentID: agentID, cwd: cwd)
            configure(for: model.destination)

        case .navOpenDeviceSettings(let deviceID, let sectionRaw):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            let parsedSection = DeviceSettingsSection.fromBridgeSection(sectionRaw) ?? .general
            model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: parsedSection)

        case .navPairDevice(let deviceID):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let dev = model.devices.first(where: { $0.id == deviceID }) {
                model.pairingDeviceTarget = dev
            }

        case .navExportContext(let deviceID, let sessionID):
            guard case .conversation(let activeDeviceID, let activeSessionID) = model.destination,
                  activeDeviceID == deviceID,
                  activeSessionID == sessionID,
                  presentedViewController == nil
            else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            presentExportContextSheet(deviceID: deviceID, sessionID: sessionID)

        case .navOpenRoute(let kind, let deviceID, let tab, let section, let slug, _):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            switch kind {
            case "device":
                guard let deviceID, !deviceID.isEmpty else { return }
                if let parsedSection = DeviceSettingsSection.fromBridgeSection(section) {
                    model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: parsedSection)
                    return
                }
                if let validTab = AppModel.validatedDeviceTab(tab) {
                    model.pendingDeviceTab = (deviceID: deviceID, tab: validTab)
                }
                model.destination = .device(deviceID: deviceID)
                configure(for: model.destination)
            case "orches":
                model.destination = .orches
                configure(for: model.destination)
            case "settings":
                model.pendingSettingsSection = section
                model.showingSettings = true
            case "help":
                let url = model.helpCenterURL(slug: slug)
                overlays.presentSafari(urlString: url.absoluteString)
            default:
                break
            }

        case .uiConfirm(let reqID, let title, let msg, let confirmLabel, let cancelLabel, let destructive, let anchor):
            overlays.presentConfirm(
                reqID: reqID,
                title: title,
                message: msg,
                confirmLabel: confirmLabel,
                cancelLabel: cancelLabel,
                destructive: destructive,
                anchor: anchor,
                host: webHost
            )

        case .uiMenu(let reqID, let title, let options, let anchor):
            overlays.presentMenu(reqID: reqID, title: title, options: options, anchor: anchor, host: webHost)

        case .uiPrompt(let reqID, let title, let msg, let placeholder, let initialValue, let confirmLabel):
            overlays.presentPrompt(
                reqID: reqID,
                title: title,
                message: msg,
                placeholder: placeholder,
                initialValue: initialValue,
                confirmLabel: confirmLabel,
                host: webHost
            )

        case .uiToast(let message, let tone):
            overlays.presentToast(message: message, tone: tone)

        case .uiImageViewer(let title, let dataBase64, let path, let deviceID):
            let resolvedPath = path.map { SidebarTree.resolveDevicePath($0, cwd: activeConversationCwd()) }
            overlays.presentImageViewer(
                title: title,
                dataBase64: dataBase64,
                deviceID: deviceID ?? activeDeviceID(),
                path: resolvedPath
            )

        case .rpcUnary(let reqID, let deviceID, let service, let method, let payload):
            handleRPCUnary(reqID: reqID, deviceID: deviceID, service: service, method: method, payload: payload)

        case .rpcStreamOpen(let streamID, let deviceID, let service, let method, let payload):
            handleRPCStreamOpen(streamID: streamID, deviceID: deviceID, service: service, method: method, payload: payload)

        case .rpcStreamCancel(let streamID):
            activeStreams.removeValue(forKey: streamID)?.cancel()

        case .httpRequest(let reqID, let method, let path, let headers, let bodyBase64):
            overlays.forwardHTTPRequest(
                reqID: reqID,
                method: method,
                path: path,
                headers: headers,
                bodyBase64: bodyBase64,
                host: webHost
            )

        case .termRaw(let type, let raw):
            terminalBridge.handle(
                type: type,
                raw: raw,
                defaultDeviceID: activeDeviceID(),
                tunnels: model.tunnels,
                send: { [weak self] msg in self?.webHost.send(msg) }
            )

        case .unknown:
            break
        }
    }

    private func activeDeviceID() -> String? {
        switch currentDestination {
        case .conversation(let d, _), .device(let d): return d
        case .newSession(let d, _, _): return d
        case .drive, .orches: return nil
        }
    }

    // MARK: - Whitelisted Transport Proxy (`rpc.*`)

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
                syncSubscriptionUsageStoreFromBridgeRPC(
                    deviceID: deviceID,
                    service: service,
                    method: method,
                    payload: payload,
                    result: result
                )
                if service == "aa.v3.Device" && method == "lan_set_peer_relay" {
                    Task { @MainActor in
                        await self.model.refreshCloudRelayedPeers(hostDeviceID: deviceID)
                    }
                }
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: true, data: result, errorCode: nil, errorMessage: nil))
            } catch {
                let mapped = BridgeErrorMapper.wireError(for: error)
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: mapped.code, errorMessage: mapped.message))
            }
        }
    }

    private func seedWebViewSubscriptionUsageCacheIfNeeded() {
        guard let webView,
              let seedJSON = model.subscriptionUsageStore.webLocalStorageSeedJSON()
        else { return }
        webView.callAsyncJavaScript(
            "try { if (p && !window.localStorage.getItem('aa-v3.subscription-usage-cache')) { window.localStorage.setItem('aa-v3.subscription-usage-cache', p); } } catch (_) {}",
            arguments: ["p": seedJSON],
            in: nil,
            in: .page,
            completionHandler: nil
        )
    }

    private func syncSubscriptionUsageStoreFromBridgeRPC(
        deviceID: String,
        service: String,
        method: String,
        payload: JSONValue,
        result: JSONValue
    ) {
        guard service == "aa.v3.Agents" else { return }
        if method == "subscription_usage",
           let agentID = payload["agent_id"]?.stringValue,
           let data = try? result.jsonData(),
           let decoded = try? JSONDecoder().decode(SubscriptionUsageResponse.self, from: data) {
            model.recordAgentUsageSupport(deviceID: deviceID, agentID: agentID, supported: decoded.supported)
            model.subscriptionUsageStore.ingestExternalResponse(
                deviceID: deviceID,
                agentID: agentID,
                response: decoded
            )
        } else if (method == "switch_provider" || method == "apply_agent_config" || method == "restore_agent_config" || method == "sign_out"),
                  let agentID = payload["agent_id"]?.stringValue {
            model.subscriptionUsageStore.invalidate(deviceID: deviceID, agentID: agentID)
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
            } catch {
                let classified = await model.tunnels.classifyStreamError(deviceID: deviceID, error: error)
                let mapped = BridgeErrorMapper.wireError(for: classified)
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: mapped.code, errorMessage: mapped.message))
            }
            activeStreams.removeValue(forKey: streamID)
        }
    }
}

private struct DeviceRecoveryBannerOverlay: View {
    @Bindable var appModel: AppModel
    let deviceID: String
    let onRegionsChanged: ([CGRect]) -> Void

    @Environment(\.colorScheme) private var colorScheme

    private var device: ListDevicesResponseDeviceRecord? {
        appModel.devices.first(where: { $0.id == deviceID })
    }

    private var connectionKind: DeviceConnectionKind {
        appModel.deviceConnectionKind(deviceID)
    }

    private var isDowngraded: Bool {
        device.map { appModel.isDeviceDowngraded($0) } ?? false
    }

    private var isUnpairedEncrypted: Bool {
        guard let dev = device, !connectionKind.isLan else { return false }
        return dev.modeHint == "encrypted" && !appModel.isDevicePaired(dev.id)
    }

    private var deviceColor: Color {
        DevicePalette.resolve(deviceID: deviceID, customColorID: device?.color).color(for: colorScheme)
    }

    var body: some View {
        ZStack {
            switch connectionKind {
            case .lanDirect(let record, let status, let isOnline):
                if !isOnline {
                    HStack(spacing: 8) {
                        Image(systemName: "wifi.slash")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(Color.secondary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("本地直连 · 当前离线")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            if let ep = status.activeEndpoint ?? record.lastGoodEndpoint {
                                Text("上次连接 \(ep)")
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                        }
                        Spacer(minLength: 4)
                        Button("重试") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            Task { await appModel.refreshLanDirectDevice(deviceID: deviceID) }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                        .buttonStyle(.plain)
                        Button("断开") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            appModel.deviceSettingsTarget = DeviceSettingsRequest(
                                deviceID: deviceID,
                                initialSection: .general
                            )
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 16)
                }

            case .lanRelayed(let meta, let isHostOnline):
                let peerOnline = isHostOnline && (meta.status == "online")
                if !peerOnline {
                    HStack(spacing: 8) {
                        Image(systemName: meta.viaCloud ? "point.3.connected.trianglepath.dotted" : "wifi.slash")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(isHostOnline ? Color.secondary : Color.orange)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("经由「\(meta.relayHostName)」中转连接")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                            Text(!isHostOnline ? "中转主机当前离线" : "目标设备当前离线")
                                .font(.caption2)
                                .foregroundStyle(isHostOnline ? Color.secondary : Color.orange)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                        if meta.viaCloud {
                            Button("本地直连设置") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                appModel.deviceSettingsTarget = DeviceSettingsRequest(
                                    deviceID: meta.relayHostDeviceID,
                                    initialSection: .lan
                                )
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .buttonStyle(.plain)
                        } else {
                            Button("链路详情") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                appModel.deviceSettingsTarget = DeviceSettingsRequest(
                                    deviceID: deviceID,
                                    initialSection: .lanRelay
                                )
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 16)
                }

            case .cloud:
                if isDowngraded {
                    HStack(spacing: 8) {
                        AppSymbol("exclamationmark.shield", size: 15)
                            .foregroundStyle(.orange)
                        Text("已切回标准保护并拦截")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Button("以标准保护重新连接") {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            appModel.requestNormalModeFallbackPrompt(deviceID: deviceID)
                        }
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.orange)
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 18)
                } else if isUnpairedEncrypted, let dev = device {
                    HStack(spacing: 8) {
                        AppSymbol("lock", size: 14)
                            .foregroundStyle(.secondary)
                        Text("端到端加密设备未配对")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if dev.presence == "online" {
                            Button("核对安全码并连接") {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                appModel.pairingDeviceTarget = dev
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.primary)
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .chromeRegion("device_recovery_banner")
                    .padding(.top, 8)
                    .padding(.horizontal, 18)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .coordinateSpace(.named(ChromeRegion.space))
        .onPreferenceChange(ChromeRegion.Key.self) { map in
            onRegionsChanged(Array(map.values))
        }
    }
}

private struct NewSessionTopWordmarkView: View {
    var body: some View {
        AAWordmark(fontSize: 24)
            .foregroundStyle(.primary)
            .padding(.leading, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityAddTraits(.isHeader)
            .accessibilityLabel("Agents Anywhere")
    }
}

private struct HomeAccountAvatarView: View {
    @Bindable var model: AppModel
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        if model.isLanOnlyMode {
            AppSymbol("gearshape", size: 17)
                .foregroundStyle(AppTheme.primaryText(colorScheme))
                .frame(width: 32, height: 32)
        } else {
            AccountAvatarView(
                displayName: model.currentUser?.label ?? "?",
                avatarURL: model.currentUserAvatarURL,
                size: 32
            )
        }
    }
}
