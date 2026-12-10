// Universal embedded-page container hosting `web-v3` body views (Chat / Device / Drive) underneath
// a 100% native Liquid Glass `UINavigationBar` with `setContentScrollView` scroll-edge penetration:
// - For `.conversation`: mounts sibling `ChromeLayerView` + `ConversationChromeOverlay` (ApprovalDock,
//   Liquid Glass `ChatComposer`, Queue strip, Scroll-to-bottom pill) pinned to `keyboardLayoutGuide`,
//   plus native top-right Side Panel & Session Menu buttons, driving real AAP v0.1 streams.
// - For `.device` / `.drive`: removes chat chrome, hosts full-bleed `web-v3` body with dynamic native
//   Liquid Glass top-right `chrome.actions` buttons and native UIKit overlay takeover (`ui.confirm`,
//   `ui.menu`, `ui.prompt`, `ui.toast`, `SFSafariViewController`).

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

    // Conversation-specific native chrome layer (sibling above WKWebView)
    private var conversationModel: ConversationModel?
    private let editorController = ComposerEditorController()
    private let chromeLayer = ChromeLayerView()
    private var chromeHosting: UIHostingController<ConversationChromeOverlay>?
    private var chromeBottomInset: CGFloat = 0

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
        setupChromeLayer()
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

    func configure(for destination: MainDestination, showsMenuButton: Bool) {
        let destinationChanged = (currentDestination != destination)
        self.currentDestination = destination
        self.showsMenuButton = showsMenuButton
        if destinationChanged {
            self.dynamicActions = []
        }

        switch destination {
        case .empty:
            teardownConversationChrome()
            showEmptyPlaceholder(true)

        case .conversation(let deviceID, let sessionID):
            showEmptyPlaceholder(false)
            if destinationChanged || conversationModel?.deviceID != deviceID || conversationModel?.sessionID != sessionID {
                mountConversationChrome(deviceID: deviceID, sessionID: sessionID)
            }
            let device = model.devices.first(where: { $0.id == deviceID })
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "chat",
                deviceID: deviceID,
                sessionID: sessionID,
                encrypted: device?.modeHint == "encrypted",
                me: model.currentUser?.label
            )))

        case .device(let deviceID):
            teardownConversationChrome()
            showEmptyPlaceholder(false)
            let device = model.devices.first(where: { $0.id == deviceID })
            webHost.send(.chromeRoute(BridgeRoute(
                kind: "device",
                deviceID: deviceID,
                encrypted: device?.modeHint == "encrypted"
            )))

        case .drive(let path):
            teardownConversationChrome()
            showEmptyPlaceholder(false)
            webHost.send(.chromeRoute(BridgeRoute(kind: "drive", path: path)))
        }

        updateNavigationBar()
        pushThemeAndInsets()
    }

    // MARK: - Conversation Native Chrome Mount / Teardown

    private func mountConversationChrome(deviceID: String, sessionID: String) {
        teardownConversationChrome()

        let conv = ConversationModel(deviceID: deviceID, sessionID: sessionID, appModel: model, webHost: webHost)
        self.conversationModel = conv

        let overlay = ConversationChromeOverlay(
            conversation: conv,
            editor: editorController,
            onSend: { [weak self] delivery in
                self?.triggerSend(delivery: delivery)
            },
            onStop: { [weak conv] in
                guard let conv else { return }
                Task { await conv.interrupt() }
            },
            onOpenOptions: { [weak self, weak conv] in
                guard let self, let conv else { return }
                let sheet = UIHostingController(rootView: ComposerOptionsSheet(conversation: conv))
                self.present(sheet, animated: true)
            },
            onScrollToBottom: { [weak self] in
                self?.webHost.send(.scroll(to: "bottom"))
            },
            onOpenURL: { [weak self] url in
                self?.presentSafari(url: url)
            },
            onRegionsChanged: { [weak self] regions, bottomHeight in
                guard let self else { return }
                self.chromeLayer.regions = regions
                if abs(self.chromeBottomInset - bottomHeight) > 0.5 {
                    self.chromeBottomInset = bottomHeight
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
        observeConversationTitle(conv)
    }

    private func observeConversationTitle(_ conv: ConversationModel) {
        withObservationTracking {
            _ = conv.session?.title
            _ = conv.isStreaming
        } onChange: { [weak self, weak conv] in
            DispatchQueue.main.async {
                guard let self, let conv, self.conversationModel === conv else { return }
                self.updateNavigationBar()
                self.observeConversationTitle(conv)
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
        chromeBottomInset = 0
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
                if let title = conversationModel?.session?.title, !title.isEmpty {
                    navigationItem.title = title
                } else {
                    navigationItem.title = model.devices.first(where: { $0.id == deviceID })?.name ?? "对话"
                }
            case .device(let deviceID):
                navigationItem.title = model.devices.first(where: { $0.id == deviceID })?.name ?? "设备"
            case .drive:
                navigationItem.title = "云盘"
            }
        }

        if case .conversation(let deviceID, let sessionID) = currentDestination {
            let panelButton = UIBarButtonItem(
                image: UIImage(systemName: "sidebar.right"),
                primaryAction: UIAction(title: "文件与终端") { [weak self] _ in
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
            let menuButton = UIBarButtonItem(
                image: UIImage(systemName: "ellipsis.circle"),
                menu: UIMenu(children: [
                    UIDeferredMenuElement.uncached { [weak self] completion in
                        completion(self?.conversationMenuItems(deviceID: deviceID, sessionID: sessionID) ?? [])
                    }
                ])
            )
            navigationItem.rightBarButtonItems = [menuButton, panelButton]
        } else if !dynamicActions.isEmpty {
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
        } else {
            navigationItem.rightBarButtonItems = nil
        }
    }

    private func conversationMenuItems(deviceID: String, sessionID: String) -> [UIMenuElement] {
        var items: [UIMenuElement] = [
            UIAction(title: "重命名对话", image: UIImage(systemName: "pencil")) { [weak self] _ in
                self?.promptRenameSession()
            },
            UIAction(title: "分叉对话", image: UIImage(systemName: "arrow.triangle.branch")) { [weak self] _ in
                guard let self, let conv = self.conversationModel else { return }
                Task {
                    if let forked = await conv.forkSession() {
                        self.model.destination = .conversation(deviceID: deviceID, sessionID: forked.id)
                        self.configure(for: self.model.destination, showsMenuButton: self.showsMenuButton)
                    }
                }
            },
            UIAction(title: "查看所属设备", image: UIImage(systemName: "laptopcomputer")) { [weak self] _ in
                guard let self else { return }
                self.model.destination = .device(deviceID: deviceID)
                self.configure(for: self.model.destination, showsMenuButton: self.showsMenuButton)
            },
            UIAction(title: "复制会话 ID", image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                UIPasteboard.general.string = sessionID
                self?.presentNativeToast(message: "已复制会话 ID")
            },
        ]

        var danger: [UIMenuElement] = []
        if conversationModel?.isStreaming == true {
            danger.append(UIAction(title: "停止执行", image: UIImage(systemName: "stop.circle"), attributes: .destructive) { [weak self] _ in
                guard let conv = self?.conversationModel else { return }
                Task { await conv.interrupt() }
            })
        }
        danger.append(UIAction(title: "删除对话", image: UIImage(systemName: "trash"), attributes: .destructive) { [weak self] _ in
            self?.confirmDeleteSession()
        })
        items.append(UIMenu(options: .displayInline, children: danger))
        return items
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

    private func confirmDeleteSession() {
        let alert = UIAlertController(title: "删除对话", message: "将永久删除该对话及其设备端附件目录。", preferredStyle: .actionSheet)
        alert.addAction(UIAlertAction(title: "删除", style: .destructive) { [weak self] _ in
            guard let self, let conv = self.conversationModel else { return }
            Task {
                if await conv.deleteSession() {
                    self.model.destination = .empty
                    self.configure(for: .empty, showsMenuButton: self.showsMenuButton)
                    self.model.refreshSessionLists()
                }
            }
        })
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        if let pop = alert.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        }
        present(alert, animated: true)
    }

    private func presentPanelSheet(_ request: PanelSheetRequest) {
        let vc = ConversationPanelViewController(model: model, request: request)
        let nav = UINavigationController(rootViewController: vc)
        nav.modalPresentationStyle = .pageSheet
        if let sheet = nav.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.selectedDetentIdentifier = .large
            sheet.prefersGrabberVisible = true
        }
        present(nav, animated: true)
    }

    private func presentSafari(url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return }
        let safari = SFSafariViewController(url: url)
        safari.modalPresentationStyle = .pageSheet
        present(safari, animated: true)
    }

    @objc private func menuButtonPressed() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        editorController.finishEditing()
        onMenuTapped?()
    }

    // MARK: - WKWebView Setup & Insets

    private func attachWebViewIfNeeded() {
        guard webView == nil, view.window != nil else { return }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let wv = webHost.ensureWebView(initialScheme: scheme, initialInsets: currentInsets())
        wv.frame = view.bounds
        wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        wv.alpha = webHost.isReady ? 1 : 0
        view.insertSubview(wv, at: 0)
        self.webView = wv

        // Native Liquid Glass scroll-edge blur reacts directly to WebView document scroll.
        setContentScrollView(wv.scrollView, for: .top)
        pushThemeAndInsets()
    }

    private func currentInsets() -> BridgeInsets {
        BridgeInsets(
            top: Double(view.safeAreaInsets.top),
            bottom: Double(view.safeAreaInsets.bottom + chromeBottomInset),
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

        case .scrollState(let atBottom, _):
            conversationModel?.isAtBottom = atBottom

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
                initialTab: "slot",
                path: nil,
                slotID: slotID,
                terminalID: nil
            ))

        case .navOpenFile(let deviceID, let path, _):
            presentPanelSheet(PanelSheetRequest(
                deviceID: deviceID,
                sessionID: conversationModel?.sessionID,
                initialTab: "files",
                path: path,
                slotID: nil,
                terminalID: nil
            ))

        case .navOpenPanel(let tab, let path, let slotID, let terminalID):
            let activeDeviceID: String? = {
                switch currentDestination {
                case .conversation(let d, _), .device(let d): return d
                default: return nil
                }
            }()
            if let deviceID = activeDeviceID {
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
            if let url = URL(string: urlString) {
                presentSafari(url: url)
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
            blur.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -(24 + chromeBottomInset)),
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
