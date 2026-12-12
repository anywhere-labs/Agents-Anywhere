// Web-v3-aligned Lucide `Loader2` (`LoaderCircle`) spinning ring for both SwiftUI (`WebSpinner`)
// and UIKit (`WebSpinnerView`).
// Driven by CoreAnimation `CABasicAnimation` (`transform.rotation.z`, 0.9s linear infinite) on a
// `CAShapeLayer` with an adaptive `preferredFrameRateRange` (30Hz preferred, 20–60Hz) so small
// spinners never pin ProMotion at 120Hz, and automatically paused when detached from a window,
// hidden, backgrounded, or inside a closed sidebar drawer.

import SwiftUI
import UIKit

extension EnvironmentValues {
    /// Signals descendant `WebSpinner` views to pause their CoreAnimation rotation (e.g. while an
    /// off-screen sidebar drawer is closed so invisible spinners never wake the Render Server).
    @Entry var aaAnimationsPaused: Bool = false
}

/// Native UIKit view rendering Web v3's Lucide `Loader2` spinning arc (`270°` round-capped stroke).
final class WebSpinnerView: UIView {
    var spinnerSize: CGFloat {
        didSet {
            if abs(oldValue - spinnerSize) > 0.01 {
                invalidateIntrinsicContentSize()
                setNeedsLayout()
            }
        }
    }

    var strokeWidth: CGFloat? {
        didSet { setNeedsLayout() }
    }

    var color: UIColor = .secondaryLabel {
        didSet { updateStrokeColor() }
    }

    var hidesWhenStopped: Bool = true {
        didSet { isHidden = hidesWhenStopped && !isAnimating }
    }

    var isExternallyPaused: Bool = false {
        didSet {
            if oldValue != isExternallyPaused {
                syncAnimationState()
            }
        }
    }

    override var isHidden: Bool {
        didSet {
            if oldValue != isHidden {
                syncAnimationState()
            }
        }
    }

    private(set) var isAnimating: Bool = false
    private var isAppInBackground: Bool = false
    nonisolated(unsafe) private var lifecycleObservers: [any NSObjectProtocol] = []

    private let shapeLayer = CAShapeLayer()
    private static let rotationAnimationKey = "aa.webSpinner.rotation"

    init(size: CGFloat = 16, color: UIColor = .secondaryLabel, strokeWidth: CGFloat? = nil) {
        self.spinnerSize = size
        self.color = color
        self.strokeWidth = strokeWidth
        super.init(frame: CGRect(x: 0, y: 0, width: size, height: size))
        isOpaque = false
        backgroundColor = .clear
        isUserInteractionEnabled = false

        shapeLayer.fillColor = UIColor.clear.cgColor
        shapeLayer.lineCap = .round
        shapeLayer.lineJoin = .round
        layer.addSublayer(shapeLayer)
        updateStrokeColor()

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitAccessibilityContrast.self]) { (self: Self, _) in
            self.updateStrokeColor()
        }

        let nc = NotificationCenter.default
        lifecycleObservers = [
            nc.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.isAppInBackground = true
                    self?.syncAnimationState()
                }
            },
            nc.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.isAppInBackground = false
                    self?.syncAnimationState()
                }
            },
        ]
    }

    deinit {
        for observer in lifecycleObservers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override var intrinsicContentSize: CGSize {
        CGSize(width: spinnerSize, height: spinnerSize)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let side = min(bounds.width, bounds.height)
        guard side > 0 else { return }

        // Match Lucide `Loader2` (`viewBox="0 0 24 24"`, `r="9"`, `stroke-width="2"`).
        let lineWidth = strokeWidth ?? max(1.5, (side * 2.15 / 24.0))
        let radius = max(1, (side - lineWidth) * 0.5 * (9.0 / 10.0))
        let center = CGPoint(x: bounds.midX, y: bounds.midY)

        CATransaction.begin()
        CATransaction.setDisableActions(true)
        shapeLayer.frame = bounds
        shapeLayer.lineWidth = lineWidth
        // 270-degree arc (`-π/2` through `+π`) matches Lucide `Loader2` (`M21 12a9 9 0 1 1-6.219-8.56`).
        let path = UIBezierPath(
            arcCenter: center,
            radius: radius,
            startAngle: -.pi / 2,
            endAngle: .pi,
            clockwise: true
        )
        shapeLayer.path = path.cgPath
        CATransaction.commit()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        syncAnimationState()
    }

    func startAnimating() {
        isAnimating = true
        isHidden = false
        syncAnimationState()
    }

    func stopAnimating() {
        isAnimating = false
        shapeLayer.removeAnimation(forKey: Self.rotationAnimationKey)
        if hidesWhenStopped {
            isHidden = true
        }
    }

    private func updateStrokeColor() {
        shapeLayer.strokeColor = color.resolvedColor(with: traitCollection).cgColor
    }

    private var shouldRunAnimation: Bool {
        isAnimating
            && window != nil
            && !isHidden
            && !isExternallyPaused
            && !isAppInBackground
            && !UIAccessibility.isReduceMotionEnabled
    }

    private func syncAnimationState() {
        guard shouldRunAnimation else {
            shapeLayer.removeAnimation(forKey: Self.rotationAnimationKey)
            return
        }
        guard shapeLayer.animation(forKey: Self.rotationAnimationKey) == nil else { return }
        let anim = CABasicAnimation(keyPath: "transform.rotation.z")
        anim.fromValue = 0.0
        anim.toValue = Double.pi * 2.0
        anim.duration = 0.9
        anim.repeatCount = .infinity
        anim.timingFunction = CAMediaTimingFunction(name: .linear)
        anim.isRemovedOnCompletion = false
        // Cap small spinning indicators to 30-60Hz so a 14pt arc never locks ProMotion displays at 120Hz.
        anim.preferredFrameRateRange = CAFrameRateRange(minimum: 20, maximum: 60, preferred: 30)
        shapeLayer.add(anim, forKey: Self.rotationAnimationKey)
    }
}

/// Drop-in SwiftUI replacement for indeterminate `ProgressView()`, matching Web v3's Lucide `Loader2` spinner.
struct WebSpinner: View {
    @Environment(\.aaAnimationsPaused) private var isPaused

    var size: CGFloat = 16
    var color: Color = .secondary
    var strokeWidth: CGFloat? = nil

    var body: some View {
        WebSpinnerRepresentable(size: size, uiColor: UIColor(color), strokeWidth: strokeWidth, isPaused: isPaused)
            .frame(width: size, height: size)
            .accessibilityElement()
            .accessibilityLabel("加载中")
    }
}

private struct WebSpinnerRepresentable: UIViewRepresentable {
    let size: CGFloat
    let uiColor: UIColor
    let strokeWidth: CGFloat?
    let isPaused: Bool

    func makeUIView(context: Context) -> WebSpinnerView {
        let view = WebSpinnerView(size: size, color: uiColor, strokeWidth: strokeWidth)
        view.hidesWhenStopped = false
        view.isExternallyPaused = isPaused
        view.startAnimating()
        return view
    }

    func updateUIView(_ uiView: WebSpinnerView, context: Context) {
        uiView.spinnerSize = size
        uiView.strokeWidth = strokeWidth
        uiView.color = uiColor
        uiView.isExternallyPaused = isPaused
        if !uiView.isAnimating {
            uiView.startAnimating()
        }
    }
}
