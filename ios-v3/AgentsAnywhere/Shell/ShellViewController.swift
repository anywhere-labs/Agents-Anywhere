// Native `UISplitViewController(style: .doubleColumn)` shell host:
// - Uses UIKit's native sidebar capability (`!isCollapsed` / `splitViewControllerLayoutEnvironment == .expanded`)
//   so EVERY device, orientation, foldable posture, and resizable window that supports a native sidebar
//   (iPad fullscreen/windowed, unfolded foldable / iPhone Duo, iPhone Pro Max landscape) renders the
//   system Liquid Glass sidebar (`.primary` + `.secondary`) and NEVER mounts the mobile slide-over drawer.
// - Whenever the system collapses the split view (`isCollapsed == true`: iPhone portrait, compact iPhone
//   landscape, folded foldable, narrow iPad Split View / Slide Over), UIKit automatically displays `.compact`
//   hosting V2's concentric `SidebarDrawer(.drawer)`.
// - Keeps strictly ONE persistent `EmbeddedWebPageViewController` (and its single `WKWebView`, active
//   `ConversationModel`, and `NewSessionController`) across collapse <-> expand transitions by seamlessly
//   reparenting it between `secondaryNav` and `compactNav`, never dropping live streams or drafts.
// - Full-bleed edge-to-edge layout (`ignoresSafeArea()`) so `WKWebView` scrolls smoothly behind the
//   translucent Liquid Glass top bar and bottom composer with zero opaque top band or bottom clipping.

import AAClientCore
import Observation
import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass

struct ShellView: View {
    @Environment(NavigationStore.self) private var navigation
    @Environment(WorkspaceStore.self) private var workspace
    @Environment(SettingsStore.self) private var settings
    @Environment(ConversationStore.self) private var conversation
    @Environment(\.aaLiveActivity) private var liveActivity
    @Environment(\.aaTelemetry) private var telemetry

    var body: some View {
        ShellSplitHost(
            navigation: navigation,
            workspace: workspace,
            settings: settings,
            conversation: conversation,
            liveActivity: liveActivity!,
            telemetry: telemetry!,
            destination: navigation.destination
        )
        .ignoresSafeArea()
    }
}

private struct ShellSplitHost: UIViewControllerRepresentable {
    let navigation: NavigationStore
    let workspace: WorkspaceStore
    let settings: SettingsStore
    let conversation: ConversationStore
    let liveActivity: LiveActivityCoordinator
    let telemetry: TelemetryReporter
    let destination: MainDestination

    func makeUIViewController(context: Context) -> ShellSplitViewController {
        let split = ShellSplitViewController(
            navigation: navigation,
            workspace: workspace,
            settings: settings,
            conversation: conversation,
            liveActivity: liveActivity,
            telemetry: telemetry
        )
        split.apply(destination: destination)
        return split
    }

    func updateUIViewController(_ uiViewController: ShellSplitViewController, context: Context) {
        uiViewController.apply(destination: destination)
    }
}

@MainActor
@Observable
private final class CompactDrawerState {
    var isOpen = false
    var hasVerticalBar = false
}

@MainActor
@Observable
private final class PrimarySidebarLayoutMetrics {
    var extraLeadingInset: CGFloat = 0
    var extraTopInset: CGFloat = 0
}

final class ShellSplitViewController: UISplitViewController, UISplitViewControllerDelegate {
    private let navigation: NavigationStore
    private let workspace: WorkspaceStore
    private let settings: SettingsStore
    private let conversation: ConversationStore
    private let webHost = NativeWebViewHost(opaqueBackground: true)
    private let pageVC: EmbeddedWebPageViewController
    private let secondaryNav: UINavigationController
    private let compactNav: UINavigationController
    private let drawerState = CompactDrawerState()
    private let primarySidebarMetrics = PrimarySidebarLayoutMetrics()
    private weak var primaryHostingView: UIView?
    private var lastDestination: MainDestination?
    private var isSplitTouchProbeLocked = false
    private var splitTouchProbe: SplitHorizontalScrollTouchProbe?
    #if DEBUG
    private var didApplyDebugSidebar = false
    #endif

    init(
        navigation: NavigationStore,
        workspace: WorkspaceStore,
        settings: SettingsStore,
        conversation: ConversationStore,
        liveActivity: LiveActivityCoordinator,
        telemetry: TelemetryReporter
    ) {
        self.navigation = navigation
        self.workspace = workspace
        self.settings = settings
        self.conversation = conversation
        self.pageVC = EmbeddedWebPageViewController(
            navigation: navigation,
            workspace: workspace,
            settings: settings,
            conversation: conversation,
            liveActivity: liveActivity,
            telemetry: telemetry,
            webHost: webHost
        )
        self.secondaryNav = Self.makeContentNavigationController()
        self.compactNav = Self.makeContentNavigationController()
        super.init(style: .doubleColumn)
        self.delegate = self
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private static func makeContentNavigationController() -> UINavigationController {
        let nav = UINavigationController()
        nav.interactivePopGestureRecognizer?.isEnabled = false
        nav.interactiveContentPopGestureRecognizer?.isEnabled = false
        nav.navigationBar.tintColor = .label
        return nav
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground

        primaryBackgroundStyle = .sidebar
        preferredSplitBehavior = .automatic
        preferredDisplayMode = .automatic
        preferredPrimaryColumnWidth = 312
        minimumPrimaryColumnWidth = 280
        maximumPrimaryColumnWidth = 360
        presentsWithGesture = true
        // `EmbeddedWebPageViewController` supplies one unified Liquid Glass sidebar toggle button
        // across all 4 destinations so there are never duplicate sidebar buttons.
        displayModeButtonVisibility = .never

        pageVC.onMenuTapped = { [weak self] in
            self?.handleMenuToggle()
        }
        webHost.onHorizontalGestureLockChanged = { [weak self] _ in
            self?.syncSplitPresentsWithGesture()
        }

        let probe = SplitHorizontalScrollTouchProbe(
            shouldProbe: { [weak self] in
                guard let self else { return false }
                return !self.isCollapsed && self.displayMode == .secondaryOnly
            },
            onLockChanged: { [weak self] locked in
                guard let self else { return }
                if self.isSplitTouchProbeLocked != locked {
                    self.isSplitTouchProbeLocked = locked
                    self.syncSplitPresentsWithGesture()
                }
            }
        )
        view.addGestureRecognizer(probe)
        self.splitTouchProbe = probe

        // 1. `.primary` — Native iPadOS / Foldable / Regular-Landscape Liquid Glass Sidebar
        let primaryHost = UIHostingController(
            rootView: NativePrimarySidebarView(
                navigation: navigation,
                workspace: workspace,
                settings: settings,
                metrics: primarySidebarMetrics,
                onSelectDestination: { [weak self] dest in
                    self?.handleSidebarDestinationSelected(dest, fromCompactDrawer: false)
                }
            )
        )
        primaryHost.view.backgroundColor = .clear
        self.primaryHostingView = primaryHost.view
        let primaryNav = UINavigationController(rootViewController: primaryHost)
        primaryNav.setNavigationBarHidden(true, animated: false)
        primaryNav.view.backgroundColor = .clear
        setViewController(primaryNav, for: .primary)

        // 2. `.secondary` — Persistent full-bleed Detail Navigation Controller
        setViewController(secondaryNav, for: .secondary)

        // 3. `.compact` — Concentric Slide-Over Drawer (ONLY mounted by UIKit when `isCollapsed == true`)
        let compactHost = CompactDrawerHostingController(
            compactNav: compactNav,
            rootView: CompactDrawerShellView(
                navigation: navigation,
                workspace: workspace,
                settings: settings,
                conversation: conversation,
                drawerState: drawerState,
                compactNav: compactNav,
                isHorizontalGestureLocked: { [weak webHost] in
                    webHost?.isHorizontalGestureLocked ?? false
                },
                onSelectDestination: { [weak self] dest in
                    self?.handleSidebarDestinationSelected(dest, fromCompactDrawer: true)
                },
                onObscuresDetailChanged: { [weak self] obscures in
                    self?.pageVC.setCompactDrawerObscuringDetail(obscures)
                }
            )
        )
        compactHost.view.backgroundColor = .systemBackground
        setViewController(compactHost, for: .compact)

        attachPageViewController(collapsed: isCollapsed)

        registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) { (self: Self, _) in
            self.syncPreferredDisplayBehavior()
            self.attachPageViewController(collapsed: self.isCollapsed)
            self.updatePrimarySidebarMetrics()
        }
        if #available(iOS 27.1, *) {
            registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (self: Self, _) in
                self.updatePrimarySidebarMetrics()
            }
        }
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        syncPreferredDisplayBehavior()
        attachPageViewController(collapsed: isCollapsed)
        updatePrimarySidebarMetrics()
        #if DEBUG
        if !didApplyDebugSidebar && DebugLaunch.shouldOpenSidebarOnLaunch {
            didApplyDebugSidebar = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) { [weak self] in
                guard let self else { return }
                if self.isCollapsed {
                    self.drawerState.isOpen = true
                } else {
                    self.show(.primary)
                }
            }
        }
        #endif
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        attachPageViewController(collapsed: isCollapsed)
        updatePrimarySidebarMetrics()
        updatePageSplitPresentation(displayModeOverride: nil)
    }

    private func updatePrimarySidebarMetrics() {
        var hasVerticalBar = false
        if #available(iOS 27.1, *) {
            hasVerticalBar = traitCollection.verticalBarEdge != .unspecified
        }
        if drawerState.hasVerticalBar != hasVerticalBar {
            drawerState.hasVerticalBar = hasVerticalBar
        }
        var cornerGuideDelta: CGFloat = 0
        if let primaryView = primaryHostingView {
            let guide = primaryView.layoutGuide(for: .safeArea(cornerAdaptation: .horizontal))
            cornerGuideDelta = max(0, guide.layoutFrame.minX - primaryView.safeAreaInsets.left)
        }
        // On vertical-bar foldables (e.g. iPhone Duo unfolded), the sidebar header sits at y≈0 with
        // no top status bar directly inside a deep physical display corner; shift it right & down
        // slightly so the italic wordmark clears the curved bezel and aligns with the `+ 新对话` glyph.
        let nextLeading: CGFloat = hasVerticalBar ? max(cornerGuideDelta, 12) : 0
        let nextTop: CGFloat = hasVerticalBar ? 6 : 0
        if abs(primarySidebarMetrics.extraLeadingInset - nextLeading) > 0.5 {
            primarySidebarMetrics.extraLeadingInset = nextLeading
        }
        if abs(primarySidebarMetrics.extraTopInset - nextTop) > 0.5 {
            primarySidebarMetrics.extraTopInset = nextTop
        }
    }

    func apply(destination: MainDestination) {
        guard lastDestination != destination else { return }
        lastDestination = destination
        isSplitTouchProbeLocked = false
        webHost.resetHorizontalGestureLock()
        syncSplitPresentsWithGesture()
        if isViewLoaded {
            pageVC.loadViewIfNeeded()
            pageVC.configure(for: destination)
        }
        if isCollapsed && drawerState.isOpen {
            drawerState.isOpen = false
        }
    }

    // MARK: - Sidebar Toggle & Keyboard Shortcuts

    private func handleMenuToggle() {
        if isCollapsed {
            drawerState.isOpen.toggle()
        } else {
            togglePrimarySidebar()
        }
    }

    private func togglePrimarySidebar() {
        if isShowing(.primary) {
            hide(.primary)
        } else {
            show(.primary)
        }
    }

    @objc override func toggleSidebar(_ sender: Any?) {
        handleMenuToggle()
    }

    override var keyCommands: [UIKeyCommand]? {
        [
            UIKeyCommand(
                title: "切换侧边栏",
                action: #selector(toggleSidebar(_:)),
                input: "s",
                modifierFlags: [.command, .alternate]
            ),
            UIKeyCommand(
                title: "新对话",
                action: #selector(handleNewSessionShortcut),
                input: "n",
                modifierFlags: [.command]
            ),
            UIKeyCommand(
                title: "设置",
                action: #selector(handleSettingsShortcut),
                input: ",",
                modifierFlags: [.command]
            ),
        ]
    }

    @objc private func handleNewSessionShortcut() {
        navigation.destination = .newSession()
        apply(destination: navigation.destination)
    }

    @objc private func handleSettingsShortcut() {
        navigation.showingSettings = true
    }

    private func handleSidebarDestinationSelected(_ dest: MainDestination, fromCompactDrawer: Bool) {
        navigation.destination = dest
        apply(destination: dest)
        if fromCompactDrawer {
            drawerState.isOpen = false
        } else if !isCollapsed && displayMode == .oneOverSecondary {
            hide(.primary)
        }
    }

    private func syncPreferredDisplayBehavior() {
        // In compact-height regular-width environments (e.g. iPhone Pro Max landscape), use overlay split
        // behavior so the native sidebar never crushes the short vertical canvas when closed, while opening
        // cleanly over detail when invoked. On regular-height iPads / unfolded foldables, `.automatic`
        // tiles in wide landscape and overlays gracefully in narrow portrait windows.
        if traitCollection.verticalSizeClass == .compact {
            if preferredSplitBehavior != .overlay {
                preferredSplitBehavior = .overlay
            }
            if preferredDisplayMode != .secondaryOnly {
                preferredDisplayMode = .secondaryOnly
            }
        } else {
            if preferredSplitBehavior != .automatic {
                preferredSplitBehavior = .automatic
            }
            if preferredDisplayMode != .automatic {
                preferredDisplayMode = .automatic
            }
        }
    }

    // MARK: - Single Persistent `EmbeddedWebPageViewController` Reparenting

    private func attachPageViewController(collapsed: Bool) {
        let targetNav = collapsed ? compactNav : secondaryNav
        let otherNav = collapsed ? secondaryNav : compactNav

        if targetNav.viewControllers.first !== pageVC {
            if otherNav.viewControllers.contains(where: { $0 === pageVC }) {
                otherNav.setViewControllers([], animated: false)
            }
            pageVC.loadViewIfNeeded()
            targetNav.setViewControllers([pageVC], animated: false)
            if let dest = lastDestination {
                pageVC.configure(for: dest)
            }
        }
        updatePageSplitPresentation(displayModeOverride: nil)
    }

    private func updatePageSplitPresentation(displayModeOverride: UISplitViewController.DisplayMode?) {
        let expanded = !isCollapsed
        let effectiveMode = displayModeOverride ?? displayMode
        let isPrimaryTiled = expanded && (effectiveMode == .oneBesideSecondary)
        pageVC.updateSplitPresentation(isExpandedSplit: expanded, isPrimaryTiled: isPrimaryTiled)
        syncSplitPresentsWithGesture(displayModeOverride: displayModeOverride)
    }

    /// Suppresses `UISplitViewController`'s sidebar-reveal swipe gesture ONLY when the primary column
    /// is hidden (`displayMode == .secondaryOnly`) and the active touch started inside a horizontally
    /// right-scrolled WebView region (Markdown table / code block), restoring `presentsWithGesture = true`
    /// immediately on touch end or column change.
    private func syncSplitPresentsWithGesture(displayModeOverride: UISplitViewController.DisplayMode? = nil) {
        let effectiveMode = displayModeOverride ?? displayMode
        let shouldSuppress = !isCollapsed
            && effectiveMode == .secondaryOnly
            && (isSplitTouchProbeLocked || webHost.isHorizontalGestureLocked)
        let desired = !shouldSuppress
        if presentsWithGesture != desired {
            presentsWithGesture = desired
        }
    }

    // MARK: - `UISplitViewControllerDelegate`

    func splitViewControllerDidCollapse(_ svc: UISplitViewController) {
        drawerState.isOpen = false
        isSplitTouchProbeLocked = false
        syncSplitPresentsWithGesture()
        attachPageViewController(collapsed: true)
    }

    func splitViewControllerDidExpand(_ svc: UISplitViewController) {
        drawerState.isOpen = false
        isSplitTouchProbeLocked = false
        pageVC.setCompactDrawerObscuringDetail(false)
        syncPreferredDisplayBehavior()
        attachPageViewController(collapsed: false)
    }

    func splitViewController(
        _ svc: UISplitViewController,
        willChangeTo displayMode: UISplitViewController.DisplayMode
    ) {
        if displayMode != .secondaryOnly {
            isSplitTouchProbeLocked = false
        }
        updatePageSplitPresentation(displayModeOverride: displayMode)
    }

    func splitViewController(_ svc: UISplitViewController, didShow column: UISplitViewController.Column) {
        if column == .primary {
            isSplitTouchProbeLocked = false
            updatePageSplitPresentation(displayModeOverride: nil)
        }
    }

    func splitViewController(_ svc: UISplitViewController, didHide column: UISplitViewController.Column) {
        if column == .primary {
            isSplitTouchProbeLocked = false
            updatePageSplitPresentation(displayModeOverride: nil)
        }
    }
}

/// Passive touch-down probe for expanded `UISplitViewController`: synchronously detects whether a touch
/// landed inside a right-scrolled nested `UIScrollView` (e.g. `WKChildScrollView`) without ever entering
/// `.began`/`.recognized` or delaying/canceling any other recognizer.
private final class SplitHorizontalScrollTouchProbe: UIGestureRecognizer, UIGestureRecognizerDelegate {
    private let shouldProbe: () -> Bool
    private let onLockChanged: (Bool) -> Void
    private var isLocked = false

    init(
        shouldProbe: @escaping () -> Bool,
        onLockChanged: @escaping (Bool) -> Void
    ) {
        self.shouldProbe = shouldProbe
        self.onLockChanged = onLockChanged
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
        delegate = self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        guard shouldProbe(), let view, let touch = touches.first else {
            updateLock(false)
            state = .failed
            return
        }
        let point = touch.location(in: view)
        let hitScrollableLeft = NestedHorizontalScrollProbe.hasScrollableLeftScrollView(at: point, in: view)
        updateLock(hitScrollableLeft)
        if !hitScrollableLeft {
            state = .failed
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesEnded(touches, with: event)
        let remaining = event.allTouches?.contains {
            !touches.contains($0) && ($0.phase == .began || $0.phase == .moved || $0.phase == .stationary)
        } ?? false
        if !remaining {
            updateLock(false)
            state = .failed
        }
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesCancelled(touches, with: event)
        updateLock(false)
        state = .failed
    }

    override func reset() {
        super.reset()
        updateLock(false)
    }

    private func updateLock(_ next: Bool) {
        guard isLocked != next else { return }
        isLocked = next
        onLockChanged(next)
    }

    func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        true
    }
}

// MARK: - Native `.primary` Sidebar View (iPadOS / Foldable / Regular Landscape)

private struct NativePrimarySidebarView: View {
    @Bindable var navigation: NavigationStore
    @Bindable var workspace: WorkspaceStore
    @Bindable var settings: SettingsStore
    @Bindable var metrics: PrimarySidebarLayoutMetrics
    let onSelectDestination: (MainDestination) -> Void

    var body: some View {
        SidebarView(
            navigation: navigation,
            workspace: workspace,
            settings: settings,
            safeAreaInsets: EdgeInsets(),
            onSelectDestination: onSelectDestination
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .scrollEdgeEffectStyle(.soft, for: .top)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .safeAreaBar(edge: .top, spacing: 0) {
            ChatSidebarHeaderView(
                extraLeadingInset: metrics.extraLeadingInset,
                extraTopInset: metrics.extraTopInset
            )
        }
        .environment(\.sidebarDrawerPresentation, .nativeSidebar)
        .ignoresSafeArea(.keyboard)
    }
}

// MARK: - Compact `.compact` Concentric Drawer Shell (iPhone Portrait / Compact Width Only)

private final class CompactDrawerHostingController: UIHostingController<CompactDrawerShellView> {
    private weak var compactNav: UINavigationController?

    init(compactNav: UINavigationController, rootView: CompactDrawerShellView) {
        self.compactNav = compactNav
        super.init(rootView: rootView)
    }

    @available(*, unavailable)
    required init?(coder aDecoder: NSCoder) { fatalError() }

    @available(iOS 27.1, *)
    override var childForPreferredVerticalBarBehavior: UIViewController? {
        compactNav
    }
}

private struct CompactDrawerShellView: View {
    @Bindable var navigation: NavigationStore
    @Bindable var workspace: WorkspaceStore
    @Bindable var settings: SettingsStore
    let conversation: ConversationStore
    @Bindable var drawerState: CompactDrawerState
    let compactNav: UINavigationController
    let isHorizontalGestureLocked: () -> Bool
    let onSelectDestination: (MainDestination) -> Void
    let onObscuresDetailChanged: (Bool) -> Void

    var body: some View {
        // Never read `drawerState.isOpen` directly in `body` (passing `$drawerState.isOpen`
        // keeps `CompactDrawerShellView`, `SidebarDrawer`, and `SidebarView` completely idle
        // on Frame 0 when toggling the drawer). Pause spinners and defer stale metadata refresh
        // via drawer environment inside the drawer so the 120Hz open spring stays unobstructed.
        SidebarDrawer(
            isOpen: $drawerState.isOpen,
            presentation: .drawer,
            configuration: .chat,
            overlayMode: drawerState.hasVerticalBar,
            isHorizontalGestureLocked: isHorizontalGestureLocked
        ) { _ in
            ChatSidebarHeaderView()
        } sidebar: { safeAreaInsets in
            SidebarView(
                navigation: navigation,
                workspace: workspace,
                settings: settings,
                safeAreaInsets: safeAreaInsets,
                onSelectDestination: onSelectDestination
            )
            .modifier(CompactDrawerSettledRefreshBridge(onSettledOpen: {
                workspace.refreshSidebarMetadataIfStale(conversation: conversation)
            }))
        } content: { _ in
            PersistentNavigationContainer(navigationController: compactNav)
                .modifier(CompactDrawerObscureBridge(onChanged: onObscuresDetailChanged))
        }
        .ignoresSafeArea(.keyboard)
    }
}

private struct CompactDrawerSettledRefreshBridge: ViewModifier {
    @Environment(\.sidebarDrawerObscuresDetail) private var obscuresDetail
    @Environment(\.sidebarDrawerIsTransitioning) private var isTransitioning
    @State private var wasSettledOpen = false
    let onSettledOpen: () -> Void

    private var isSettledOpen: Bool {
        obscuresDetail && !isTransitioning
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: isSettledOpen) { _, settledOpen in
                if settledOpen && !wasSettledOpen {
                    onSettledOpen()
                }
                wasSettledOpen = settledOpen
            }
    }
}

private struct CompactDrawerObscureBridge: ViewModifier {
    @Environment(\.sidebarDrawerObscuresDetail) private var obscuresDetail
    let onChanged: (Bool) -> Void

    func body(content: Content) -> some View {
        content
            .onAppear { onChanged(obscuresDetail) }
            .onChange(of: obscuresDetail) { _, next in
                onChanged(next)
            }
    }
}

private struct PersistentNavigationContainer: UIViewControllerRepresentable {
    let navigationController: UINavigationController

    func makeUIViewController(context: Context) -> ContainerViewController {
        ContainerViewController(embedded: navigationController)
    }

    func updateUIViewController(_ uiViewController: ContainerViewController, context: Context) {
        uiViewController.ensureEmbeddedAttached()
    }

    final class ContainerViewController: UIViewController {
        let embedded: UINavigationController

        init(embedded: UINavigationController) {
            self.embedded = embedded
            super.init(nibName: nil, bundle: nil)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override func viewDidLoad() {
            super.viewDidLoad()
            view.backgroundColor = .clear
            ensureEmbeddedAttached()
        }

        override func viewWillAppear(_ animated: Bool) {
            super.viewWillAppear(animated)
            ensureEmbeddedAttached()
        }

        override func viewDidLayoutSubviews() {
            super.viewDidLayoutSubviews()
            ensureEmbeddedAttached()
        }

        func ensureEmbeddedAttached() {
            if embedded.parent !== self {
                if embedded.parent != nil {
                    embedded.willMove(toParent: nil)
                    embedded.view.removeFromSuperview()
                    embedded.removeFromParent()
                }
                addChild(embedded)
                embedded.view.translatesAutoresizingMaskIntoConstraints = false
                view.addSubview(embedded.view)
                NSLayoutConstraint.activate([
                    embedded.view.topAnchor.constraint(equalTo: view.topAnchor),
                    embedded.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
                    embedded.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                    embedded.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                ])
                embedded.didMove(toParent: self)
            } else if embedded.view.superview !== view {
                embedded.view.translatesAutoresizingMaskIntoConstraints = false
                view.addSubview(embedded.view)
                NSLayoutConstraint.activate([
                    embedded.view.topAnchor.constraint(equalTo: view.topAnchor),
                    embedded.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
                    embedded.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
                    embedded.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
                ])
            }
        }
    }
}
