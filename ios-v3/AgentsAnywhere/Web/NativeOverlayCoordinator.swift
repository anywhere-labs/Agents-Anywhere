// Shared native overlay, QuickLook, Safari, HTTP proxy, and RPC forwarding coordinator
// for any view controller hosting a `NativeWebViewHost` (`EmbeddedWebPageViewController`
// and `ConversationPanelViewController`). Eliminates duplicate overlay code and guarantees
// consistent native behavior + exact `mobile-bridge-v3.md` error code mapping everywhere.

import AAClientCore
import MeshCall
import QuickLook
import SafariServices
import UIKit

@MainActor
final class NativeOverlayCoordinator: NSObject, QLPreviewControllerDataSource {
    private weak var presenter: UIViewController?
    private let model: AppModel
    private var quickLookFileURL: URL?
    private weak var activeToastView: UIView?
    private var activeToastDismissWorkItem: DispatchWorkItem?

    init(presenter: UIViewController, model: AppModel) {
        self.presenter = presenter
        self.model = model
        super.init()
    }

    // MARK: - Native Document QuickLook

    static func shouldUseQuickLook(path: String) -> Bool {
        let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
        return [
            "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
            "pages", "numbers", "key", "odt", "ods", "odp", "rtf",
        ].contains(ext)
    }

    func downloadAndPresentQuickLook(deviceID: String, path: String) {
        presentToast(message: "正在准备文档预览…", tone: "info")
        Task { [weak self] in
            guard let self else { return }
            do {
                let device = try await self.model.tunnels.deviceClient(for: deviceID)
                var assembled = Data()
                var offset = 0
                for _ in 0..<128 {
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
                self.presenter?.present(ql, animated: true)
            } catch {
                self.presentToast(message: "文档加载失败：\(error.localizedDescription)", tone: "error")
            }
        }
    }

    private static let directDownloadMaxBytes = 10 * 1024 * 1024
    private static let directDownloadChunkBytes = 512 * 1024
    private static let downloadTempDirPrefix = "aa-dl-"
    private static let staleDownloadTempAge: TimeInterval = 3600

    private static func sanitizeDownloadFilename(_ suggested: String?, fallbackPath: String) -> String {
        let rawCandidate: String = {
            if let suggested = suggested?.trimmingCharacters(in: .whitespacesAndNewlines), !suggested.isEmpty {
                return suggested
            }
            return fallbackPath
                .split(whereSeparator: { $0 == "/" || $0 == "\\" })
                .last
                .map(String.init) ?? ""
        }()
        let cleaned = String(rawCandidate.unicodeScalars.map { scalar -> Character in
            if scalar.value < 0x20 || scalar.value == 0x7F || scalar == "/" || scalar == "\\" || scalar == ":" {
                return "_"
            }
            return Character(scalar)
        }).trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            return "file"
        }
        return cleaned
    }

    private static func cleanupStaleDownloadTempDirs() {
        let fm = FileManager.default
        let tempRoot = fm.temporaryDirectory
        guard let entries = try? fm.contentsOfDirectory(
            at: tempRoot,
            includingPropertiesForKeys: [.contentModificationDateKey],
            options: [.skipsHiddenFiles]
        ) else {
            return
        }
        let cutoff = Date().addingTimeInterval(-staleDownloadTempAge)
        for url in entries where url.lastPathComponent.hasPrefix(downloadTempDirPrefix) {
            if let modified = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
               modified < cutoff {
                try? fm.removeItem(at: url)
            }
        }
    }

    private func topPresentingViewController() -> UIViewController? {
        var current = presenter
        while let next = current?.presentedViewController, !next.isBeingDismissed {
            current = next
        }
        return current
    }

    /// 通过设备隧道分段流式下载文件（10 MB 上限）并弹出系统分享/保存面板，替代 WKWebView 中无效的 blob <a download>。
    func downloadAndShareFile(deviceID: String, path: String, suggestedFilename: String? = nil) {
        let normalizedPath = SidebarTree.stripWindowsUriLeadingSlash(path.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !normalizedPath.isEmpty else { return }
        presentToast(message: "正在下载文件…", tone: "info")
        Task { [weak self] in
            guard let self else { return }
            Self.cleanupStaleDownloadTempDirs()

            var tmpDir: URL?
            var targetURL: URL?
            var fileHandle: FileHandle?
            var shouldKeepTempDir = false
            defer {
                try? fileHandle?.close()
                if !shouldKeepTempDir, let tmpDir {
                    try? FileManager.default.removeItem(at: tmpDir)
                }
            }

            do {
                let device = try await self.model.tunnels.deviceClient(for: deviceID)
                let safeName = Self.sanitizeDownloadFilename(suggestedFilename, fallbackPath: normalizedPath)
                var offset = 0
                var totalWritten = 0

                for _ in 0..<64 {
                    if Task.isCancelled { throw CancellationError() }
                    let remaining = Self.directDownloadMaxBytes - totalWritten
                    let requestBytes = min(Self.directDownloadChunkBytes, remaining + 1)
                    let chunk = try await device.fsRead(
                        filePath: normalizedPath,
                        maxBytes: requestBytes,
                        offsetBytes: offset
                    )
                    if offset == 0 && chunk.sizeBytes > Self.directDownloadMaxBytes {
                        self.presentToast(message: "文件超过 10 MB，请使用「转存到云盘」下载。", tone: "warning")
                        return
                    }
                    let bytes: Data
                    if chunk.encoding == "base64" {
                        if chunk.content.isEmpty {
                            bytes = Data()
                        } else if let decoded = Data(base64Encoded: chunk.content) {
                            bytes = decoded
                        } else {
                            throw NSError(
                                domain: "AgentsAnywhere.FileDownload",
                                code: 1,
                                userInfo: [NSLocalizedDescriptionKey: "文件内容解码失败"]
                            )
                        }
                    } else {
                        bytes = Data(chunk.content.utf8)
                    }
                    if totalWritten + bytes.count > Self.directDownloadMaxBytes {
                        self.presentToast(message: "文件超过 10 MB，请使用「转存到云盘」下载。", tone: "warning")
                        return
                    }
                    if fileHandle == nil {
                        let tmp = FileManager.default.temporaryDirectory
                            .appendingPathComponent("\(Self.downloadTempDirPrefix)\(UUID().uuidString)", isDirectory: true)
                        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
                        let target = tmp.appendingPathComponent(safeName)
                        FileManager.default.createFile(atPath: target.path, contents: nil)
                        fileHandle = try FileHandle(forWritingTo: target)
                        tmpDir = tmp
                        targetURL = target
                    }
                    if !bytes.isEmpty {
                        try fileHandle?.write(contentsOf: bytes)
                    }
                    totalWritten += bytes.count
                    offset += chunk.bytesRead
                    if chunk.eof || chunk.bytesRead == 0 || (chunk.sizeBytes > 0 && offset >= chunk.sizeBytes) {
                        break
                    }
                }

                try fileHandle?.close()
                fileHandle = nil

                guard let target = targetURL, let tmp = tmpDir, let targetPresenter = self.topPresentingViewController() else {
                    return
                }
                let activity = UIActivityViewController(activityItems: [target], applicationActivities: nil)
                activity.completionWithItemsHandler = { _, _, _, _ in
                    try? FileManager.default.removeItem(at: tmp)
                }
                if let popover = activity.popoverPresentationController, let presenterView = targetPresenter.view {
                    popover.sourceView = presenterView
                    popover.sourceRect = CGRect(x: presenterView.bounds.midX, y: presenterView.bounds.midY, width: 1, height: 1)
                    popover.permittedArrowDirections = []
                }
                shouldKeepTempDir = true
                targetPresenter.present(activity, animated: true)
            } catch is CancellationError {
                return
            } catch {
                self.presentToast(message: "文件下载失败：\(error.localizedDescription)", tone: "error")
            }
        }
    }

    func numberOfPreviewItems(in controller: QLPreviewController) -> Int {
        quickLookFileURL == nil ? 0 : 1
    }

    func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> any QLPreviewItem {
        (quickLookFileURL ?? FileManager.default.temporaryDirectory) as NSURL
    }

    // MARK: - Safari / Image Viewer

    func presentSafari(urlString: String) {
        guard let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https"
        else { return }
        let safari = SFSafariViewController(url: url)
        safari.modalPresentationStyle = .pageSheet
        presenter?.present(safari, animated: true)
    }

    func presentImageViewer(title: String?, dataBase64: String?, deviceID: String?, path: String?) {
        let viewer = ImageViewerViewController(
            title: title,
            dataBase64: dataBase64,
            deviceID: deviceID,
            path: path,
            tunnels: model.tunnels
        )
        presenter?.present(viewer, animated: true)
    }

    // MARK: - Native Overlays (`ui.confirm`, `ui.menu`, `ui.prompt`, `ui.toast`)

    func presentConfirm(
        reqID: String,
        title: String,
        message: String?,
        confirmLabel: String,
        cancelLabel: String?,
        destructive: Bool,
        anchor: BridgeAnchorRect? = nil,
        host: NativeWebViewHost
    ) {
        let style: UIAlertController.Style = destructive ? .actionSheet : .alert
        let alert = UIAlertController(title: title, message: message, preferredStyle: style)
        alert.addAction(UIAlertAction(title: confirmLabel, style: destructive ? .destructive : .default) { _ in
            host.send(.uiResult(reqID: reqID, result: .object(["confirmed": .bool(true)])))
        })
        alert.addAction(UIAlertAction(title: cancelLabel ?? "取消", style: .cancel) { _ in
            host.send(.uiResult(reqID: reqID, result: .object(["confirmed": .bool(false)])))
        })
        configurePopover(for: alert, anchor: anchor, host: host)
        presenter?.present(alert, animated: true)
    }

    func presentMenu(
        reqID: String,
        title: String?,
        options: [NativeMenuOption],
        anchor: BridgeAnchorRect? = nil,
        host: NativeWebViewHost
    ) {
        let sheet = UIAlertController(title: title, message: nil, preferredStyle: .actionSheet)
        for option in options {
            let action = UIAlertAction(
                title: option.label,
                style: (option.destructive == true) ? .destructive : .default
            ) { _ in
                host.send(.uiResult(reqID: reqID, result: .object(["selected_id": .string(option.id)])))
            }
            action.isEnabled = !(option.disabled ?? false)
            if let symbol = option.symbol, let image = AppSymbolImage.named(symbol, pointSize: 18) {
                action.setValue(image, forKey: "image")
            }
            sheet.addAction(action)
        }
        sheet.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in
            host.send(.uiResult(reqID: reqID, result: .object(["selected_id": .null])))
        })
        configurePopover(for: sheet, anchor: anchor, host: host)
        presenter?.present(sheet, animated: true)
    }

    func presentPrompt(
        reqID: String,
        title: String,
        message: String?,
        placeholder: String?,
        initialValue: String?,
        confirmLabel: String?,
        host: NativeWebViewHost
    ) {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.addTextField { field in
            field.placeholder = placeholder
            field.text = initialValue
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in
            host.send(.uiResult(reqID: reqID, result: .object(["cancelled": .bool(true)])))
        })
        alert.addAction(UIAlertAction(title: confirmLabel ?? "继续", style: .default) { _ in
            let value = alert.textFields?.first?.text ?? ""
            host.send(.uiResult(reqID: reqID, result: .object(["cancelled": .bool(false), "value": .string(value)])))
        })
        presenter?.present(alert, animated: true)
    }

    func presentToast(
        message: String,
        tone: String = "default",
        actionTitle: String? = nil,
        onAction: (() -> Void)? = nil
    ) {
        guard let hostView = presenter?.view.window ?? presenter?.view else { return }

        activeToastDismissWorkItem?.cancel()
        activeToastDismissWorkItem = nil
        if let prev = activeToastView {
            prev.removeFromSuperview()
            activeToastView = nil
        }

        switch tone {
        case "success":
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "warning":
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case "error":
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        default:
            break
        }

        let hasAction = (actionTitle?.isEmpty == false) && (onAction != nil)

        let pill = UILabel()
        pill.text = message
        pill.font = .preferredFont(forTextStyle: .footnote)
        pill.textColor = .label
        pill.numberOfLines = 2
        pill.textAlignment = hasAction ? .natural : .center
        pill.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let blur = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
        blur.layer.cornerRadius = 18
        blur.clipsToBounds = true
        blur.layer.borderWidth = 0.5
        blur.layer.borderColor = toastBorderColor(for: tone).cgColor
        blur.isUserInteractionEnabled = hasAction
        blur.translatesAutoresizingMaskIntoConstraints = false

        let dismissToast: () -> Void = { [weak self, weak blur] in
            guard let blur else { return }
            self?.activeToastDismissWorkItem?.cancel()
            self?.activeToastDismissWorkItem = nil
            if self?.activeToastView === blur {
                self?.activeToastView = nil
            }
            UIView.animate(withDuration: 0.22, animations: {
                blur.alpha = 0
                blur.transform = CGAffineTransform(translationX: 0, y: -8)
            }, completion: { _ in
                blur.removeFromSuperview()
            })
        }

        if let actionTitle, let onAction, !actionTitle.isEmpty {
            let stack = UIStackView()
            stack.axis = .horizontal
            stack.alignment = .center
            stack.spacing = 12
            stack.translatesAutoresizingMaskIntoConstraints = false
            stack.addArrangedSubview(pill)

            var config = UIButton.Configuration.filled()
            config.title = actionTitle
            config.baseBackgroundColor = UIColor.label
            config.baseForegroundColor = UIColor.systemBackground
            config.cornerStyle = .capsule
            config.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 11, bottom: 5, trailing: 11)
            config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
                var out = incoming
                let baseFont = UIFont.preferredFont(forTextStyle: .caption1)
                let descriptor = baseFont.fontDescriptor.addingAttributes([
                    .traits: [UIFontDescriptor.TraitKey.weight: UIFont.Weight.semibold],
                ])
                out.font = UIFont(descriptor: descriptor, size: baseFont.pointSize)
                return out
            }
            let button = UIButton(configuration: config, primaryAction: UIAction { _ in
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                dismissToast()
                onAction()
            })
            button.setContentCompressionResistancePriority(.required, for: .horizontal)
            button.setContentHuggingPriority(.required, for: .horizontal)
            stack.addArrangedSubview(button)

            blur.contentView.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.topAnchor.constraint(equalTo: blur.contentView.topAnchor, constant: 8),
                stack.bottomAnchor.constraint(equalTo: blur.contentView.bottomAnchor, constant: -8),
                stack.leadingAnchor.constraint(equalTo: blur.contentView.leadingAnchor, constant: 15),
                stack.trailingAnchor.constraint(equalTo: blur.contentView.trailingAnchor, constant: -10),
            ])
        } else {
            pill.translatesAutoresizingMaskIntoConstraints = false
            blur.contentView.addSubview(pill)
            NSLayoutConstraint.activate([
                pill.topAnchor.constraint(equalTo: blur.contentView.topAnchor, constant: 10),
                pill.bottomAnchor.constraint(equalTo: blur.contentView.bottomAnchor, constant: -10),
                pill.leadingAnchor.constraint(equalTo: blur.contentView.leadingAnchor, constant: 16),
                pill.trailingAnchor.constraint(equalTo: blur.contentView.trailingAnchor, constant: -16),
            ])
        }

        blur.alpha = 0
        blur.transform = CGAffineTransform(translationX: 0, y: -12)
        hostView.addSubview(blur)
        NSLayoutConstraint.activate([
            blur.centerXAnchor.constraint(equalTo: hostView.centerXAnchor),
            blur.topAnchor.constraint(equalTo: hostView.safeAreaLayoutGuide.topAnchor, constant: 10),
            blur.widthAnchor.constraint(lessThanOrEqualTo: hostView.widthAnchor, constant: -32),
        ])
        activeToastView = blur

        UIView.animate(withDuration: 0.22) {
            blur.alpha = 1
            blur.transform = .identity
        }
        let duration: TimeInterval = hasAction ? 4.2 : 2.2
        let work = DispatchWorkItem { dismissToast() }
        activeToastDismissWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + duration, execute: work)
    }

    func triggerHaptic(_ kind: String) {
        switch kind {
        case "medium":
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        case "selection":
            UISelectionFeedbackGenerator().selectionChanged()
        case "success":
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "warning":
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case "error":
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        default:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    // MARK: - Device Binary File Loader (for `aa-app://device-file/...` WKURLSchemeHandler bypass)

    static func makeDeviceFileLoader(
        tunnels: DeviceTunnelPool,
        cwdProvider: (@MainActor () -> String?)? = nil
    ) -> StaticBundleSchemeHandler.DeviceFileLoader {
        { deviceID, rawPath, maxBytes in
            let effectivePath: String
            if let cwdProvider, !SidebarTree.isAbsoluteDevicePath(rawPath) {
                let cwd = await cwdProvider()
                effectivePath = SidebarTree.resolveDevicePath(rawPath, cwd: cwd)
            } else {
                effectivePath = SidebarTree.stripWindowsUriLeadingSlash(rawPath.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            let device = try await tunnels.deviceClient(for: deviceID)
            var assembled = Data()
            var offset = 0
            let chunkCap = min(maxBytes, 1024 * 1024)
            for _ in 0..<32 {
                if Task.isCancelled { throw CancellationError() }
                let remaining = maxBytes - assembled.count
                if remaining <= 0 { break }
                let chunk = try await device.fsRead(
                    filePath: effectivePath,
                    maxBytes: min(chunkCap, remaining),
                    offsetBytes: offset
                )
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
            return (data: assembled, mimeType: nil)
        }
    }

    // MARK: - HTTP Proxy (`http.request` -> `http.response`, with `aa-app://blob/` bypass >= 64 KiB)

    private static let httpBlobBypassThresholdBytes = 64 * 1024

    func forwardHTTPRequest(
        reqID: String,
        method: String,
        path: String,
        headers: [String: String],
        bodyBase64: String?,
        host: NativeWebViewHost
    ) {
        Task { [weak self] in
            guard let self else { return }
            do {
                let body = bodyBase64.flatMap { Data(base64Encoded: $0) }
                let resp = try await self.model.auth.authenticatedProxyRequest(
                    method: method,
                    relativePath: path,
                    headers: headers,
                    body: body
                )
                if resp.body.count >= Self.httpBlobBypassThresholdBytes {
                    let contentType = resp.headers.first { $0.key.lowercased() == "content-type" }?.value
                        ?? "application/octet-stream"
                    let blobURL = NativeBlobStore.shared.store(data: resp.body, mimeType: contentType)
                    host.send(.httpResponse(
                        reqID: reqID,
                        status: resp.status,
                        headers: resp.headers,
                        bodyBase64: "",
                        bodyBlobURL: blobURL,
                        error: nil
                    ))
                } else {
                    host.send(.httpResponse(
                        reqID: reqID,
                        status: resp.status,
                        headers: resp.headers,
                        bodyBase64: resp.body.base64EncodedString(),
                        bodyBlobURL: nil,
                        error: nil
                    ))
                }
            } catch {
                host.send(.httpResponse(
                    reqID: reqID,
                    status: 0,
                    headers: [:],
                    bodyBase64: "",
                    bodyBlobURL: nil,
                    error: error.localizedDescription
                ))
            }
        }
    }

    private func toastBorderColor(for tone: String) -> UIColor {
        switch tone {
        case "error": return .systemRed.withAlphaComponent(0.5)
        case "warning": return .systemOrange.withAlphaComponent(0.5)
        case "success": return .systemGreen.withAlphaComponent(0.5)
        default: return .separator
        }
    }

    private func configurePopover(
        for alert: UIAlertController,
        anchor: BridgeAnchorRect? = nil,
        host: NativeWebViewHost? = nil
    ) {
        guard let pop = alert.popoverPresentationController else { return }
        if let anchor,
           let wv = host?.webView,
           wv.window != nil,
           anchor.width > 0,
           anchor.height > 0 {
            pop.sourceView = wv
            let bounds = wv.bounds
            let clampedX = min(max(0, CGFloat(anchor.x)), max(0, bounds.width - 1))
            let clampedY = min(max(0, CGFloat(anchor.y)), max(0, bounds.height - 1))
            let w = min(max(1, CGFloat(anchor.width)), max(1, bounds.width - clampedX))
            let h = min(max(1, CGFloat(anchor.height)), max(1, bounds.height - clampedY))
            pop.sourceRect = CGRect(x: clampedX, y: clampedY, width: w, height: h)
            return
        }
        if let view = presenter?.view {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        }
    }
}
