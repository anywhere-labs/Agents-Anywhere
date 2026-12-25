// Native full-screen image viewer handling `aa.native/3` `ui.image_viewer`.
// Supports pinch-to-zoom (1x..5x), double-tap zoom, vertical pan-to-dismiss,
// Liquid Glass top bar actions (Share / Save / Close), and on-demand loading via `device.fsRead`.

import AAClientCore
import UIKit

@MainActor
final class ImageViewerViewController: UIViewController, UIScrollViewDelegate {
    private let titleText: String?
    private let initialDataBase64: String?
    private let remoteDeviceID: String?
    private let remotePath: String?
    private let tunnels: DeviceTunnelPool

    private let scrollView = UIScrollView()
    private let imageView = UIImageView()
    private let spinner = WebSpinnerView(size: 24, color: .white)
    private let errorLabel = UILabel()
    private var loadedImage: UIImage?
    private var loadedData: Data?

    init(
        title: String?,
        dataBase64: String?,
        deviceID: String?,
        path: String?,
        tunnels: DeviceTunnelPool
    ) {
        self.titleText = title
        self.initialDataBase64 = dataBase64
        self.remoteDeviceID = deviceID
        self.remotePath = path
        self.tunnels = tunnels
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .overFullScreen
        modalTransitionStyle = .crossDissolve
        modalPresentationCapturesStatusBarAppearance = true
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        .lightContent
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        overrideUserInterfaceStyle = .dark
        view.backgroundColor = .black

        scrollView.frame = view.bounds
        scrollView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        scrollView.delegate = self
        scrollView.minimumZoomScale = 1.0
        scrollView.maximumZoomScale = 5.0
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.contentInsetAdjustmentBehavior = .never
        view.addSubview(scrollView)

        imageView.contentMode = .scaleAspectFit
        imageView.frame = scrollView.bounds
        imageView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        scrollView.addSubview(imageView)

        spinner.color = .white
        spinner.hidesWhenStopped = true
        spinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(spinner)

        errorLabel.textColor = UIColor.white.withAlphaComponent(0.75)
        errorLabel.font = .preferredFont(forTextStyle: .callout)
        errorLabel.numberOfLines = 0
        errorLabel.textAlignment = .center
        errorLabel.isHidden = true
        errorLabel.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(errorLabel)

        NSLayoutConstraint.activate([
            spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            errorLabel.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            errorLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            errorLabel.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 28),
            errorLabel.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -28),
        ])

        installTopChrome()
        installGestures()
        loadImage()
    }

    private func installTopChrome() {
        let bar = UIStackView()
        bar.axis = .horizontal
        bar.alignment = .center
        bar.spacing = 12
        bar.translatesAutoresizingMaskIntoConstraints = false

        let closeBtn = makeGlassIconButton(systemName: "xmark", accessibilityLabel: "关闭") { [weak self] in
            self?.dismiss(animated: true)
        }
        let shareBtn = makeGlassIconButton(systemName: "square.and.arrow.up", accessibilityLabel: "分享或保存") { [weak self] in
            self?.shareImage()
        }

        let label = UILabel()
        label.text = titleText ?? remotePath.map { URL(fileURLWithPath: $0).lastPathComponent } ?? ""
        label.textColor = .white
        label.font = .preferredFont(forTextStyle: .subheadline).withWeight(.semibold)
        label.lineBreakMode = .byTruncatingMiddle
        label.textAlignment = .center
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        bar.addArrangedSubview(closeBtn)
        bar.addArrangedSubview(label)
        bar.addArrangedSubview(shareBtn)
        view.addSubview(bar)

        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 10),
            bar.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            bar.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
        ])
    }

    private func makeGlassIconButton(systemName: String, accessibilityLabel: String, action: @escaping () -> Void) -> UIButton {
        var config = UIButton.Configuration.glass()
        config.image = AppSymbolImage.named(systemName, pointSize: 18)
        config.baseForegroundColor = .white
        config.cornerStyle = .capsule
        let button = UIButton(configuration: config, primaryAction: UIAction { _ in action() })
        button.accessibilityLabel = accessibilityLabel
        button.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            button.widthAnchor.constraint(equalToConstant: 44),
            button.heightAnchor.constraint(equalToConstant: 44),
        ])
        return button
    }

    private func installGestures() {
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTap)

        let pan = UIPanGestureRecognizer(target: self, action: #selector(handleVerticalDismissPan(_:)))
        pan.delegate = self
        view.addGestureRecognizer(pan)
    }

    @objc private func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
        if scrollView.zoomScale > 1.05 {
            scrollView.setZoomScale(1.0, animated: true)
        } else {
            let point = gesture.location(in: imageView)
            let size = CGSize(width: scrollView.bounds.width / 2.5, height: scrollView.bounds.height / 2.5)
            let rect = CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height)
            scrollView.zoom(to: rect, animated: true)
        }
    }

    @objc private func handleVerticalDismissPan(_ gesture: UIPanGestureRecognizer) {
        guard scrollView.zoomScale <= 1.02 else { return }
        let translation = gesture.translation(in: view)
        let velocity = gesture.velocity(in: view)

        switch gesture.state {
        case .changed:
            let progress = min(1.0, abs(translation.y) / 240.0)
            scrollView.transform = CGAffineTransform(translationX: 0, y: translation.y)
            view.backgroundColor = UIColor.black.withAlphaComponent(1.0 - progress * 0.6)
        case .ended, .cancelled:
            if abs(translation.y) > 110 || abs(velocity.y) > 900 {
                dismiss(animated: true)
            } else {
                UIView.animate(withDuration: 0.25, delay: 0, usingSpringWithDamping: 0.85, initialSpringVelocity: 0) {
                    self.scrollView.transform = .identity
                    self.view.backgroundColor = .black
                }
            }
        default:
            break
        }
    }

    private func shareImage() {
        var items: [Any] = []
        if let loadedData, let filename = remotePath.map({ URL(fileURLWithPath: $0).lastPathComponent }) {
            let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(filename)
            if (try? loadedData.write(to: tmp, options: .atomic)) != nil {
                items.append(tmp)
            }
        }
        if items.isEmpty, let loadedImage {
            items.append(loadedImage)
        }
        guard !items.isEmpty else { return }
        let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let pop = sheet.popoverPresentationController {
            pop.sourceView = view
            pop.sourceRect = CGRect(x: view.bounds.maxX - 44, y: view.safeAreaInsets.top + 32, width: 1, height: 1)
        }
        present(sheet, animated: true)
    }

    private func loadImage() {
        if let initialDataBase64, !initialDataBase64.isEmpty {
            let cleaned = stripDataURLPrefix(initialDataBase64)
            if let data = Data(base64Encoded: cleaned), let image = UIImage(data: data) {
                applyLoadedImage(image, data: data)
                return
            }
        }

        guard let deviceID = remoteDeviceID, let path = remotePath, !deviceID.isEmpty, !path.isEmpty else {
            showError("无法加载图片：缺少图片数据或文件路径")
            return
        }

        // Instant zero-Base64 hit when already fetched by the `aa-app://device-file/` WKURLSchemeHandler bypass.
        let cacheKey = StaticBundleSchemeHandler.deviceFileCacheKey(deviceID: deviceID, path: path)
        if let cached = NativeBlobStore.shared.fetchByCacheKey(cacheKey),
           let image = UIImage(data: cached.data) {
            applyLoadedImage(image, data: cached.data)
            return
        }

        spinner.startAnimating()
        Task { [weak self] in
            guard let self else { return }
            do {
                let device = try await self.tunnels.deviceClient(for: deviceID)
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
                self.spinner.stopAnimating()
                if let image = UIImage(data: assembled) {
                    self.applyLoadedImage(image, data: assembled)
                } else {
                    self.showError("无法解码图片内容")
                }
            } catch {
                self.spinner.stopAnimating()
                self.showError("加载图片失败：\(error.localizedDescription)")
            }
        }
    }

    private func stripDataURLPrefix(_ raw: String) -> String {
        if let range = raw.range(of: ";base64,") {
            return String(raw[range.upperBound...])
        }
        return raw
    }

    private func applyLoadedImage(_ image: UIImage, data: Data) {
        loadedImage = image
        loadedData = data
        imageView.image = image
        errorLabel.isHidden = true
    }

    private func showError(_ message: String) {
        errorLabel.text = message
        errorLabel.isHidden = false
    }

    // MARK: - UIScrollViewDelegate

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        imageView
    }
}

extension ImageViewerViewController: UIGestureRecognizerDelegate {
    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return true }
        guard scrollView.zoomScale <= 1.02 else { return false }
        let vel = pan.velocity(in: view)
        return abs(vel.y) > abs(vel.x)
    }
}

private extension UIFont {
    func withWeight(_ weight: UIFont.Weight) -> UIFont {
        let descriptor = fontDescriptor.addingAttributes([
            .traits: [UIFontDescriptor.TraitKey.weight: weight],
        ])
        return UIFont(descriptor: descriptor, size: pointSize)
    }
}
