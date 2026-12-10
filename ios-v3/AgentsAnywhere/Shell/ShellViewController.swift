// Iconic v2 / v3poc card slide-over left drawer + iPad split view.
// Touch ownership invariant: NO gesture recognizer is ever attached to an ancestor of the WKWebView.
// On phones, opening happens strictly via a 20pt sibling strip on the left edge (or the native top-left
// Liquid Glass menu button), so horizontal scrolling inside WebView code blocks and tables stays 100% native.

import SwiftUI
import UIKit

final class ShellViewController: UIViewController, UIGestureRecognizerDelegate {
    static let edgeWidth: CGFloat = 20
    private static let revealFraction: CGFloat = 0.78
    private static let sidebarClosedScale: CGFloat = 0.95

    let model: AppModel
    private let webHost = NativeWebViewHost()
    private let pageVC: EmbeddedWebPageViewController
    private let navigation: UINavigationController
    private var sidebarHost: UIHostingController<SidebarView>!

    private let cardView = UIView()
    private let cardShadow = UIView()
    private let cardClip = UIView()
    private let sidebarDim = UIView()
    private let edgeStrip = UIView()
    private let closeArea = UIView()

    private(set) var isOpen = false
    private var progress: CGFloat = 0
    private var dragStart: CGFloat?
    private var animator: UIViewPropertyAnimator?
    private var lastSyncedDestination: MainDestination?
    #if DEBUG
    private var didApplyDebugSidebar = false
    #endif

    private var isSplit: Bool { traitCollection.horizontalSizeClass == .regular }
    private var revealWidth: CGFloat { max(view.bounds.width * Self.revealFraction, 1) }
    private var splitSidebarWidth: CGFloat { min(340, max(260, view.bounds.width * 0.30)) }

    init(model: AppModel) {
        self.model = model
        self.pageVC = EmbeddedWebPageViewController(model: model, webHost: webHost)
        self.navigation = UINavigationController(rootViewController: pageVC)
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        pageVC.onMenuTapped = { [weak self] in
            self?.setOpen(true, animated: true)
        }

        sidebarHost = UIHostingController(rootView: SidebarView(
            model: model,
            onSelectDestination: { [weak self] dest in
                guard let self else { return }
                self.model.destination = dest
                self.syncDestination()
                if !self.isSplit {
                    self.setOpen(false, animated: true)
                }
            }
        ))
        sidebarHost.safeAreaRegions = []
        sidebarHost.view.backgroundColor = .systemBackground
        addChild(sidebarHost)
        view.addSubview(sidebarHost.view)
        sidebarHost.didMove(toParent: self)

        sidebarDim.backgroundColor = .systemBackground
        sidebarDim.isUserInteractionEnabled = false
        view.addSubview(sidebarDim)

        cardShadow.backgroundColor = .clear
        cardShadow.layer.shadowColor = UIColor.black.cgColor
        cardShadow.layer.shadowOpacity = 0.28
        cardShadow.layer.shadowRadius = 18
        cardShadow.layer.shadowOffset = CGSize(width: -3, height: 0)
        cardShadow.isUserInteractionEnabled = false
        cardView.addSubview(cardShadow)

        cardClip.clipsToBounds = true
        cardClip.backgroundColor = .systemBackground
        cardView.addSubview(cardClip)

        navigation.interactivePopGestureRecognizer?.isEnabled = false
        navigation.navigationBar.tintColor = .label
        navigation.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        addChild(navigation)
        cardClip.addSubview(navigation.view)
        navigation.didMove(toParent: self)

        view.addSubview(cardView)

        let openPan = UIPanGestureRecognizer(target: self, action: #selector(handleEdgePan(_:)))
        openPan.delegate = self
        edgeStrip.backgroundColor = .clear
        edgeStrip.addGestureRecognizer(openPan)
        view.addSubview(edgeStrip)

        let closePan = UIPanGestureRecognizer(target: self, action: #selector(handleClosePan(_:)))
        closePan.delegate = self
        let closeTap = UITapGestureRecognizer(target: self, action: #selector(handleCloseTap))
        closeArea.backgroundColor = .clear
        closeArea.addGestureRecognizer(closePan)
        closeArea.addGestureRecognizer(closeTap)
        view.addSubview(closeArea)

        syncDestination()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layoutFrames()
        applyProgress(progress)
    }

    #if DEBUG
    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !didApplyDebugSidebar && DebugLaunch.shouldOpenSidebarOnLaunch && !isSplit {
            didApplyDebugSidebar = true
            setOpen(true, animated: false)
        }
    }
    #endif

    func syncDestination() {
        guard lastSyncedDestination != model.destination else { return }
        lastSyncedDestination = model.destination
        pageVC.configure(for: model.destination, showsMenuButton: !isSplit)
    }

    private func layoutFrames() {
        let bounds = view.bounds
        if isSplit {
            let sw = splitSidebarWidth
            sidebarHost.view.transform = .identity
            sidebarHost.view.frame = CGRect(x: 0, y: 0, width: sw, height: bounds.height)
            sidebarDim.alpha = 0
            cardView.frame = CGRect(x: sw, y: 0, width: bounds.width - sw, height: bounds.height)
            cardShadow.frame = cardView.bounds
            cardShadow.layer.shadowPath = nil
            cardClip.frame = cardView.bounds
            cardClip.layer.cornerRadius = 0
            navigation.view.frame = cardClip.bounds
            edgeStrip.isHidden = true
            closeArea.isHidden = true
            pageVC.configure(for: model.destination, showsMenuButton: false)
        } else {
            sidebarHost.view.frame = CGRect(x: 0, y: 0, width: revealWidth, height: bounds.height)
            sidebarDim.frame = sidebarHost.view.frame
            edgeStrip.isHidden = isOpen
            edgeStrip.frame = CGRect(x: 0, y: view.safeAreaInsets.top, width: Self.edgeWidth, height: bounds.height - view.safeAreaInsets.top)
            closeArea.isHidden = !isOpen
            closeArea.frame = CGRect(x: revealWidth, y: 0, width: bounds.width - revealWidth, height: bounds.height)
            pageVC.configure(for: model.destination, showsMenuButton: true)
        }
    }

    private func applyProgress(_ p: CGFloat) {
        guard !isSplit else { return }
        let clamped = max(0, min(1, p))
        progress = clamped
        let bounds = view.bounds
        let xOffset = revealWidth * clamped
        cardView.frame = CGRect(x: xOffset, y: 0, width: bounds.width, height: bounds.height)
        cardShadow.frame = cardView.bounds
        cardClip.frame = cardView.bounds
        navigation.view.frame = cardClip.bounds

        let radius = clamped > 0.001 ? 24 * clamped : 0
        cardClip.layer.cornerRadius = radius
        cardShadow.layer.shadowOpacity = Float(0.28 * clamped)
        cardShadow.layer.shadowPath = UIBezierPath(roundedRect: cardView.bounds, cornerRadius: radius).cgPath

        let scale = Self.sidebarClosedScale + (1 - Self.sidebarClosedScale) * clamped
        sidebarHost.view.transform = CGAffineTransform(scaleX: scale, y: scale)
        sidebarDim.alpha = 0.25 * (1 - clamped)
    }

    func setOpen(_ open: Bool, animated: Bool) {
        guard !isSplit else { return }
        isOpen = open
        edgeStrip.isHidden = open
        closeArea.isHidden = !open
        let target: CGFloat = open ? 1 : 0
        animator?.stopAnimation(true)
        if animated {
            let anim = UIViewPropertyAnimator(duration: 0.34, dampingRatio: 0.88) {
                self.applyProgress(target)
            }
            animator = anim
            anim.startAnimation()
        } else {
            applyProgress(target)
        }
    }

    @objc private func handleEdgePan(_ recognizer: UIPanGestureRecognizer) {
        handlePan(recognizer, initialProgress: 0)
    }

    @objc private func handleClosePan(_ recognizer: UIPanGestureRecognizer) {
        handlePan(recognizer, initialProgress: 1)
    }

    @objc private func handleCloseTap() {
        setOpen(false, animated: true)
    }

    private func handlePan(_ recognizer: UIPanGestureRecognizer, initialProgress: CGFloat) {
        let tx = recognizer.translation(in: view).x
        let vx = recognizer.velocity(in: view).x
        switch recognizer.state {
        case .began:
            animator?.stopAnimation(true)
            dragStart = progress
        case .changed:
            let base = dragStart ?? initialProgress
            applyProgress(base + tx / revealWidth)
        case .ended, .cancelled:
            let projected = progress + (vx / revealWidth) * 0.14
            setOpen(projected > 0.45, animated: true)
            dragStart = nil
        default:
            break
        }
    }
}
