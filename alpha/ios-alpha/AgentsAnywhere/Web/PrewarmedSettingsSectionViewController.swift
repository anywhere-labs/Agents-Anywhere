// Parking container & pushed section ViewController hosting `PrewarmedSettingsWebHost` with seamless snapshots.

import AAClientCore
import SwiftUI
import UIKit
import WebKit

/// Invisible full-bounds parking host placed behind a sheet's root list so its `PrewarmedSettingsWebHost`
/// finishes loading & hydrating Web data while the user looks at Level 0, yielding instant 0ms Level-1 pushes.
struct SettingsWebPrewarmAnchor: UIViewRepresentable {
    let host: PrewarmedSettingsWebHost
    let initialRoute: BridgeRoute

    func makeUIView(context: Context) -> ParkingContainerView {
        ParkingContainerView(host: host, initialRoute: initialRoute)
    }

    func updateUIView(_ uiView: ParkingContainerView, context: Context) {
        uiView.prewarmIfPossible()
    }

    final class ParkingContainerView: UIView {
        private let host: PrewarmedSettingsWebHost
        private let initialRoute: BridgeRoute
        private var didPrewarm = false

        init(host: PrewarmedSettingsWebHost, initialRoute: BridgeRoute) {
            self.host = host
            self.initialRoute = initialRoute
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            backgroundColor = .clear
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func layoutSubviews() {
            super.layoutSubviews()
            prewarmIfPossible()
        }

        func prewarmIfPossible() {
            guard !didPrewarm, bounds.width > 0, bounds.height > 0 else { return }
            didPrewarm = true
            host.prewarm(in: self, traitCollection: traitCollection, initialRoute: initialRoute)
        }
    }
}

/// Reusable pushed Level-1 ViewController hosting a `PrewarmedSettingsWebHost` for any headerless Web settings section.
struct PrewarmedSettingsSectionWebContainer: UIViewControllerRepresentable {
    let host: PrewarmedSettingsWebHost
    let route: BridgeRoute

    func makeUIViewController(context: Context) -> PrewarmedSettingsSectionViewController {
        PrewarmedSettingsSectionViewController(host: host, route: route)
    }

    func updateUIViewController(_ uiViewController: PrewarmedSettingsSectionViewController, context: Context) {
        uiViewController.updateRoute(route)
    }
}

final class PrewarmedSettingsSectionViewController: UIViewController {
    private let host: PrewarmedSettingsWebHost
    private var route: BridgeRoute
    private let loadingSpinner = WebSpinnerView(size: 20, color: .secondaryLabel)
    private(set) var snapshotOverlay: UIView?
    private(set) var restoredScrollOffsetY: CGFloat?
    private var didAlignInitialTopScroll = false
    private var pendingSnapshotClearWorkItem: DispatchWorkItem?

    init(host: PrewarmedSettingsWebHost, route: BridgeRoute) {
        self.host = host
        self.route = route
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = PrewarmedSettingsWebHost.webCanvasBackgroundColor

        loadingSpinner.hidesWhenStopped = true
        loadingSpinner.color = .secondaryLabel
        loadingSpinner.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(loadingSpinner)
        NSLayoutConstraint.activate([
            loadingSpinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            loadingSpinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
        ])
        if !host.isMounted {
            loadingSpinner.startAnimating()
        }
        host.notifyWhenMounted { [weak self] in
            self?.loadingSpinner.stopAnimating()
        }

        registerForTraitChanges([UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.view.backgroundColor = PrewarmedSettingsWebHost.webCanvasBackgroundColor
            if self.host.isOwned(by: self) {
                self.host.updateTheme(traitCollection: self.traitCollection, bottomInset: Double(self.view.safeAreaInsets.bottom))
            }
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        if let tc = transitionCoordinator, tc.isInteractive {
            // Keep our crisp snapshot visible during interactive edge swipe-back so the top VC keeps
            // the live WKWebView undisturbed while dragging — only claim it once the pop commits.
            tc.animate(alongsideTransition: nil) { [weak self] context in
                guard let self, !context.isCancelled else { return }
                self.attachLiveWebView()
            }
            return
        }
        attachLiveWebView()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if !host.isOwned(by: self) {
            attachLiveWebView()
        }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        if host.isOwned(by: self) {
            host.updateTheme(traitCollection: traitCollection, bottomInset: Double(view.safeAreaInsets.bottom))
            if restoredScrollOffsetY == nil, !didAlignInitialTopScroll, host.alignInitialTopScrollIfNeeded(for: self) {
                didAlignInitialTopScroll = true
            }
        }
    }

    func markInitialTopScrollAligned() {
        didAlignInitialTopScroll = true
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isMovingFromParent {
            clearSnapshotImmediately()
            host.parkIfOwned(by: self)
        }
    }

    func updateRoute(_ next: BridgeRoute) {
        route = next
        if host.isOwned(by: self) {
            host.syncRoute(next)
        }
    }

    func captureSnapshot(of webView: WKWebView) {
        restoredScrollOffsetY = webView.scrollView.contentOffset.y
        clearSnapshotImmediately()
        guard let snap = webView.snapshotView(afterScreenUpdates: false) else { return }
        snap.frame = view.bounds
        snap.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        snap.isUserInteractionEnabled = false
        view.insertSubview(snap, belowSubview: loadingSpinner)
        snapshotOverlay = snap
    }

    func scheduleSnapshotClear(after delay: TimeInterval) {
        pendingSnapshotClearWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            self?.clearSnapshotImmediately()
        }
        pendingSnapshotClearWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    func clearSnapshotImmediately() {
        pendingSnapshotClearWorkItem?.cancel()
        pendingSnapshotClearWorkItem = nil
        snapshotOverlay?.removeFromSuperview()
        snapshotOverlay = nil
    }

    private func attachLiveWebView() {
        host.attach(to: self, below: loadingSpinner, route: route)
        if host.isMounted {
            loadingSpinner.stopAnimating()
        }
    }
}
