// 1:1 port of V2 `QRCodeScannerView` (`AVCaptureMetadataOutput` QR viewfinder with rounded 24pt reticle),
// with graceful status overlay when camera hardware is unavailable (e.g. iOS Simulator) and
// dynamic `AVCaptureDevice.RotationCoordinator` preview rotation for iPad / rotated viewports.

import AVFoundation
import SwiftUI
import UIKit

struct QRCodeScannerView: UIViewControllerRepresentable {
    let onCode: (String) -> Void
    let onError: (String) -> Void
    var onPasteRequested: (() -> Void)? = nil
    var pasteButtonTitle: String = "从剪贴板读取登录码"
    var headerText: String? = "扫描 Agents Anywhere 二维码"
    var resetToken: Int = 0

    func makeUIViewController(context: Context) -> QRScannerViewController {
        let controller = QRScannerViewController()
        controller.onCode = onCode
        controller.onError = onError
        controller.onPasteRequested = onPasteRequested
        controller.pasteButtonTitle = pasteButtonTitle
        controller.headerText = headerText
        controller.lastResetToken = resetToken
        return controller
    }

    func updateUIViewController(_ uiViewController: QRScannerViewController, context: Context) {
        uiViewController.onCode = onCode
        uiViewController.onError = onError
        uiViewController.onPasteRequested = onPasteRequested
        uiViewController.pasteButtonTitle = pasteButtonTitle
        if uiViewController.lastResetToken != resetToken {
            uiViewController.lastResetToken = resetToken
            uiViewController.resumeScanning()
        }
    }
}

private final class QRCameraPreviewView: UIView {
    override class var layerClass: AnyClass {
        AVCaptureVideoPreviewLayer.self
    }

    var videoPreviewLayer: AVCaptureVideoPreviewLayer {
        // Backed by `AVCaptureVideoPreviewLayer` via `layerClass`.
        layer as! AVCaptureVideoPreviewLayer
    }

    var onWindowChanged: ((UIWindow?) -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        onWindowChanged?(window)
    }
}

final class QRScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)?
    var onError: ((String) -> Void)?
    var onPasteRequested: (() -> Void)?
    var pasteButtonTitle: String = "从剪贴板读取登录码"
    var headerText: String? = "扫描 Agents Anywhere 二维码"
    var lastResetToken: Int = 0

    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.agentsanywhere.qr.capture-session", qos: .userInitiated)
    private let previewView = QRCameraPreviewView()
    private var captureDevice: AVCaptureDevice?
    private var rotationCoordinator: AVCaptureDevice.RotationCoordinator?
    private var rotationObservation: NSKeyValueObservation?
    private weak var boundWindow: UIWindow?
    private var reticleBox: UIView?
    private var didReadCode = false
    private var isConfigured = false

    func resumeScanning() {
        didReadCode = false
        applyPreviewRotation()
        startSessionIfNeeded()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(white: 0.08, alpha: 1.0)
        installPreviewView()
        addReticleOverlay()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleSessionDidStartRunning(_:)),
            name: AVCaptureSession.didStartRunningNotification,
            object: session
        )
        configureScanner()
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        applyPreviewRotation()
        startSessionIfNeeded()
    }

    override func viewIsAppearing(_ animated: Bool) {
        super.viewIsAppearing(animated)
        applyPreviewRotation()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        applyPreviewRotation()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        applyPreviewRotation()
    }

    override func viewWillTransition(
        to size: CGSize,
        with coordinator: any UIViewControllerTransitionCoordinator
    ) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: { [weak self] _ in
            self?.applyPreviewRotation()
        }, completion: { [weak self] _ in
            self?.applyPreviewRotation()
        })
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopSessionIfNeeded()
    }

    private func installPreviewView() {
        previewView.backgroundColor = .clear
        previewView.videoPreviewLayer.videoGravity = .resizeAspectFill
        previewView.translatesAutoresizingMaskIntoConstraints = false
        previewView.onWindowChanged = { [weak self] window in
            guard let self else { return }
            if window != nil {
                self.applyPreviewRotation()
            } else {
                self.boundWindow = nil
                self.rotationObservation?.invalidate()
                self.rotationObservation = nil
                self.rotationCoordinator = nil
            }
        }
        view.insertSubview(previewView, at: 0)
        NSLayoutConstraint.activate([
            previewView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            previewView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            previewView.topAnchor.constraint(equalTo: view.topAnchor),
            previewView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
    }

    private func configureScanner() {
        let isEnglish = LanEntryCopy.isEnglish
        #if targetEnvironment(simulator)
        installUnavailableFallback(
            reason: isEnglish
                ? "Camera unavailable in Simulator."
                : "当前运行在模拟器环境，未检测到实体相机。"
        )
        #else
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            setupCaptureSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                DispatchQueue.main.async {
                    if granted {
                        self?.setupCaptureSession()
                    } else {
                        self?.onError?(
                            isEnglish
                                ? "Camera access is required to scan QR codes. Enable it in Settings."
                                : "需要相机权限才能扫描二维码，请在系统设置中开启。"
                        )
                    }
                }
            }
        case .denied, .restricted:
            onError?(
                isEnglish
                    ? "Camera access is required to scan QR codes. Enable it in Settings."
                    : "需要相机权限才能扫描二维码，请在系统设置中开启。"
            )
        @unknown default:
            onError?(isEnglish ? "Camera is unavailable on this device." : "当前设备相机不可用。")
        }
        #endif
    }

    private func setupCaptureSession() {
        guard !isConfigured else {
            applyPreviewRotation()
            startSessionIfNeeded()
            return
        }
        let isEnglish = LanEntryCopy.isEnglish
        guard let device = AVCaptureDevice.default(for: .video) else {
            installUnavailableFallback(
                reason: isEnglish ? "No camera found on this device." : "当前设备未检测到可用相机。"
            )
            return
        }
        do {
            session.beginConfiguration()
            var committed = false
            defer {
                if !committed {
                    session.commitConfiguration()
                }
            }

            let input = try AVCaptureDeviceInput(device: device)
            guard session.canAddInput(input) else {
                onError?(isEnglish ? "Unable to initialize camera input." : "无法初始化相机输入。")
                return
            }
            session.addInput(input)

            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else {
                onError?(isEnglish ? "Unable to initialize QR code scanner." : "无法初始化二维码识别输出。")
                return
            }
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
            output.metadataObjectTypes = [.qr]

            if session.isMultitaskingCameraAccessSupported {
                session.isMultitaskingCameraAccessEnabled = true
            }

            session.commitConfiguration()
            committed = true

            captureDevice = device
            isConfigured = true
            previewView.videoPreviewLayer.videoGravity = .resizeAspectFill
            previewView.videoPreviewLayer.session = session
            applyPreviewRotation()
            startSessionIfNeeded()
        } catch {
            onError?(error.localizedDescription)
        }
    }

    private func bindRotationCoordinatorIfNeeded() {
        guard let device = captureDevice, let window = previewView.window else { return }
        if rotationCoordinator != nil, boundWindow === window {
            return
        }
        boundWindow = window
        rotationObservation?.invalidate()
        let coordinator = AVCaptureDevice.RotationCoordinator(
            device: device,
            previewLayer: previewView.videoPreviewLayer
        )
        rotationCoordinator = coordinator
        rotationObservation = coordinator.observe(
            \.videoRotationAngleForHorizonLevelPreview,
            options: [.initial, .new]
        ) { [weak self] coordinator, _ in
            let angle = coordinator.videoRotationAngleForHorizonLevelPreview
            Task { @MainActor in
                self?.applyPreviewRotationAngle(angle)
            }
        }
    }

    private func applyPreviewRotation() {
        bindRotationCoordinatorIfNeeded()
        if let coordinator = rotationCoordinator {
            applyPreviewRotationAngle(coordinator.videoRotationAngleForHorizonLevelPreview)
        } else if let fallbackAngle = fallbackInterfaceRotationAngle() {
            applyPreviewRotationAngle(fallbackAngle)
        }
    }

    private func applyPreviewRotationAngle(_ angle: CGFloat) {
        guard let connection = previewView.videoPreviewLayer.connection,
              connection.isVideoRotationAngleSupported(angle)
        else { return }
        if connection.videoRotationAngle != angle {
            connection.videoRotationAngle = angle
        }
    }

    private func fallbackInterfaceRotationAngle() -> CGFloat? {
        guard let orientation = previewView.window?.windowScene?.effectiveGeometry.interfaceOrientation else {
            return nil
        }
        switch orientation {
        case .portrait:
            return 90
        case .portraitUpsideDown:
            return 270
        case .landscapeRight:
            return 0
        case .landscapeLeft:
            return 180
        case .unknown:
            return nil
        @unknown default:
            return nil
        }
    }

    @objc private nonisolated func handleSessionDidStartRunning(_ notification: Notification) {
        Task { @MainActor [weak self] in
            self?.applyPreviewRotation()
        }
    }

    private func startSessionIfNeeded() {
        guard isConfigured, !didReadCode else { return }
        nonisolated(unsafe) let captureSession = session
        sessionQueue.async {
            if !captureSession.isRunning {
                captureSession.startRunning()
            }
        }
    }

    private func stopSessionIfNeeded() {
        nonisolated(unsafe) let captureSession = session
        sessionQueue.async {
            if captureSession.isRunning {
                captureSession.stopRunning()
            }
        }
    }

    private func addReticleOverlay() {
        let box = UIView()
        box.layer.borderColor = UIColor.white.withAlphaComponent(0.9).cgColor
        box.layer.borderWidth = 2
        box.layer.cornerRadius = 24
        box.layer.cornerCurve = .continuous
        box.isUserInteractionEnabled = false
        box.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(box)
        reticleBox = box

        let preferredWidth = box.widthAnchor.constraint(equalTo: view.widthAnchor, multiplier: 0.64)
        preferredWidth.priority = .defaultHigh
        let hasHeader = !(headerText ?? "").isEmpty

        var constraints: [NSLayoutConstraint] = [
            box.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            box.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: hasHeader ? 4 : -14),
            preferredWidth,
            box.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, multiplier: 0.68),
            box.heightAnchor.constraint(lessThanOrEqualTo: view.heightAnchor, multiplier: 0.58),
            box.heightAnchor.constraint(equalTo: box.widthAnchor),
        ]

        if let headerText, !headerText.isEmpty {
            let label = UILabel()
            label.text = headerText
            label.textColor = .white
            label.font = .systemFont(ofSize: 17, weight: .semibold)
            label.textAlignment = .center
            label.translatesAutoresizingMaskIntoConstraints = false
            view.addSubview(label)
            constraints.append(contentsOf: [
                label.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 24),
                label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            ])
        }

        NSLayoutConstraint.activate(constraints)
    }

    private func installUnavailableFallback(reason: String) {
        let stack = UIStackView()
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false

        let caption = UILabel()
        caption.text = reason
        caption.textColor = UIColor.white.withAlphaComponent(0.72)
        caption.font = .preferredFont(forTextStyle: .footnote)
        caption.numberOfLines = 0
        caption.textAlignment = .center
        stack.addArrangedSubview(caption)

        if onPasteRequested != nil {
            var config = UIButton.Configuration.tinted()
            config.title = pasteButtonTitle
            config.cornerStyle = .capsule
            config.baseForegroundColor = .white
            config.baseBackgroundColor = .white
            let btn = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in
                self?.onPasteRequested?()
            })
            stack.addArrangedSubview(btn)
        }

        view.addSubview(stack)
        let centerAnchorY = reticleBox?.centerYAnchor ?? view.centerYAnchor
        let maxWidthAnchor = reticleBox?.widthAnchor ?? view.widthAnchor
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerAnchorY),
            stack.widthAnchor.constraint(lessThanOrEqualTo: maxWidthAnchor, constant: -24),
        ])
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !didReadCode else { return }
        guard
            let object = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
            object.type == .qr,
            let value = object.stringValue
        else {
            return
        }
        didReadCode = true
        stopSessionIfNeeded()
        onCode?(value)
    }
}
