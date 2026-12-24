// Sheet-scoped pre-warmed WebView pool shared across native settings NavigationStack root & pushed Web section pages.

import AAClientCore
import MeshCall
import Observation
import UIKit
import WebKit

/// Sheet-scoped pre-warmed WebView host shared across a native `NavigationStack`'s root list and its pushed
/// headerless Web section pages (`DeviceSettingsSheet` and `AccountSettingsSheet`).
///
/// Boots ONE opaque `WKWebView` the instant the sheet opens (parked behind the root list so WebKit hydrates
/// at full priority without visual-idle throttling) and reparents it instantaneously into pushed Level-1 pages
/// with zero cold-start spinner and zero interference with iOS's interactive edge swipe-back gesture.
@MainActor
@Observable
final class PrewarmedSettingsWebHost {
    @ObservationIgnored let model: AppModel
    @ObservationIgnored private let auxHost = NativeWebViewHost(opaqueBackground: true)
    @ObservationIgnored private var overlays: NativeOverlayCoordinator?
    @ObservationIgnored private weak var presenterVC: PrewarmedSettingsSectionViewController?
    @ObservationIgnored private weak var parkingContainer: UIView?
    @ObservationIgnored private var activeStreams: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var lastRoute: BridgeRoute?
    @ObservationIgnored private var onDismissSheet: (() -> Void)?
    @ObservationIgnored private var onNavigateTab: ((_ tab: String, _ path: String?, _ slotID: String?) -> Void)?
    @ObservationIgnored private(set) var isMounted = false
    @ObservationIgnored private var onMountCallbacks: [() -> Void] = []

    /// Published native bar state pushed by the active Web settings route via `chrome.actions`.
    private(set) var activeRoute: BridgeRoute?
    private(set) var chromeTitle: String?
    private(set) var chromeSubtitle: String?
    private(set) var chromeActions: [NativeBarAction] = []

    static let webCanvasBackgroundColor = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }

    init(model: AppModel) {
        self.model = model
        bindBridge()
    }

    var webView: WKWebView? { auxHost.webView }

    func isOwned(by vc: PrewarmedSettingsSectionViewController) -> Bool {
        presenterVC === vc
    }

    func configureDismiss(_ action: @escaping () -> Void) {
        onDismissSheet = action
    }

    func configureNavigation(_ action: @escaping (_ tab: String, _ path: String?, _ slotID: String?) -> Void) {
        onNavigateTab = action
    }

    func triggerAction(_ actionID: String) {
        auxHost.send(.chromeActionTrigger(actionID: actionID))
    }

    func notifyWhenMounted(_ callback: @escaping () -> Void) {
        if isMounted {
            callback()
        } else {
            onMountCallbacks.append(callback)
        }
    }

    /// Ensures the shared `WKWebView` is created and pre-warmed with an initial route while parked behind the root list.
    func prewarm(in container: UIView, traitCollection: UITraitCollection, initialRoute: BridgeRoute) {
        parkingContainer = container
        lastRoute = initialRoute
        let wv = ensureConfiguredWebView(traitCollection: traitCollection, bottomInset: Double(container.safeAreaInsets.bottom))
        if wv.superview == nil {
            wv.frame = container.bounds
            wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            container.addSubview(wv)
        }
        pushTheme(traitCollection: traitCollection, bottomInset: Double(container.safeAreaInsets.bottom))
        pushRoute(initialRoute)
    }

    /// Reparents the already-hot `WKWebView` into a pushed Level-1 / Level-2 ViewController and flips its active section.
    /// Captures a crisp snapshot on the outgoing VC before detaching so multi-level `NavigationStack` push/pop
    /// animations and interactive edge swipe-back never expose a blank frame.
    func attach(
        to vc: PrewarmedSettingsSectionViewController,
        below overlayView: UIView,
        route: BridgeRoute
    ) {
        let previous = presenterVC
        let wv = ensureConfiguredWebView(
            traitCollection: vc.traitCollection,
            bottomInset: Double(vc.view.safeAreaInsets.bottom)
        )
        if let previous, previous !== vc, wv.superview === previous.view {
            previous.captureSnapshot(of: wv)
        }

        let routeChanged = (lastRoute != route)
        presenterVC = vc
        overlays = NativeOverlayCoordinator(presenter: vc, model: model)
        lastRoute = route

        if wv.superview !== vc.view {
            wv.removeFromSuperview()
            wv.frame = vc.view.bounds
            wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            let insertionAnchor = vc.snapshotOverlay ?? overlayView
            vc.view.insertSubview(wv, belowSubview: insertionAnchor)
        }
        vc.setContentScrollView(wv.scrollView, for: .top)
        let topInset = wv.scrollView.adjustedContentInset.top
        let targetY = vc.restoredScrollOffsetY ?? -topInset
        wv.scrollView.setContentOffset(CGPoint(x: 0, y: targetY), animated: false)
        if vc.restoredScrollOffsetY == nil, topInset > 0 {
            vc.markInitialTopScrollAligned()
        }
        pushTheme(traitCollection: vc.traitCollection, bottomInset: Double(vc.view.safeAreaInsets.bottom))
        pushRoute(route)
        if vc.snapshotOverlay != nil {
            vc.scheduleSnapshotClear(after: 0.09)
        }
        // Defer `@Observable` toolbar-state mutations out of UIKit's `viewWillAppear` layout pass
        // to avoid synchronous re-entrant SwiftUI body invalidation.
        Task { @MainActor [weak self] in
            guard let self, self.presenterVC === vc else { return }
            if self.activeRoute != route {
                self.activeRoute = route
            }
            if routeChanged {
                if self.chromeTitle != nil { self.chromeTitle = nil }
                if self.chromeSubtitle != nil { self.chromeSubtitle = nil }
                if !self.chromeActions.isEmpty { self.chromeActions = [] }
            }
        }
    }

    /// Moves the hot `WKWebView` back into the root parking container after a Level-1 page finishes popping,
    /// keeping the WebContent process & React data cache warm for instant subsequent section taps.
    func parkIfOwned(by vc: PrewarmedSettingsSectionViewController) {
        guard presenterVC === vc else { return }
        presenterVC = nil
        overlays = nil
        activeRoute = nil
        chromeTitle = nil
        chromeSubtitle = nil
        chromeActions = []
        guard let wv = auxHost.webView else { return }
        if let parking = parkingContainer, wv.superview === vc.view {
            wv.removeFromSuperview()
            wv.frame = parking.bounds
            wv.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            parking.addSubview(wv)
        }
    }

    func updateTheme(traitCollection: UITraitCollection, bottomInset: Double) {
        if let wv = auxHost.webView {
            wv.backgroundColor = Self.webCanvasBackgroundColor
            wv.scrollView.backgroundColor = Self.webCanvasBackgroundColor
            wv.underPageBackgroundColor = Self.webCanvasBackgroundColor
        }
        pushTheme(traitCollection: traitCollection, bottomInset: bottomInset)
    }

    /// Re-aligns initial top scroll offset once UIKit finishes computing the navigation bar's
    /// `adjustedContentInset.top` after `viewWillAppear` (`attach`), preventing the first section
    /// header from starting tucked underneath the Liquid Glass bar.
    func alignInitialTopScrollIfNeeded(for vc: PrewarmedSettingsSectionViewController) -> Bool {
        guard presenterVC === vc, let wv = auxHost.webView else { return false }
        let topInset = wv.scrollView.adjustedContentInset.top
        guard topInset > 0 else { return false }
        let currentY = wv.scrollView.contentOffset.y
        if currentY >= -1 && currentY <= 1 {
            wv.scrollView.setContentOffset(CGPoint(x: 0, y: -topInset), animated: false)
        }
        return true
    }

    func syncRoute(_ route: BridgeRoute) {
        guard lastRoute != route else { return }
        lastRoute = route
        Task { @MainActor [weak self] in
            guard let self else { return }
            if self.activeRoute != route { self.activeRoute = route }
            if self.chromeTitle != nil { self.chromeTitle = nil }
            if self.chromeSubtitle != nil { self.chromeSubtitle = nil }
            if !self.chromeActions.isEmpty { self.chromeActions = [] }
        }
        guard auxHost.isReady else { return }
        pushRoute(route)
    }

    func teardown() {
        for task in activeStreams.values { task.cancel() }
        activeStreams.removeAll()
        onMountCallbacks.removeAll()
        presenterVC = nil
        overlays = nil
        parkingContainer = nil
        onNavigateTab = nil
        activeRoute = nil
        chromeTitle = nil
        chromeSubtitle = nil
        chromeActions = []
        auxHost.onMessage = nil
        auxHost.onReady = nil
        auxHost.teardownAuxiliaryWebView()
        isMounted = false
    }

    private func ensureConfiguredWebView(traitCollection: UITraitCollection, bottomInset: Double) -> WKWebView {
        if let existing = auxHost.webView {
            return existing
        }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        let insets = BridgeInsets(top: 0, bottom: bottomInset, left: 0, right: 0)
        let wv = auxHost.ensureWebView(initialScheme: scheme, initialInsets: insets, initialFontScale: scale)
        wv.scrollView.isScrollEnabled = true
        wv.scrollView.bounces = true
        wv.scrollView.alwaysBounceVertical = true
        wv.scrollView.alwaysBounceHorizontal = false
        wv.scrollView.showsHorizontalScrollIndicator = false
        wv.scrollView.isDirectionalLockEnabled = true
        wv.scrollView.contentInsetAdjustmentBehavior = .automatic
        wv.scrollView.backgroundColor = Self.webCanvasBackgroundColor
        wv.underPageBackgroundColor = Self.webCanvasBackgroundColor
        wv.alpha = 1
        return wv
    }

    private func pushTheme(traitCollection: UITraitCollection, bottomInset: Double) {
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(for: traitCollection)
        let insets = BridgeInsets(top: 0, bottom: bottomInset, left: 0, right: 0)
        auxHost.send(.chromeTheme(BridgeTheme(
            scheme: scheme,
            insets: insets,
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )))
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        auxHost.send(.chromeLocale(lang))
    }

    private func pushRoute(_ route: BridgeRoute) {
        auxHost.send(.chromeRoute(route))
    }

    private func markMounted() {
        guard !isMounted else { return }
        isMounted = true
        let callbacks = onMountCallbacks
        onMountCallbacks.removeAll()
        for cb in callbacks { cb() }
    }

    private func bindBridge() {
        auxHost.onReady = { [weak self] in
            guard let self else { return }
            if let vc = self.presenterVC {
                self.pushTheme(traitCollection: vc.traitCollection, bottomInset: Double(vc.view.safeAreaInsets.bottom))
            } else if let container = self.parkingContainer {
                self.pushTheme(traitCollection: container.traitCollection, bottomInset: Double(container.safeAreaInsets.bottom))
            }
            if let route = self.lastRoute {
                self.pushRoute(route)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                self?.markMounted()
            }
        }

        auxHost.onMessage = { [weak self] msg in
            guard let self else { return }
            switch msg {
            case .chromeActions(let title, let subtitle, let actions):
                self.markMounted()
                if self.chromeTitle != title { self.chromeTitle = title }
                if self.chromeSubtitle != subtitle { self.chromeSubtitle = subtitle }
                if self.chromeActions != actions { self.chromeActions = actions }
                if let vc = self.presenterVC, vc.snapshotOverlay != nil {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { [weak vc] in
                        vc?.clearSnapshotImmediately()
                    }
                }

            case .haptic(let kind):
                self.overlays?.triggerHaptic(kind)

            case .copy(let text):
                UIPasteboard.general.string = text
                self.overlays?.triggerHaptic("success")

            case .navOpenPanel(let tab, let path, let slotID, _):
                if tab == "close" {
                    self.onDismissSheet?()
                } else {
                    self.onNavigateTab?(tab, path, slotID)
                }

            case .navOpenLink(let url), .navOpenPreview(let url):
                self.overlays?.presentSafari(urlString: url)

            case .navPairDevice(let deviceID):
                if let dev = self.model.devices.first(where: { $0.id == deviceID }) {
                    self.onDismissSheet?()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
                        self.model.pairingDeviceTarget = dev
                    }
                }

            case .navOpenDeviceSettings(let deviceID, let sectionRaw):
                let parsedSection = DeviceSettingsSection.fromBridgeSection(sectionRaw) ?? .general
                self.onDismissSheet?()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    self.model.deviceSettingsTarget = DeviceSettingsRequest(
                        deviceID: deviceID,
                        initialSection: parsedSection
                    )
                }

            case .navOpenSession(let deviceID, let sessionID):
                self.onDismissSheet?()
                Task { await self.model.markSessionRead(deviceID: deviceID, sessionID: sessionID) }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    self.model.destination = .conversation(deviceID: deviceID, sessionID: sessionID)
                }

            case .navOpenNewSession(let deviceID, let agentID, let cwd):
                self.onDismissSheet?()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    self.model.destination = .newSession(deviceID: deviceID, agentID: agentID, cwd: cwd)
                }

            case .navOpenDrive(let refOrPath):
                if self.model.isLanOnlyMode {
                    self.overlays?.presentToast(message: "云盘需要登录云端账号后使用。", tone: "info")
                    return
                }
                self.onDismissSheet?()
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                    self.model.destination = .drive(path: refOrPath)
                }

            case .navOpenRoute(let kind, let deviceID, let tab, let section, let slug, _):
                switch kind {
                case "device":
                    guard let deviceID, !deviceID.isEmpty else { return }
                    if let parsedSection = DeviceSettingsSection.fromBridgeSection(section) {
                        self.onDismissSheet?()
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                            self.model.deviceSettingsTarget = DeviceSettingsRequest(
                                deviceID: deviceID,
                                initialSection: parsedSection
                            )
                        }
                        return
                    }
                    if let validTab = AppModel.validatedDeviceTab(tab) {
                        self.model.pendingDeviceTab = (deviceID: deviceID, tab: validTab)
                    }
                    self.onDismissSheet?()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        self.model.destination = .device(deviceID: deviceID)
                    }
                case "orches":
                    self.onDismissSheet?()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        self.model.destination = .orches
                    }
                case "settings":
                    self.onDismissSheet?()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
                        self.model.pendingSettingsSection = section
                        self.model.showingSettings = true
                    }
                case "help":
                    let url = self.model.helpCenterURL(slug: slug)
                    self.overlays?.presentSafari(urlString: url.absoluteString)
                default:
                    break
                }

            case .uiConfirm(let reqID, let title, let message, let confirmLabel, let cancelLabel, let destructive, let anchor):
                self.overlays?.presentConfirm(
                    reqID: reqID,
                    title: title,
                    message: message,
                    confirmLabel: confirmLabel,
                    cancelLabel: cancelLabel,
                    destructive: destructive,
                    anchor: anchor,
                    host: self.auxHost
                )

            case .uiMenu(let reqID, let title, let options, let anchor):
                self.overlays?.presentMenu(reqID: reqID, title: title, options: options, anchor: anchor, host: self.auxHost)

            case .uiPrompt(let reqID, let title, let message, let placeholder, let initialValue, let confirmLabel):
                self.overlays?.presentPrompt(
                    reqID: reqID,
                    title: title,
                    message: message,
                    placeholder: placeholder,
                    initialValue: initialValue,
                    confirmLabel: confirmLabel,
                    host: self.auxHost
                )

            case .uiToast(let message, let tone):
                self.overlays?.presentToast(message: message, tone: tone)

            case .rpcUnary(let reqID, let deviceID, let service, let method, let payload):
                Task {
                    do {
                        let res = try await self.model.tunnels.invokeWhitelistedUnary(
                            deviceID: deviceID, service: service, method: method, payload: payload
                        )
                        if service == "aa.v3.Device" && method == "lan_set_peer_relay" {
                            Task { @MainActor in
                                await self.model.refreshCloudRelayedPeers(hostDeviceID: deviceID)
                            }
                        }
                        self.auxHost.send(.rpcUnaryResult(reqID: reqID, ok: true, data: res, errorCode: nil, errorMessage: nil))
                    } catch {
                        let mapped = BridgeErrorMapper.wireError(for: error)
                        self.auxHost.send(.rpcUnaryResult(reqID: reqID, ok: false, data: nil, errorCode: mapped.code, errorMessage: mapped.message))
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
                        let mapped = BridgeErrorMapper.wireError(for: error)
                        self.auxHost.send(.rpcStreamClose(streamID: streamID, errorCode: mapped.code, errorMessage: mapped.message))
                    }
                    self.activeStreams.removeValue(forKey: streamID)
                }

            case .rpcStreamCancel(let streamID):
                self.activeStreams.removeValue(forKey: streamID)?.cancel()

            case .httpRequest(let reqID, let method, let path, let headers, let bodyBase64):
                if let overlays = self.overlays {
                    overlays.forwardHTTPRequest(
                        reqID: reqID,
                        method: method,
                        path: path,
                        headers: headers,
                        bodyBase64: bodyBase64,
                        host: self.auxHost
                    )
                } else {
                    // Prewarm phase before any Level-1 VC is pushed: forward HTTP directly through AuthSession.
                    Task {
                        do {
                            let bodyData = bodyBase64.flatMap { Data(base64Encoded: $0) }
                            let res = try await self.model.auth.authenticatedProxyRequest(
                                method: method,
                                relativePath: path,
                                headers: headers,
                                body: bodyData
                            )
                            self.auxHost.send(.httpResponse(
                                reqID: reqID,
                                status: res.status,
                                headers: res.headers,
                                bodyBase64: res.body.base64EncodedString(),
                                error: nil
                            ))
                        } catch {
                            let mapped = BridgeErrorMapper.wireError(for: error)
                            self.auxHost.send(.httpResponse(
                                reqID: reqID,
                                status: 0,
                                headers: [:],
                                bodyBase64: "",
                                error: mapped.message
                            ))
                        }
                    }
                }

            default:
                break
            }
        }
    }
}
