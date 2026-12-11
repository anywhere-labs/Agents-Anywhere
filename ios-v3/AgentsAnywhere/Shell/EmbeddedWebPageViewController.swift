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
    private var activeStreams: [String: Task<Void, Never>] = [:]
    private let terminalBridge = TerminalStreamBridge()
    private var deviceExtraKeysHost: UIHostingController<TerminalExtraKeysBar>?
    private var deviceCtrlLatched = false
    private lazy var overlays = NativeOverlayCoordinator(presenter: self, model: model)

    private let headerModel = NavigationHeaderModel()
    private var titleHost: UIHostingController<PageLeadingTitleView>!
    private var leadingTitleView: LeadingTitleView!

    // Top scroll-edge pocket control:
    // - `.conversation` shows `UINavigationController.navigationBar` (`safeAreaInsets.top == statusBar + navBar`)
    //   and binds `webView.scrollView` (`topEdgeEffect.style = .soft`) so the two-line conversation title + buttons
    //   receive the full `0 .. 106pt` native `.soft` scroll-edge blur.
    // - Non-conversation pages (`.newSession`, `.device`, `.drive`) hide `UINavigationController.navigationBar`
    //   (keeping `safeAreaInsets.top == window.safeAreaInsets.top`, i.e. Status Bar / Dynamic Island ONLY, so
    //   `webView.scrollView.topEdgeEffect` `.soft` blurs strictly `0 .. 62pt` and 0pt below!) and host the exact
    //   same native Liquid Glass `UIBarButtonItem`s in a standalone `PassthroughNavigationBar` (`floatingNavBar`,
    //   whose scroll-edge interaction has `scrollView == nil` so `y = 62 .. 106pt` stays 100% unblurred).
    private let floatingNavBar = PassthroughNavigationBar()
    private let floatingNavItem = UINavigationItem()
    private let webViewportVC = UIViewController()

    // Pre-warmed auxiliary `NativeWebViewHost` while a Conversation is active so tapping the top-right panel button
    // opens `ConversationPanelSheet` instantaneously with zero white boot delay, releasing automatically when leaving
    // `.conversation` or on memory warning / backgrounding.
    private var warmPanelHost: NativeWebViewHost?
    private let warmPanelStagingView = UIView(frame: CGRect(x: 0, y: 0, width: 390, height: 640))
    nonisolated(unsafe) private var lifecycleObservers: [any NSObjectProtocol] = []

    // Native main-card New Session canvas (overlays hidden persistent WKWebView)
    private lazy var newSessionController = NewSessionController(appModel: model)
    private var newSessionHosting: UIHostingController<NewSessionView>?

    // Conversation-specific native chrome layer (sibling above WKWebView)
    private var conversationModel: ConversationModel?
    private let editorController = ComposerEditorController()
    private let chromeLayer = ChromeLayerView()
    private var chromeHosting: UIHostingController<ConversationChromeOverlay>?
    private var bottomBarFrame: CGRect?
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

        // Hidden 0-alpha staging container (kept `isHidden = false` so WebKit does not throttle pre-warm boot).
        warmPanelStagingView.alpha = 0
        warmPanelStagingView.isUserInteractionEnabled = false
        warmPanelStagingView.accessibilityElementsHidden = true
        view.addSubview(warmPanelStagingView)

        addChild(webViewportVC)
        webViewportVC.view.backgroundColor = .clear
        webViewportVC.view.frame = view.bounds
        webViewportVC.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(webViewportVC.view)
        webViewportVC.didMove(toParent: self)

        titleHost = UIHostingController(rootView: PageLeadingTitleView(header: headerModel))
        titleHost.sizingOptions = [.intrinsicContentSize]
        titleHost.view.backgroundColor = .clear
        leadingTitleView = LeadingTitleView(content: titleHost.view)
        navigationItem.titleView = nil
        navigationItem.largeTitleDisplayMode = .never

        let menuItem = UIBarButtonItem(
            image: AppSymbolImage.named("sidebar.left", pointSize: 22),
            primaryAction: UIAction { [weak self] _ in
                self?.menuButtonPressed()
            }
        )
        menuItem.accessibilityLabel = "侧边栏"
        navigationItem.leftBarButtonItems = [menuItem]

        let floatingMenuItem = UIBarButtonItem(
            image: AppSymbolImage.named("sidebar.left", pointSize: 22),
            primaryAction: UIAction { [weak self] _ in
                self?.menuButtonPressed()
            }
        )
        floatingMenuItem.accessibilityLabel = "侧边栏"
        floatingNavItem.leftBarButtonItems = [floatingMenuItem]

        let clearBarAppearance = UINavigationBarAppearance()
        clearBarAppearance.configureWithTransparentBackground()
        floatingNavBar.standardAppearance = clearBarAppearance
        floatingNavBar.scrollEdgeAppearance = clearBarAppearance
        floatingNavBar.compactAppearance = clearBarAppearance
        floatingNavBar.compactScrollEdgeAppearance = clearBarAppearance
        floatingNavBar.isTranslucent = true
        floatingNavBar.tintColor = .label
        floatingNavBar.items = [floatingNavItem]
        floatingNavBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(floatingNavBar)
        NSLayoutConstraint.activate([
            floatingNavBar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
            floatingNavBar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            floatingNavBar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])

        setupChromeLayer()
        terminalBridge.onActiveTerminalsChanged = { [weak self] _ in
            self?.updateDeviceTerminalExtraKeys()
        }
        bindBridge()
        observeAppModelDevices()

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.webView?.underPageBackgroundColor = .systemBackground
            self.pushThemeAndInsets()
        }

        let nc = NotificationCenter.default
        lifecycleObservers = [
            nc.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.releaseWarmPanelHost() }
            },
            nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.releaseWarmPanelHost() }
            },
        ]
    }

    private func observeAppModelDevices() {
        withObservationTracking {
            _ = model.devices
            _ = model.devicesLoaded
        } onChange: { [weak self] in
            DispatchQueue.main.async {
                guard let self else { return }
                self.updateNavigationBar()
                self.observeAppModelDevices()
            }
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

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        view.bringSubviewToFront(floatingNavBar)
        pushThemeAndInsets()
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        pushThemeAndInsets()
    }

    private func updateTopScrollEdgeMode() {
        switch currentDestination {
        case .conversation:
            floatingNavBar.isHidden = true
            navigationController?.setNavigationBarHidden(false, animated: false)
            if let sv = webView?.scrollView {
                sv.topEdgeEffect.style = .soft
                sv.topEdgeEffect.isHidden = false
                setContentScrollView(sv, for: .top)
            }
        case .device, .drive:
            setContentScrollView(nil, for: .top)
            navigationController?.setNavigationBarHidden(true, animated: false)
            floatingNavBar.isHidden = false
            view.bringSubviewToFront(floatingNavBar)
            if let sv = webView?.scrollView {
                sv.topEdgeEffect.style = .soft
                sv.topEdgeEffect.isHidden = false
            }
        case .newSession:
            setContentScrollView(nil, for: .top)
            navigationController?.setNavigationBarHidden(true, animated: false)
            floatingNavBar.isHidden = false
            view.bringSubviewToFront(floatingNavBar)
            if let sv = webView?.scrollView {
                sv.topEdgeEffect.isHidden = true
            }
        }
    }

    private func setupChromeLayer() {
        chromeLayer.translatesAutoresizingMaskIntoConstraints = false
        chromeLayer.backgroundColor = .clear
        chromeLayer.isHidden = true
        view.addSubview(chromeLayer)
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            chromeLayer.topAnchor.constraint(equalTo: guide.topAnchor),
            chromeLayer.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
            chromeLayer.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
            chromeLayer.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor),
        ])
    }

    func configure(for destination: MainDestination) {
        let destinationChanged = (currentDestination != destination)
        self.currentDestination = destination

        if destinationChanged {
            self.dynamicTitle = nil
            self.dynamicSubtitle = nil
            self.dynamicActions = []
            self.terminalBridge.detachAll()
            for task in activeStreams.values { task.cancel() }
            activeStreams.removeAll()
        }

        switch destination {
        case .newSession(let deviceID, let agentID, let cwd):
            releaseWarmPanelHost()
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
            warmPanelWebViewIfNeeded(deviceID: deviceID, sessionID: sessionID)
            let device = model.devices.first(where: { $0.id == deviceID })
            let isEncrypted = device?.modeHint == "encrypted"
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "chat",
                deviceID: deviceID,
                sessionID: sessionID,
                encrypted: isEncrypted,
                paired: isEncrypted ? model.isDevicePaired(deviceID) : nil,
                me: model.currentUser?.label
            )))

        case .device(let deviceID):
            releaseWarmPanelHost()
            teardownConversationChrome()
            showNewSessionCanvas(false)
            setWebViewCoveredByNativeCanvas(false)
            let device = model.devices.first(where: { $0.id == deviceID })
            let isEncrypted = device?.modeHint == "encrypted"
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "device",
                deviceID: deviceID,
                encrypted: isEncrypted,
                paired: isEncrypted ? model.isDevicePaired(deviceID) : nil
            )))

        case .drive(let path):
            releaseWarmPanelHost()
            teardownConversationChrome()
            showNewSessionCanvas(false)
            setWebViewCoveredByNativeCanvas(false)
            webHost.send(.chromeRoute(BridgeRoute(kind: "drive", path: path)))
        }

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
        case .conversation, .device, .drive:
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

        let conv = ConversationModel(deviceID: deviceID, sessionID: sessionID, appModel: model, webHost: webHost)
        conv.onSessionTitleChanged = { [weak self] _ in
            self?.updateNavigationBar()
        }
        self.conversationModel = conv

        let overlay = ConversationChromeOverlay(
            conversation: conv,
            appModel: model,
            webHost: webHost,
            editor: editorController,
            onSend: { [weak self] delivery in
                self?.triggerSend(delivery: delivery)
            },
            onStop: { [weak conv] in
                guard let conv else { return }
                Task { await conv.interrupt() }
            },
            onScrollToBottom: { [weak self] in
                self?.webHost.send(.scroll(to: "bottom"))
            },
            onOpenURL: { [weak self] url in
                self?.overlays.presentSafari(urlString: url.absoluteString)
            },
            onRegionsChanged: { [weak self] regions, barFrame in
                guard let self else { return }
                self.chromeLayer.regions = regions
                if self.bottomBarFrame != barFrame {
                    self.bottomBarFrame = barFrame
                    self.pushThemeAndInsets()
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
        withObservationTracking {
            _ = conv.session?.title
            _ = conv.session?.status
            _ = conv.interactions.count
            _ = conv.errorBanner
        } onChange: { [weak self, weak conv] in
            DispatchQueue.main.async {
                guard let self, let conv, self.conversationModel === conv else { return }
                self.updateNavigationBar()
                self.observeConversationChanges(conv)
            }
        }
    }

    private func teardownConversationChrome() {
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
        bottomBarFrame = nil
    }

    private func triggerSend(delivery: String) {
        guard let conv = conversationModel else { return }
        Task { [weak self, weak conv] in
            guard let self, let conv else { return }
            guard let committed = await self.editorController.committedTextForSend() else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            await conv.send(committedText: committed, delivery: delivery)
        }
    }

    // MARK: - Native Liquid Glass Navigation Bar (`LeadingTitleView` + Lucide `AppSymbolImage`)

    private func updateNavigationBar() {
        switch currentDestination {
        case .newSession:
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            navigationItem.titleView = nil

            let browseItem = UIBarButtonItem(
                image: AppSymbolImage.named("folder", pointSize: 19),
                primaryAction: UIAction(title: "浏览文件") { [weak self] _ in
                    self?.newSessionController.showsDirectoryBrowser = true
                }
            )
            browseItem.isEnabled = newSessionController.selectedDevice.map { model.isDeviceAccessible($0) } ?? false
            browseItem.accessibilityLabel = "浏览工作目录"

            let targetMenu = UIBarButtonItem(
                image: AppSymbolImage.named("ellipsis", pointSize: 20),
                menu: UIMenu(children: [
                    UIDeferredMenuElement.uncached { [weak self] completion in
                        completion(self?.newSessionMenuItems() ?? [])
                    }
                ])
            )
            targetMenu.accessibilityLabel = "新对话选项"
            navigationItem.rightBarButtonItems = nil
            floatingNavItem.rightBarButtonItems = [targetMenu, browseItem]

        case .conversation(let deviceID, let sessionID):
            floatingNavItem.rightBarButtonItems = nil
            navigationItem.titleView = leadingTitleView
            let device = model.devices.first { $0.id == deviceID }
            let summary = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }
            let rawTitle = conversationModel?.session?.title ?? summary?.title ?? ""
            headerModel.title = rawTitle.isEmpty ? "会话" : rawTitle

            let agentID = conversationModel?.session?.agent.id ?? summary?.agent ?? ""
            let agentDisplay = agentID.isEmpty
                ? nil
                : SessionAgentIcon.displayName(for: agentID, fallback: conversationModel?.session?.agent.title)
            headerModel.subtitle = [agentDisplay, device?.name].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")

            let deviceOnline = (device?.presence == "online")
            if !deviceOnline && device != nil {
                headerModel.status = .deviceOffline
            } else if !(conversationModel?.interactions.isEmpty ?? true) || conversationModel?.session?.status == "waiting_interaction" {
                headerModel.status = .waitingForResponse
            } else if conversationModel?.isStreaming == true {
                headerModel.status = .working
            } else if conversationModel?.session?.status == "error" {
                headerModel.status = .failed(conversationModel?.errorBanner ?? "执行出错")
            } else {
                headerModel.status = nil
            }

            let panelButton = UIBarButtonItem(
                image: AppSymbolImage.named("sidebar.right", pointSize: 19),
                primaryAction: UIAction(title: "工作区面板") { [weak self] _ in
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    self?.presentPanelSheet(PanelSheetRequest(
                        deviceID: deviceID,
                        sessionID: sessionID,
                        initialTab: "files",
                        path: nil,
                        slotID: nil,
                        terminalID: nil
                    ))
                }
            )
            panelButton.accessibilityLabel = "工作区面板"

            let menuButton = UIBarButtonItem(
                image: AppSymbolImage.named("ellipsis", pointSize: 20),
                menu: UIMenu(children: [
                    UIDeferredMenuElement.uncached { [weak self] completion in
                        completion(self?.conversationMenuItems(deviceID: deviceID, sessionID: sessionID) ?? [])
                    }
                ])
            )
            menuButton.accessibilityLabel = "会话菜单"
            navigationItem.rightBarButtonItems = [menuButton, panelButton]

        case .device(let deviceID):
            // Web renders the Device `<PageHeader>` (inline-renameable device name, online/offline status,
            // E2EE lock badge, and 6 tabs); native renders the top-left `[☰]` button and the top-right
            // icon-only `[+  ⚙️]` Liquid Glass button group.
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            navigationItem.titleView = nil

            let device = model.devices.first { $0.id == deviceID }
            let canCreateSession = device.map { $0.presence == "online" && model.isDeviceAccessible($0) } ?? true

            let newSessionItem = UIBarButtonItem(
                image: AppSymbolImage.named("plus", pointSize: 20),
                primaryAction: UIAction(title: "新对话") { [weak self] _ in
                    guard let self else { return }
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    self.model.destination = .newSession(deviceID: deviceID)
                    self.configure(for: self.model.destination)
                }
            )
            newSessionItem.isEnabled = canCreateSession
            newSessionItem.accessibilityLabel = "新对话"

            let settingsItem = UIBarButtonItem(
                image: AppSymbolImage.named("slider.horizontal.2", pointSize: 19),
                primaryAction: UIAction(title: "设备设置") { [weak self] _ in
                    guard let self else { return }
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    self.model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: .general)
                }
            )
            settingsItem.accessibilityLabel = "设备设置"
            navigationItem.rightBarButtonItems = nil
            floatingNavItem.rightBarButtonItems = [settingsItem, newSessionItem]

        case .drive(let initialPath):
            // Web renders the Drive `<PageHeader>` (title, description, quota bar, and breadcrumbs/files),
            // while native provides top-left `[☰]` and top-right icon-only `[新建文件夹  上传]` Liquid Glass group.
            headerModel.title = ""
            headerModel.subtitle = nil
            headerModel.status = nil
            navigationItem.titleView = nil

            let newFolderAction = dynamicActions.first { $0.id == "drive.new_folder" }
            let uploadAction = dynamicActions.first { $0.id == "drive.upload" }
            let canCreateFolder = newFolderAction.map { !($0.disabled ?? false) } ?? false
            let canUpload = uploadAction.map { !($0.disabled ?? false) } ?? false

            let newFolderItem = UIBarButtonItem(
                image: AppSymbolImage.named("folder.badge.plus", pointSize: 19),
                primaryAction: UIAction(title: "新建文件夹") { [weak self] _ in
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    self?.webHost.send(.chromeActionTrigger(actionID: "drive.new_folder"))
                }
            )
            newFolderItem.isEnabled = canCreateFolder
            newFolderItem.accessibilityLabel = "新建文件夹"

            let targetFolder = dynamicSubtitle ?? initialPath ?? "/"
            let uploadItem = UIBarButtonItem(
                image: AppSymbolImage.named("arrow.up.to.line", pointSize: 19),
                menu: makeDriveUploadMenu(targetFolder: targetFolder)
            )
            uploadItem.isEnabled = canUpload
            uploadItem.accessibilityLabel = "上传"

            navigationItem.rightBarButtonItems = nil
            floatingNavItem.rightBarButtonItems = [uploadItem, newFolderItem]
        }
    }

    private func makeDriveUploadMenu(targetFolder: String) -> UIMenu {
        UIMenu(children: [
            UIAction(
                title: "选择文件",
                image: AppSymbolImage.named("folder", pointSize: 18)
            ) { [weak self] _ in
                self?.presentDriveDocumentPicker(targetFolder: targetFolder)
            },
            UIAction(
                title: "从相册选择",
                image: AppSymbolImage.named("photo.on.rectangle", pointSize: 18)
            ) { [weak self] _ in
                self?.presentDrivePhotoPicker(targetFolder: targetFolder)
            },
        ])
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
                        folder: folder
                    )
                    succeeded += 1
                } catch {
                    lastError = error.localizedDescription
                }
            }
            if succeeded > 0 {
                self.webHost.send(.chromeActionTrigger(actionID: "drive.refresh"))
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

    private func newSessionMenuItems() -> [UIMenuElement] {
        var items: [UIMenuElement] = [
            UIAction(title: "选择设备和 Agent", image: AppSymbolImage.named("sparkles", pointSize: 18)) { [weak self] _ in
                self?.newSessionController.showsTargetSheet = true
            },
            UIAction(title: "选择工作目录", image: AppSymbolImage.named("folder", pointSize: 18)) { [weak self] _ in
                self?.newSessionController.showsWorkspaceSheet = true
            },
        ]
        if let device = newSessionController.selectedDevice {
            items.append(UIMenu(options: .displayInline, children: [
                UIAction(title: "打开设备管理页", image: AppSymbolImage.named("desktopcomputer", pointSize: 18)) { [weak self] _ in
                    guard let self else { return }
                    self.model.destination = .device(deviceID: device.id)
                    self.configure(for: self.model.destination)
                },
                UIAction(title: "复制设备 ID", image: AppSymbolImage.named("doc.on.doc", pointSize: 18)) { [weak self] _ in
                    UIPasteboard.general.string = device.id
                    self?.overlays.presentToast(message: "已复制设备 ID", tone: "success")
                },
            ]))
        }
        return items
    }

    private func conversationMenuItems(deviceID: String, sessionID: String) -> [UIMenuElement] {
        let isPinned = model.mergedSessions.first { $0.deviceID == deviceID && $0.sessionID == sessionID }?.pinned ?? false
        var items: [UIMenuElement] = [
            UIAction(
                title: isPinned ? "取消置顶" : "置顶会话",
                image: AppSymbolImage.named(isPinned ? "pin.slash" : "pin", pointSize: 18)
            ) { [weak self] _ in
                guard let self,
                      let item = self.model.mergedSessions.first(where: { $0.deviceID == deviceID && $0.sessionID == sessionID })
                else { return }
                Task { await self.model.toggleSessionPinned(item) }
            },
            UIAction(title: "重命名会话", image: AppSymbolImage.named("pencil", pointSize: 18)) { [weak self] _ in
                self?.promptRenameSession()
            },
            UIAction(title: "分叉会话", image: AppSymbolImage.named("arrow.triangle.branch", pointSize: 18)) { [weak self] _ in
                guard let self, let conv = self.conversationModel else { return }
                Task {
                    if let forked = await conv.forkSession() {
                        self.model.destination = .conversation(deviceID: deviceID, sessionID: forked.id)
                        self.configure(for: self.model.destination)
                    }
                }
            },
            UIAction(title: "打开所属设备", image: AppSymbolImage.named("desktopcomputer", pointSize: 18)) { [weak self] _ in
                guard let self else { return }
                self.model.destination = .device(deviceID: deviceID)
                self.configure(for: self.model.destination)
            },
            UIAction(title: "复制会话 ID", image: AppSymbolImage.named("doc.on.doc", pointSize: 18)) { [weak self] _ in
                UIPasteboard.general.string = sessionID
                self?.overlays.presentToast(message: "已复制会话 ID", tone: "success")
            },
        ]

        var danger: [UIMenuElement] = []
        if conversationModel?.isStreaming == true {
            danger.append(UIAction(
                title: "停止生成",
                image: AppSymbolImage.named("stop.circle", pointSize: 18),
                attributes: .destructive
            ) { [weak self] _ in
                guard let conv = self?.conversationModel else { return }
                Task { await conv.interrupt() }
            })
        }
        danger.append(UIAction(
            title: "删除会话",
            image: AppSymbolImage.named("trash", pointSize: 18),
            attributes: .destructive
        ) { [weak self] _ in
            self?.confirmDeleteSession()
        })
        items.append(UIMenu(options: .displayInline, children: danger))
        return items
    }

    private func promptRenameSession() {
        let alert = UIAlertController(title: "重命名会话", message: nil, preferredStyle: .alert)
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

    private func confirmDeleteSession() {
        let alert = UIAlertController(
            title: "删除会话",
            message: "将永久删除该会话及其设备端附件目录。",
            preferredStyle: .actionSheet
        )
        alert.addAction(UIAlertAction(title: "删除", style: .destructive) { [weak self] _ in
            guard let self, let conv = self.conversationModel else { return }
            Task {
                if await conv.deleteSession() {
                    let next = MainDestination.newSession(deviceID: conv.deviceID)
                    self.model.destination = next
                    self.configure(for: next)
                    self.model.refreshSessionLists()
                }
            }
        })
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        if let pop = alert.popoverPresentationController {
            if let menuItem = navigationItem.rightBarButtonItems?.first {
                pop.sourceItem = menuItem
            } else {
                pop.sourceView = view
                pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
            }
        }
        present(alert, animated: true)
    }

    private func warmPanelWebViewIfNeeded(deviceID: String, sessionID: String) {
        guard view.window != nil, presentedViewController == nil else { return }
        _ = deviceID
        _ = sessionID
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        let host = warmPanelHost ?? NativeWebViewHost(opaqueBackground: true)
        warmPanelHost = host
        let wv = host.ensureWebView(
            initialScheme: scheme,
            initialInsets: BridgeInsets(top: 20, bottom: 34, left: 0, right: 0),
            initialFontScale: scale
        )
        if wv.superview !== warmPanelStagingView {
            wv.frame = warmPanelStagingView.bounds
            warmPanelStagingView.addSubview(wv)
        }
    }

    private func reclaimWarmPanelHost(_ host: NativeWebViewHost) {
        guard case .conversation = currentDestination else {
            host.teardownAuxiliaryWebView()
            return
        }
        warmPanelHost = host
        if let wv = host.webView {
            wv.frame = warmPanelStagingView.bounds
            warmPanelStagingView.addSubview(wv)
        }
        // Unmount `<EmbedPanelView>` (stopping all panel watchers/streams) while keeping the WebView & JS chunks hot.
        host.send(.chromeRoute(BridgeRoute(kind: "chat", deviceID: "", sessionID: "")))
    }

    private func releaseWarmPanelHost() {
        warmPanelHost?.teardownAuxiliaryWebView()
        warmPanelHost = nil
    }

    private func presentPanelSheet(_ request: PanelSheetRequest) {
        let borrowed = warmPanelHost
        warmPanelHost = nil
        let nav = ConversationPanelViewController.makeSheetController(
            model: model,
            request: request,
            warmHost: borrowed,
            onReturnWarmHost: { [weak self] returned in
                self?.reclaimWarmPanelHost(returned)
            }
        )
        nav.modalPresentationStyle = .pageSheet
        if let sheet = nav.sheetPresentationController {
            let savedDetent = UserDefaults.standard.string(forKey: Self.panelSheetDetentDefaultsKey)
            let initialDetent: UISheetPresentationController.Detent.Identifier =
                (savedDetent == "large") ? .large : .medium
            sheet.detents = [.medium(), .large()]
            sheet.selectedDetentIdentifier = initialDetent
            sheet.prefersGrabberVisible = true
            sheet.delegate = self
        }
        present(nav, animated: true)
    }

    func sheetPresentationControllerDidChangeSelectedDetentIdentifier(
        _ sheetPresentationController: UISheetPresentationController
    ) {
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
        wv.frame = webViewportVC.view.bounds
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.alpha = webHost.isReady ? 1 : 0
        webViewportVC.view.addSubview(wv)
        self.webView = wv

        if case .newSession = currentDestination {
            setWebViewCoveredByNativeCanvas(true)
        } else if case .conversation(let deviceID, let sessionID) = currentDestination {
            warmPanelWebViewIfNeeded(deviceID: deviceID, sessionID: sessionID)
        }
        updateTopScrollEdgeMode()
        pushThemeAndInsets()
    }

    /// Keeps `WKWebView.isHidden == false` so WebKit never throttles initial WebContent boot while covered
    /// by the opaque `NewSessionView` canvas, disabling hit-testing and VoiceOver access when covered.
    private func setWebViewCoveredByNativeCanvas(_ covered: Bool) {
        webView?.isUserInteractionEnabled = !covered
        webView?.accessibilityElementsHidden = covered
    }

    private func showNewSessionCanvas(_ show: Bool) {
        if show {
            if newSessionHosting == nil {
                let host = UIHostingController(rootView: NewSessionView(
                    controller: newSessionController,
                    onOpenSidebar: { [weak self] in self?.onMenuTapped?() }
                ))
                host.view.backgroundColor = .systemBackground
                host.view.frame = view.bounds
                host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                addChild(host)
                view.insertSubview(host.view, belowSubview: chromeLayer)
                host.didMove(toParent: self)
                newSessionHosting = host
            }
            newSessionHosting?.view.isHidden = false
        } else {
            newSessionHosting?.view.isHidden = true
        }
    }

    private func currentInsets() -> BridgeInsets {
        let top: Double
        if case .conversation = currentDestination {
            top = Double(view.safeAreaInsets.top)
        } else {
            let floatingHeight = max(44.0, Double(floatingNavBar.bounds.height))
            top = Double(view.safeAreaInsets.top) + floatingHeight + 6.0
        }
        let bottom: Double
        if case .conversation = currentDestination {
            let barTop = bottomBarFrame.map { chromeLayer.convert($0, to: view).minY } ?? chromeLayer.frame.maxY
            bottom = Double(max(view.safeAreaInsets.bottom, view.bounds.maxY - barTop))
        } else if showsDeviceTerminalExtraKeys {
            bottom = Double(view.safeAreaInsets.bottom) + 54.0
        } else {
            bottom = Double(view.safeAreaInsets.bottom)
        }
        return BridgeInsets(
            top: top,
            bottom: bottom,
            left: Double(view.safeAreaInsets.left),
            right: Double(view.safeAreaInsets.right)
        )
    }

    private func pushThemeAndInsets() {
        guard isViewLoaded else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        webHost.send(.chromeTheme(BridgeTheme(
            scheme: scheme,
            insets: currentInsets(),
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )))
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        webHost.send(.chromeLocale(lang))
        webHost.send(.chromePrefs(model.chromePrefsPayload()))
    }

    // MARK: - `aa.native/3` Bridge Dispatch

    private func bindBridge() {
        webHost.onReady = { [weak self] in
            guard let self else { return }
            UIView.animate(withDuration: 0.14) {
                self.webView?.alpha = 1
            }
            self.pushThemeAndInsets()
            self.conversationModel?.replaySnapshotToWebView()
        }

        webHost.onProcessTerminated = { [weak self] in
            self?.conversationModel?.replaySnapshotToWebView()
        }

        webHost.onMessage = { [weak self] msg in
            self?.handleWebMessage(msg)
        }

        model.onChromePrefsChanged = { [weak self] prefs in
            self?.webHost.send(.chromePrefs(prefs))
            self?.warmPanelHost?.send(.chromePrefs(prefs))
        }
    }

    private func handleWebMessage(_ message: WebToNativeMessage) {
        switch message {
        case .ready:
            break

        case .scrollState(let atBottom, _):
            conversationModel?.isAtBottom = atBottom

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
            if NativeOverlayCoordinator.shouldUseQuickLook(path: path) {
                overlays.downloadAndPresentQuickLook(deviceID: deviceID, path: path)
            } else {
                presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: conversationModel?.sessionID,
                    initialTab: "file",
                    path: path,
                    slotID: nil,
                    terminalID: nil
                ))
            }

        case .navOpenPanel(let tab, let path, let slotID, let terminalID):
            if let deviceID = activeDeviceID() {
                presentPanelSheet(PanelSheetRequest(
                    deviceID: deviceID,
                    sessionID: conversationModel?.sessionID,
                    initialTab: tab,
                    path: path,
                    slotID: slotID,
                    terminalID: terminalID
                ))
            }

        case .navOpenPreview(let urlString), .navOpenLink(let urlString):
            overlays.presentSafari(urlString: urlString)

        case .navOpenDrive(let refOrPath):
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
            let parsedSection = sectionRaw.flatMap(DeviceSettingsSection.init(rawValue:)) ?? .general
            model.deviceSettingsTarget = DeviceSettingsRequest(deviceID: deviceID, initialSection: parsedSection)

        case .navPairDevice(let deviceID):
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            if let dev = model.devices.first(where: { $0.id == deviceID }) {
                model.pairingDeviceTarget = dev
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
            overlays.presentImageViewer(
                title: title,
                dataBase64: dataBase64,
                deviceID: deviceID ?? activeDeviceID(),
                path: path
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
        case .drive: return nil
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
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: true, data: result, errorCode: nil, errorMessage: nil))
            } catch {
                let mapped = BridgeErrorMapper.wireError(for: error)
                webHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: mapped.code, errorMessage: mapped.message))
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
            } catch {
                let mapped = BridgeErrorMapper.wireError(for: error)
                webHost.send(.rpcStreamClose(streamID: streamID, errorCode: mapped.code, errorMessage: mapped.message))
            }
            activeStreams.removeValue(forKey: streamID)
        }
    }
}
