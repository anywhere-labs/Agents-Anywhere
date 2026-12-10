// Native Liquid Glass Side Panel Sheet hosting the lazy auxiliary `WKWebView` (files, git diff, xterm terminal,
// subagent/plan slots) without disturbing the underlying conversation WebView's scroll position.
// Also bridges PDF / Office files straight to iOS native `QLPreviewController` (QuickLook).

import AAClientCore
import MeshCall
import QuickLook
import SwiftUI
import UIKit
import WebKit

struct PanelSheetRequest: Identifiable, Hashable {
    let id = UUID()
    let deviceID: String
    let sessionID: String?
    let initialTab: String // "files" | "changes" | "terminal" | "slot"
    let path: String?
    let slotID: String?
    let terminalID: String?
}

final class ConversationPanelViewController: UIViewController, QLPreviewControllerDataSource {
    private let model: AppModel
    private let request: PanelSheetRequest
    private let auxHost = NativeWebViewHost()
    private var webView: WKWebView?
    private var activeTab: String
    private var extraKeysHost: UIHostingController<TerminalExtraKeysBar>?
    private var ctrlLatched = false
    private var activeStreams: [String: Task<Void, Never>] = [:]
    private var quickLookFileURL: URL?

    init(model: AppModel, request: PanelSheetRequest) {
        self.model = model
        self.request = request
        self.activeTab = request.initialTab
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
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        attachAuxWebViewIfNeeded()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        pushThemeAndInsets()
    }

    private func configureNavBar() {
        let tabs = ["files": "文件", "changes": "变更", "terminal": "终端"]
        let orderedKeys = ["files", "changes", "terminal"]
        let segmented = UISegmentedControl(items: orderedKeys.map { tabs[$0] ?? $0 })
        segmented.selectedSegmentIndex = orderedKeys.firstIndex(of: activeTab) ?? 0
        segmented.addAction(UIAction { [weak self] _ in
            guard let self else { return }
            let idx = segmented.selectedSegmentIndex
            guard orderedKeys.indices.contains(idx) else { return }
            self.switchTab(orderedKeys[idx])
        }, for: .valueChanged)

        navigationItem.titleView = segmented
        navigationItem.rightBarButtonItem = UIBarButtonItem(
            systemItem: .close,
            primaryAction: UIAction { [weak self] _ in
                self?.dismiss(animated: true)
            }
        )
    }

    private func switchTab(_ tab: String) {
        activeTab = tab
        updateExtraKeysVisibility()
        sendRoute()
    }

    private func sendRoute() {
        auxHost.send(.chromeRoute(BridgeRoute(
            kind: "panel",
            deviceID: request.deviceID,
            sessionID: request.sessionID,
            tab: activeTab,
            path: request.path,
            slotID: request.slotID,
            terminalID: request.terminalID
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
                if kind == "selection" {
                    UISelectionFeedbackGenerator().selectionChanged()
                } else {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                }
            case .copy(let text):
                UIPasteboard.general.string = text
            case .navOpenFile(let deviceID, let path, _):
                if Self.shouldUseQuickLook(path: path) {
                    Task { await self.downloadAndPresentQuickLook(deviceID: deviceID, path: path) }
                }
            case .rpcUnary(let reqID, let deviceID, let service, let method, let payload):
                Task {
                    do {
                        let res = try await self.model.tunnels.invokeWhitelistedUnary(
                            deviceID: deviceID, service: service, method: method, payload: payload
                        )
                        self.auxHost.send(.rpcUnaryResult(reqID: reqID, ok: true, data: res, errorCode: nil, errorMessage: nil))
                    } catch {
                        self.auxHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: "error", errorMessage: error.localizedDescription))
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
                        self.auxHost.send(.rpcStreamClose(streamID: streamID, errorCode: "error", errorMessage: error.localizedDescription))
                    }
                    self.activeStreams.removeValue(forKey: streamID)
                }
            case .rpcStreamCancel(let streamID):
                self.activeStreams.removeValue(forKey: streamID)?.cancel()
            default:
                break
            }
        }
    }

    // MARK: - Native QuickLook for PDF / Office documents

    private static func shouldUseQuickLook(path: String) -> Bool {
        let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
        return ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key"].contains(ext)
    }

    private func downloadAndPresentQuickLook(deviceID: String, path: String) async {
        do {
            let device = try await model.tunnels.deviceClient(for: deviceID)
            var assembled = Data()
            var offset = 0
            for _ in 0..<64 {
                let chunk = try await device.fsRead(filePath: path, maxBytes: 512 * 1024, offsetBytes: offset)
                let bytes: Data
                if chunk.encoding == "base64", let decoded = Data(base64Encoded: chunk.content) {
                    bytes = decoded
                } else {
                    bytes = Data(chunk.content.utf8)
                }
                assembled.append(bytes)
                offset += chunk.bytesRead
                if chunk.eof || chunk.bytesRead == 0 { break }
            }
            let name = URL(fileURLWithPath: path).lastPathComponent
            let tmp = FileManager.default.temporaryDirectory
                .appendingPathComponent("aa-ql-\(UUID().uuidString)", isDirectory: true)
            try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
            let target = tmp.appendingPathComponent(name)
            try assembled.write(to: target, options: .atomic)
            self.quickLookFileURL = target
            let ql = QLPreviewController()
            ql.dataSource = self
            present(ql, animated: true)
        } catch {
            // Transient read errors keep sheet open without crashing.
        }
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
        quickLookFileURL == nil ? 0 : 1
    }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
        (quickLookFileURL ?? FileManager.default.temporaryDirectory) as NSURL
    }
}
