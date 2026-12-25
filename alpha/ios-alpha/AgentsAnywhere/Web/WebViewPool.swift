import AAClientCore
import MeshCall
import Observation
import QuartzCore
import SwiftUI
import UIKit
import WebKit

/// Single long-lived `WKWebView` host for the main shell (`aa.native/3`), incorporating `v3poc/ios` scroll-edge
/// polish, `CADisplayLink` frame-synced outbox backpressure, native KVO hysteresis for the `到底部` pill, and
/// automatic Jetsam recovery — never recreated across route switches (`newSession` ↔ `chat` ↔ `device` ↔ `drive`).
@MainActor
@Observable
final class NativeWebViewHost: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate, UIScrollViewDelegate {
    static let messageHandlerName = "aa"

    private enum EndButton {
        static let showDistance: CGFloat = 160
        static let hideDistance: CGFloat = 24
    }

    @ObservationIgnored private let outboundQueue = BridgeOutboundQueue()
    @ObservationIgnored private let schemeHandler: StaticBundleSchemeHandler
    /// When `true` (used by `ConversationPanelSheet`), the WebView renders Web's native opaque `--background`
    /// (`#FFFFFF` light / `#000000` dark) instead of forcing transparency over iOS sheet material.
    let opaqueBackground: Bool
    @ObservationIgnored private var displayLink: CADisplayLink?
    @ObservationIgnored private var inFlight = false
    @ObservationIgnored private var pageEpoch = 0
    @ObservationIgnored private var scrollObservations: [NSKeyValueObservation] = []
    @ObservationIgnored private var lastObservedContentHeight: CGFloat = -1
    @ObservationIgnored private var insetPlanner = DynamicBottomInsetScrollPlanner()
    @ObservationIgnored private var insetAnimationGeneration: UInt64 = 0
    @ObservationIgnored private var restingBottomIndicatorInset: CGFloat = 0

    var dynamicBottomInset: CGFloat {
        CGFloat(insetPlanner.currentInset)
    }
    private struct PendingOlderDelivery {
        let id: Int
        let envelope: JSONValue
        var encodedJSON: String?
        var encodingStarted: Bool = false
    }

    @ObservationIgnored private(set) var isKeyboardTransitioning: Bool = false
    @ObservationIgnored private var wasAnchoredAtBottomBeforeKeyboardTransition: Bool = false
    @ObservationIgnored private var jsSuppressIntentUntil: CFAbsoluteTime = 0
    @ObservationIgnored private var nextPendingOlderID = 0
    @ObservationIgnored private var pendingOlderDeliveries: [PendingOlderDelivery] = []
    @ObservationIgnored private var pendingOlderSettleTask: Task<Void, Never>?
    @ObservationIgnored private var pendingOlderRecheckTask: Task<Void, Never>?
    @ObservationIgnored private var jsNativeScrollActive: Bool = false
    @ObservationIgnored private var jsNativeTouchHeld: Bool = false
    @ObservationIgnored private var nativeScrollIdleTask: Task<Void, Never>?
    @ObservationIgnored private var nativeScrollRecheckTask: Task<Void, Never>?
    @ObservationIgnored private var suppressBottomFollowUntil: CFAbsoluteTime = 0
    @ObservationIgnored private var sendFollowBottomUntil: CFAbsoluteTime = 0
    @ObservationIgnored private var sendFollowHandedOffToJS: Bool = false
    @ObservationIgnored private var scrollToBottomRelayActive: Bool = false
    @ObservationIgnored private var scrollToBottomRelayForSend: Bool = false
    @ObservationIgnored private var scrollToBottomRelayLastY: CGFloat = -.greatestFiniteMagnitude
    @ObservationIgnored private var scrollToBottomRelayLastAdvanceAt: CFAbsoluteTime = 0
    @ObservationIgnored private var scrollToBottomRelayTask: Task<Void, Never>?
    @ObservationIgnored private var scrollToBottomRelayGeneration: UInt64 = 0

    var isFollowingSendToBottom: Bool {
        CFAbsoluteTimeGetCurrent() < sendFollowBottomUntil
    }

    func beginKeyboardTransition() {
        if !isKeyboardTransitioning {
            wasAnchoredAtBottomBeforeKeyboardTransition = webReportedAtBottom && !showsEndButton
        }
        isKeyboardTransitioning = true
    }

    func endKeyboardTransitionFlagOnly() {
        isKeyboardTransitioning = false
    }

    func beginSendFollowToBottom(durationSeconds: TimeInterval = 2.2) {
        suppressBottomFollowUntil = 0
        sendFollowHandedOffToJS = false
        sendFollowBottomUntil = max(sendFollowBottomUntil, CFAbsoluteTimeGetCurrent() + durationSeconds)
    }

    func extendSendFollowToBottomIfActive(durationSeconds: TimeInterval = 1.6) {
        guard isFollowingSendToBottom else { return }
        sendFollowBottomUntil = max(sendFollowBottomUntil, CFAbsoluteTimeGetCurrent() + durationSeconds)
    }

    func cancelSendFollowToBottom() {
        sendFollowBottomUntil = 0
        sendFollowHandedOffToJS = false
    }

    func cancelScrollToBottomRelay() {
        scrollToBottomRelayActive = false
        scrollToBottomRelayForSend = false
        scrollToBottomRelayGeneration &+= 1
        scrollToBottomRelayTask?.cancel()
        scrollToBottomRelayTask = nil
    }

    @ObservationIgnored private(set) var webView: WKWebView?
    private(set) var isReady = false
    private(set) var webReportedAtBottom = true
    private(set) var showsEndButton = false

    /// Constant JS trampoline passed to `WKWebView.callAsyncJavaScript` so JavaScriptCore compiles it once
    /// and parses the payload string via its native C++ `JSON.parse` fast path instead of lexing megabytes
    /// of JS source literals on every dispatch.
    private static let receiveJSONScript = "window.aa && window.aa.receive(JSON.parse(p));"

    @ObservationIgnored private var lastTheme: BridgeTheme = BridgeTheme(scheme: "light")
    @ObservationIgnored private var hasSentTheme = false
    @ObservationIgnored private var lastLocale: String = "zh-CN"
    @ObservationIgnored private var hasSentLocale = false
    @ObservationIgnored private var lastPrefs: [String: JSONValue]?
    @ObservationIgnored private var lastRoute: BridgeRoute?

    @ObservationIgnored var onMessage: ((WebToNativeMessage) -> Void)?
    @ObservationIgnored var onReady: (() -> Void)?
    @ObservationIgnored var onProcessTerminated: (() -> Void)?
    /// Non-observed lock mirrored from WebView `chrome.gesture_lock` (`touchstart` inside a
    /// right-scrolled horizontal table/code block) so gesture evaluation incurs zero SwiftUI invalidations.
    @ObservationIgnored private(set) var isHorizontalGestureLocked = false
    @ObservationIgnored var onHorizontalGestureLockChanged: ((Bool) -> Void)?

    func setHorizontalGestureLocked(_ locked: Bool) {
        guard isHorizontalGestureLocked != locked else { return }
        isHorizontalGestureLocked = locked
        onHorizontalGestureLockChanged?(locked)
    }

    func resetHorizontalGestureLock() {
        setHorizontalGestureLocked(false)
    }

    /// Optional binary device-file loader powering `aa-app://device-file/<deviceID>?path=...` bypass.
    var deviceFileLoader: StaticBundleSchemeHandler.DeviceFileLoader? {
        get { schemeHandler.deviceFileLoader }
        set { schemeHandler.deviceFileLoader = newValue }
    }

    init(
        bundleRoot: URL = StaticBundleSchemeHandler.defaultBundleRoot(),
        opaqueBackground: Bool = false
    ) {
        self.schemeHandler = StaticBundleSchemeHandler(bundleRoot: bundleRoot)
        self.opaqueBackground = opaqueBackground
        super.init()
    }

    /// Computes the Web `rem` font scale anchored on iOS's native 17pt `.body` typography reference.
    /// On iOS WebKit (`@supports (-webkit-touch-callout: none)` in `globals.css`), `--reading-size` is `1rem`
    /// (`16px` at scale `1.0`), so `bodyPoints / 16.0` makes default chat body text render at exact `17.0pt`,
    /// matching the native Composer `UIFont.preferredFont(forTextStyle: .body)` 1:1.
    static func bodyAnchoredWebFontScale(
        for traitCollection: UITraitCollection,
        multiplier: Double = 1.0
    ) -> Double {
        let bodyPoints = UIFontMetrics(forTextStyle: .body).scaledValue(for: 17.0, compatibleWith: traitCollection)
        let scaled = (bodyPoints / 16.0) * max(0.75, min(1.6, multiplier))
        return Double((scaled * 1000).rounded() / 1000)
    }

    func updateSafeTopCSSVariable(_ safeTop: Double) {
        guard let webView, isReady else { return }
        let px = Int(max(0, safeTop.rounded()))
        webView.evaluateJavaScript(
            "document.documentElement.style.setProperty('--aa-safe-top', '\(px)px');",
            completionHandler: nil
        )
    }

    /// Creates the single WKWebView ONLY once the host view is in a window (prevents UIKit delayed-touch crashes).
    func ensureWebView(initialScheme: String, initialInsets: BridgeInsets, initialFontScale: Double = 1.0625) -> WKWebView {
        if let existing = webView { return existing }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.dataDetectorTypes = []
        config.suppressesIncrementalRendering = false
        config.defaultWebpagePreferences.preferredContentMode = .mobile
        config.setURLSchemeHandler(schemeHandler, forURLScheme: StaticBundleSchemeHandler.scheme)

        let bootstrapJS = Self.documentStartScript(
            scheme: initialScheme,
            insets: initialInsets,
            fontScale: initialFontScale,
            opaqueBackground: opaqueBackground
        )
        config.userContentController.addUserScript(
            WKUserScript(source: bootstrapJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        config.userContentController.add(WeakScriptMessageProxy(target: self), name: Self.messageHandlerName)
        #if DEBUG
        config.userContentController.add(WeakScriptMessageProxy(target: self), name: "aaDebugLog")
        #endif

        let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 400, height: 800), configuration: config)
        let webCanvasBg = UIColor { $0.userInterfaceStyle == .dark ? .black : .white }
        wv.isOpaque = opaqueBackground
        wv.backgroundColor = opaqueBackground ? webCanvasBg : .clear
        wv.underPageBackgroundColor = opaqueBackground ? webCanvasBg : .systemBackground
        wv.allowsLinkPreview = false
        wv.allowsBackForwardNavigationGestures = false
        wv.navigationDelegate = self
        wv.uiDelegate = self
        #if DEBUG
        wv.isInspectable = true
        #endif

        let scrollView = wv.scrollView
        scrollView.backgroundColor = opaqueBackground ? webCanvasBg : .clear
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.automaticallyAdjustsScrollIndicatorInsets = false
        scrollView.keyboardDismissMode = .interactive
        scrollView.scrollsToTop = true
        scrollView.bouncesZoom = false
        scrollView.alwaysBounceHorizontal = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.isDirectionalLockEnabled = true
        scrollView.minimumZoomScale = 1
        scrollView.maximumZoomScale = 1
        scrollView.pinchGestureRecognizer?.isEnabled = false
        scrollView.delegate = self
        scrollView.topEdgeEffect.style = .soft
        // Product decision (matching V2 / v3poc): no double blur behind ChatComposer & ApprovalDock, only their own glass.
        scrollView.bottomEdgeEffect.isHidden = true
        scrollView.verticalScrollIndicatorInsets = UIEdgeInsets(
            top: initialInsets.top,
            left: 0,
            bottom: initialInsets.bottom,
            right: 0
        )

        self.webView = wv
        lastObservedContentHeight = scrollView.contentSize.height
        // Observe `contentOffset` via `UIScrollViewDelegate.scrollViewDidScroll` instead of KVO to avoid
        // ObjC-to-Swift KVO bridging overhead on every scroll tick; filter `contentSize` KVO to real height
        // changes so WebKit's per-commit `_NSSetSizeValueAndNotify` no-ops cheaply.
        scrollObservations = [
            scrollView.observe(\.contentSize) { [weak self] sv, _ in
                MainActor.assumeIsolated {
                    guard let self else { return }
                    let h = sv.contentSize.height
                    let prevH = self.lastObservedContentHeight
                    guard abs(h - prevH) >= 1 else { return }
                    self.lastObservedContentHeight = h
                    let now = CFAbsoluteTimeGetCurrent()
                    let minY = -sv.adjustedContentInset.top
                    let action = NativeContentSizeFollowPolicy.evaluate(
                        previousContentHeight: Double(prevH),
                        currentContentHeight: Double(h),
                        viewportHeight: Double(sv.bounds.height),
                        minY: Double(minY),
                        currentY: Double(sv.contentOffset.y),
                        dynamicBottomInset: Double(self.dynamicBottomInset),
                        isKeyboardTransitioning: self.isKeyboardTransitioning,
                        isUserInteracting: sv.isTracking || sv.isDragging,
                        isDecelerating: sv.isDecelerating,
                        isBottomFollowSuppressed: now < self.suppressBottomFollowUntil,
                        isFollowingSend: self.isFollowingSendToBottom,
                        isSendFollowHandedOffToJS: self.sendFollowHandedOffToJS,
                        isJSScrollIntentSuppressed: now < self.jsSuppressIntentUntil,
                        isWithinDirectSmoothScrollRange: self.isWithinDirectSmoothScrollRange,
                        webReportedAtBottom: self.webReportedAtBottom,
                        showsScrollToBottom: self.showsEndButton
                    )
                    switch action {
                    case .none:
                        break
                    case .snap(let targetY):
                        sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: CGFloat(targetY))
                        if self.isFollowingSendToBottom {
                            self.webReportedAtBottom = true
                            if self.showsEndButton {
                                self.showsEndButton = false
                            }
                        }
                    case .smoothRetarget(let targetY, let duration):
                        self.animateScrollToBottomRetarget(on: sv, targetY: CGFloat(targetY), duration: duration)
                        self.webReportedAtBottom = true
                        if self.showsEndButton {
                            self.showsEndButton = false
                        }
                    }
                    if self.scrollToBottomRelayActive {
                        self.advanceScrollToBottomRelayIfNeeded(fromJSState: false)
                    }
                    self.updateEndButton()
                }
            },
        ]

        pageEpoch += 1
        wv.load(URLRequest(url: StaticBundleSchemeHandler.entryURL))
        return wv
    }

    /// Explicitly tears down an auxiliary sheet WebView (e.g. `ConversationPanelSheet` on dismiss) so its
    /// WebContent process and `CADisplayLink` release immediately. Never called on the shell's persistent WebView.
    func teardownAuxiliaryWebView() {
        displayLink?.invalidate()
        displayLink = nil
        clearPendingOlderDeliveries()
        resetNativeScrollActivityState(notifyJS: false)
        cancelScrollToBottomRelay()
        cancelSendFollowToBottom()
        wasAnchoredAtBottomBeforeKeyboardTransition = false
        jsSuppressIntentUntil = 0
        scrollObservations.removeAll()
        if let wv = webView {
            wv.stopLoading()
            wv.configuration.userContentController.removeScriptMessageHandler(forName: Self.messageHandlerName)
            #if DEBUG
            wv.configuration.userContentController.removeScriptMessageHandler(forName: "aaDebugLog")
            #endif
            wv.navigationDelegate = nil
            wv.uiDelegate = nil
            wv.removeFromSuperview()
        }
        webView = nil
        isReady = false
        inFlight = false
        hasSentTheme = false
        hasSentLocale = false
        lastPrefs = nil
        resetHorizontalGestureLock()
        outboundQueue.reset()
    }

    func send(_ message: NativeToWebMessage) {
        switch message {
        case .chromeTheme(let theme):
            if hasSentTheme && lastTheme == theme {
                return
            }
            hasSentTheme = true
            lastTheme = theme
            restingBottomIndicatorInset = CGFloat(theme.insets.bottom)
            webView?.scrollView.verticalScrollIndicatorInsets = UIEdgeInsets(
                top: theme.insets.top,
                left: 0,
                bottom: restingBottomIndicatorInset + dynamicBottomInset,
                right: 0
            )
        case .chromeLocale(let locale):
            if hasSentLocale && lastLocale == locale {
                return
            }
            hasSentLocale = true
            lastLocale = locale
        case .chromePrefs(let prefs):
            if lastPrefs == prefs {
                return
            }
            lastPrefs = prefs
        case .chromeRoute(let route):
            let isSameChatRoute = (lastRoute?.kind == "chat"
                && route.kind == "chat"
                && lastRoute?.deviceID == route.deviceID
                && lastRoute?.sessionID == route.sessionID)
            lastRoute = route
            if !isSameChatRoute {
                clearPendingOlderDeliveries()
                resetNativeScrollActivityState(notifyJS: true)
                cancelScrollToBottomRelay()
                cancelSendFollowToBottom()
                wasAnchoredAtBottomBeforeKeyboardTransition = false
                resetHorizontalGestureLock()
            }
            if isSameChatRoute {
                // Returning to the exact same still-mounted chat (e.g. Chat -> NewSession -> Chat):
                // re-evaluate immediately from the live UIScrollView offset instead of hiding the pill.
                updateEndButton()
            } else {
                webReportedAtBottom = true
                showsEndButton = false
            }
        case .aapOlder:
            if shouldDeferOlderPrepend() || !pendingOlderDeliveries.isEmpty {
                enqueueDeferredOlder(envelope: message.toJSONValue())
                return
            }
        default:
            break
        }
        outboundQueue.enqueue(message)
        schedulePump()
    }

    private func schedulePump() {
        guard isReady, !inFlight, outboundQueue.hasPending else { return }
        if displayLink == nil {
            let link = CADisplayLink(
                target: DisplayLinkProxy { [weak self] in self?.pump() },
                selector: #selector(DisplayLinkProxy.tick)
            )
            // Cap bridge pumping to 60Hz matching WebKit's DOM rAF cadence so 120Hz ProMotion
            // displays never double-pump JS IPC or Markdown re-parses during fast token bursts.
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 30, maximum: 60, preferred: 60)
            link.add(to: .main, forMode: .common)
            displayLink = link
        }
        displayLink?.isPaused = false
    }

    private func pump() {
        guard isReady, !inFlight else {
            displayLink?.isPaused = true
            return
        }
        guard let envelope = outboundQueue.flushIfReady() else {
            displayLink?.isPaused = true
            return
        }
        dispatch(envelope)
    }

    private func dispatch(_ envelope: JSONValue) {
        guard let webView else { return }
        inFlight = true
        // Pause the display link while `callAsyncJavaScript` is in flight so it never fires wasted 120Hz ticks.
        displayLink?.isPaused = true
        let epoch = pageEpoch

        if BridgeOutboundQueue.isHeavyEnvelope(envelope) {
            // Serialize heavy payloads (`aap.snapshot`, `http.response`, large `batch`, `rpc.unary.result`)
            // completely off `@MainActor` to protect 120Hz ProMotion scrolling & Liquid Glass animations.
            Task.detached(priority: .userInitiated) { [weak self] in
                let encoded = try? BridgeOutboundQueue.jsonString(for: envelope)
                await MainActor.run { [weak self] in
                    guard let self, self.pageEpoch == epoch else { return }
                    guard let jsonString = encoded, let activeWebView = self.webView else {
                        self.inFlight = false
                        if self.outboundQueue.hasPending {
                            self.schedulePump()
                        }
                        return
                    }
                    // Re-check scroll state after off-MainActor JSON encoding: if the user started
                    // dragging or hitting the top rubber-band during encoding, defer delivery until
                    // the scroll view comes cleanly to rest (preserving the already-encoded JSON).
                    if Self.envelopeContainsOlderPrepend(envelope) {
                        if self.shouldDeferOlderPrepend() {
                            self.enqueueDeferredOlder(envelope: envelope, encodedJSON: jsonString, insertAtFront: true)
                            self.inFlight = false
                            if self.outboundQueue.hasPending {
                                self.schedulePump()
                            }
                            return
                        }
                        self.suppressBottomFollowUntil = CFAbsoluteTimeGetCurrent() + 0.65
                    }
                    self.deliverJSONString(jsonString, on: activeWebView, epoch: epoch)
                }
            }
        } else {
            guard let jsonString = try? BridgeOutboundQueue.jsonString(for: envelope) else {
                inFlight = false
                if outboundQueue.hasPending {
                    schedulePump()
                }
                return
            }
            deliverJSONString(jsonString, on: webView, epoch: epoch)
        }
    }

    private func deliverJSONString(_ jsonString: String, on webView: WKWebView, epoch: Int) {
        webView.callAsyncJavaScript(
            Self.receiveJSONScript,
            arguments: ["p": jsonString],
            in: nil,
            in: .page
        ) { [weak self] result in
            #if DEBUG
            if case .failure(let error) = result {
                NSLog("[WebViewBridge] callAsyncJavaScript error: %@", error.localizedDescription)
            }
            #endif
            guard let self, self.pageEpoch == epoch else { return }
            self.inFlight = false
            if !self.pendingOlderDeliveries.isEmpty && !self.shouldDeferOlderPrepend() {
                self.schedulePendingOlderSettleFlush()
            }
            if self.outboundQueue.hasPending {
                self.schedulePump()
            }
        }
    }

    // MARK: - Dynamic Keyboard / Bottom-Bar Scroll Synchronization & End Pill Hysteresis

    private func syncDynamicBottomInsetToJS(_ inset: CGFloat, suppressIntentMs: Int) {
        let px = Int(max(0, inset.rounded()))
        let suppress = max(0, suppressIntentMs)
        let now = CFAbsoluteTimeGetCurrent()
        if suppress > 0 {
            jsSuppressIntentUntil = max(jsSuppressIntentUntil, now + Double(suppress) / 1000.0)
        } else {
            jsSuppressIntentUntil = 0
        }
        guard let webView, isReady else { return }
        let js: String
        if suppress > 0 {
            js = "window.__aaExtraBottomInset=\(px);window.__aaSuppressScrollIntentUntil=Math.max(window.__aaSuppressScrollIntentUntil||0,performance.now()+\(suppress));"
        } else {
            js = "window.__aaExtraBottomInset=\(px);window.__aaSuppressScrollIntentUntil=0;"
        }
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    /// Synchronizes dynamic bottom overhang (software keyboard lift + expanded composer / dock height above
    /// resting bar height) directly on `WKWebView.scrollView.contentInset.bottom` & `contentOffset.y` using the
    /// exact UIKit keyboard spring curve.
    ///
    /// Strictly enforces:
    /// - Lift (`delta > 0`) occurs IF AND ONLY IF the user is at the bottom (`!showsEndButton`).
    /// - Restore (`delta < 0`) occurs ONLY if the WebView was previously lifted (or `currentY > newMaxY`
    ///   requires a smooth clamp), and defers shrinking BOTH physical `contentInset.bottom` AND JS
    ///   `window.__aaExtraBottomInset` until animation completion so WebKit/JS never fights or snaps the
    ///   in-flight downward glide.
    func applyDynamicBottomInset(
        _ targetInset: CGFloat,
        duration: TimeInterval,
        curveOptions: UIView.AnimationOptions,
        allowOffsetFollow: Bool,
        forceScrollToBottom: Bool = false,
        isKeyboardSpring: Bool = false,
        onSettled: (() -> Void)? = nil
    ) {
        let clampedTarget = max(0, targetInset.rounded())
        guard let scrollView = webView?.scrollView else {
            _ = insetPlanner.planTransition(
                targetInset: Double(clampedTarget),
                contentHeight: 0,
                viewportHeight: 0,
                minY: 0,
                currentY: 0,
                showsScrollToBottom: showsEndButton,
                isUserInteracting: false,
                allowOffsetFollow: false,
                forceScrollToBottom: false
            )
            onSettled?()
            return
        }
        let previousInset = dynamicBottomInset
        let insetChanged = abs(clampedTarget - previousInset) >= 0.5
            || abs(scrollView.contentInset.bottom - clampedTarget) >= 0.5
        guard insetChanged || forceScrollToBottom else {
            onSettled?()
            return
        }

        let minY = -scrollView.adjustedContentInset.top
        let currentY = scrollView.contentOffset.y
        let plan = insetPlanner.planTransition(
            targetInset: Double(clampedTarget),
            contentHeight: Double(scrollView.contentSize.height),
            viewportHeight: Double(scrollView.bounds.height),
            minY: Double(minY),
            currentY: Double(currentY),
            showsScrollToBottom: showsEndButton,
            isUserInteracting: scrollView.isTracking || scrollView.isDragging,
            allowOffsetFollow: allowOffsetFollow,
            forceScrollToBottom: forceScrollToBottom,
            snapToBottomThreshold: Double(EndButton.hideDistance)
        )

        if forceScrollToBottom {
            webReportedAtBottom = true
            if showsEndButton {
                showsEndButton = false
            }
        }

        let nextInset = CGFloat(plan.nextInset)
        let suppressMs = DynamicBottomInsetScrollPlanner.recommendedJSSuppressIntentMs(
            duration: duration,
            isKeyboardSpring: isKeyboardSpring,
            isShrinking: plan.isShrinking
        )

        insetAnimationGeneration &+= 1
        let gen = insetAnimationGeneration
        let targetOffsetY = plan.targetOffsetY.map { CGFloat($0) }
        let shouldAnimate = duration > 0 && !UIAccessibility.isReduceMotionEnabled

        if plan.isShrinking, shouldAnimate, let targetOffsetY {
            // Keep BOTH physical `contentInset.bottom` and JS `window.__aaExtraBottomInset` at their
            // previous larger extent during the downward glide so `contentOffset.y` stays strictly inside
            // `[minY, activeMaxY]` on every frame and JS never sees `extraBottomInset == 0` prematurely;
            // commit both to `nextInset` atomically on completion.
            let physicalInsetDuringGlide = max(CGFloat(plan.previousInset), scrollView.contentInset.bottom)
            syncDynamicBottomInsetToJS(physicalInsetDuringGlide, suppressIntentMs: suppressMs)
            UIView.animate(
                withDuration: duration,
                delay: 0,
                options: [curveOptions, .beginFromCurrentState, .allowUserInteraction],
                animations: {
                    var indicators = scrollView.verticalScrollIndicatorInsets
                    indicators.bottom = self.restingBottomIndicatorInset + nextInset
                    scrollView.verticalScrollIndicatorInsets = indicators
                    scrollView.contentOffset = CGPoint(x: scrollView.contentOffset.x, y: targetOffsetY)
                },
                completion: { [weak self] _ in
                    guard let self, self.insetAnimationGeneration == gen, let sv = self.webView?.scrollView else { return }
                    var inset = sv.contentInset
                    if abs(inset.bottom - nextInset) >= 0.5 {
                        inset.bottom = nextInset
                        sv.contentInset = inset
                    }
                    self.syncDynamicBottomInsetToJS(nextInset, suppressIntentMs: 120)
                    onSettled?()
                    self.updateEndButton()
                }
            )
        } else {
            // Growing (or stationary shrink where `targetOffsetY == nil`, or non-animated):
            // expand/commit `contentInset.bottom` immediately so `newMaxY` is valid before animating `contentOffset`.
            if insetChanged || targetOffsetY != nil {
                syncDynamicBottomInsetToJS(nextInset, suppressIntentMs: suppressMs)
            }
            var inset = scrollView.contentInset
            if abs(inset.bottom - nextInset) >= 0.5 {
                inset.bottom = nextInset
                scrollView.contentInset = inset
            }
            let applyOffsetAndIndicators = {
                var indicators = scrollView.verticalScrollIndicatorInsets
                indicators.bottom = self.restingBottomIndicatorInset + nextInset
                scrollView.verticalScrollIndicatorInsets = indicators
                if let targetOffsetY {
                    scrollView.contentOffset = CGPoint(x: scrollView.contentOffset.x, y: targetOffsetY)
                }
            }
            if shouldAnimate, targetOffsetY != nil {
                UIView.animate(
                    withDuration: duration,
                    delay: 0,
                    options: [curveOptions, .beginFromCurrentState, .allowUserInteraction],
                    animations: applyOffsetAndIndicators,
                    completion: { [weak self] _ in
                        guard let self, self.insetAnimationGeneration == gen else { return }
                        onSettled?()
                        self.updateEndButton()
                    }
                )
            } else {
                applyOffsetAndIndicators()
                onSettled?()
            }
        }
        updateEndButton()
    }

    private func animateScrollToBottomRetarget(
        on scrollView: UIScrollView,
        targetY: CGFloat,
        duration: TimeInterval,
        onCompleted: (() -> Void)? = nil
    ) {
        insetAnimationGeneration &+= 1
        let gen = insetAnimationGeneration
        let finalInset = dynamicBottomInset
        if scrollView.contentInset.bottom < finalInset - 0.5 {
            var inset = scrollView.contentInset
            inset.bottom = finalInset
            scrollView.contentInset = inset
        }
        let suppressMs = DynamicBottomInsetScrollPlanner.recommendedJSSuppressIntentMs(
            duration: duration,
            isKeyboardSpring: false,
            isShrinking: false
        )
        syncDynamicBottomInsetToJS(finalInset, suppressIntentMs: suppressMs)
        if duration > 0 && !UIAccessibility.isReduceMotionEnabled {
            UIView.animate(
                withDuration: duration,
                delay: 0,
                options: [.curveEaseOut, .beginFromCurrentState, .allowUserInteraction],
                animations: {
                    scrollView.contentOffset = CGPoint(x: scrollView.contentOffset.x, y: targetY)
                },
                completion: { [weak self] _ in
                    guard let self, self.insetAnimationGeneration == gen, let sv = self.webView?.scrollView else { return }
                    var inset = sv.contentInset
                    if abs(inset.bottom - finalInset) >= 0.5 {
                        inset.bottom = finalInset
                        sv.contentInset = inset
                    }
                    onCompleted?()
                    self.updateEndButton()
                }
            )
        } else {
            scrollView.contentOffset = CGPoint(x: scrollView.contentOffset.x, y: targetY)
            var inset = scrollView.contentInset
            if abs(inset.bottom - finalInset) >= 0.5 {
                inset.bottom = finalInset
                scrollView.contentInset = inset
            }
            onCompleted?()
        }
    }

    /// Hands streaming follow ownership cleanly to WebView JS once a send glide or keyboard dismiss settles:
    /// re-arms JS `stickRef = true` via `.scroll(to: "bottom")` and lifts JS scroll-intent suppression so
    /// native `contentSize` KVO stops competing when `dynamicBottomInset == 0`.
    func handoffSendFollowToJSIfActive(force: Bool = false) {
        guard force || isFollowingSendToBottom else { return }
        if isFollowingSendToBottom {
            sendFollowHandedOffToJS = true
        }
        syncDynamicBottomInsetToJS(dynamicBottomInset, suppressIntentMs: 0)
        send(.scroll(to: "bottom"))
        webReportedAtBottom = true
        if showsEndButton {
            showsEndButton = false
        }
    }

    func resetDynamicBottomInset() {
        isKeyboardTransitioning = false
        wasAnchoredAtBottomBeforeKeyboardTransition = false
        cancelScrollToBottomRelay()
        cancelSendFollowToBottom()
        insetAnimationGeneration &+= 1
        let hadInset = dynamicBottomInset > 0 || (webView?.scrollView.contentInset.bottom ?? 0) > 0
        insetPlanner.reset()
        if let scrollView = webView?.scrollView, hadInset {
            var inset = scrollView.contentInset
            inset.bottom = 0
            scrollView.contentInset = inset
            var indicators = scrollView.verticalScrollIndicatorInsets
            indicators.bottom = restingBottomIndicatorInset
            scrollView.verticalScrollIndicatorInsets = indicators
        }
        if hadInset || jsSuppressIntentUntil > 0 {
            syncDynamicBottomInsetToJS(0, suppressIntentMs: 0)
        }
    }

    var isWithinDirectSmoothScrollRange: Bool {
        guard let scrollView = webView?.scrollView else { return true }
        let safeViewport = max(320, scrollView.bounds.height)
        return distanceToEnd <= max(2400, safeViewport * 3.5)
    }

    func scrollToBottomIncludingDynamicInset(animated: Bool) {
        guard let scrollView = webView?.scrollView else { return }
        let minY = -scrollView.adjustedContentInset.top
        let maxY = max(minY, scrollView.contentSize.height + dynamicBottomInset - scrollView.bounds.height)
        scrollView.setContentOffset(
            CGPoint(x: scrollView.contentOffset.x, y: maxY),
            animated: animated && !UIAccessibility.isReduceMotionEnabled
        )
        webReportedAtBottom = true
        if showsEndButton {
            showsEndButton = false
        }
    }

    /// Unified scroll-to-bottom entry point for both the "↓ 到底部" button and sending a message from anywhere
    /// in history (including > 3.5 viewports up while the keyboard or a blocking approval dock is visible).
    func scrollToBottom(forSend: Bool) {
        cancelScrollToBottomRelay()
        guard let sv = webView?.scrollView else {
            send(.scroll(to: "bottom"))
            return
        }
        if isWithinDirectSmoothScrollRange {
            webReportedAtBottom = true
            if showsEndButton {
                showsEndButton = false
            }
            if dynamicBottomInset > 0.5 {
                let minY = -sv.adjustedContentInset.top
                let maxY = max(minY, sv.contentSize.height + dynamicBottomInset - sv.bounds.height)
                animateScrollToBottomRetarget(on: sv, targetY: maxY, duration: 0.28) { [weak self] in
                    guard let self else { return }
                    self.handoffSendFollowToJSIfActive(force: true)
                }
            } else {
                if forSend {
                    sendFollowHandedOffToJS = true
                }
                if !isKeyboardTransitioning {
                    syncDynamicBottomInsetToJS(0, suppressIntentMs: 0)
                }
                send(.scroll(to: "bottom"))
            }
            return
        }

        // Far above bottom (> 3.5 viewports): let WebView JS leap to ~2.2 viewports above bottom so
        // LazyTurns hydrate cleanly without decoding intermediate screens, while native monitors arrival
        // at `webMaxY` and smoothly finishes gliding into `dynamicBottomInset` (keyboard / approval dock).
        startLongRangeScrollToBottomRelay(forSend: forSend, scrollView: sv)
    }

    private func startLongRangeScrollToBottomRelay(forSend: Bool, scrollView: UIScrollView) {
        scrollToBottomRelayActive = true
        scrollToBottomRelayForSend = forSend
        scrollToBottomRelayGeneration &+= 1
        let gen = scrollToBottomRelayGeneration
        scrollToBottomRelayLastY = scrollView.contentOffset.y
        scrollToBottomRelayLastAdvanceAt = CFAbsoluteTimeGetCurrent()
        webReportedAtBottom = true
        if showsEndButton {
            showsEndButton = false
        }
        if !isKeyboardTransitioning {
            syncDynamicBottomInsetToJS(dynamicBottomInset, suppressIntentMs: 0)
        }
        send(.scroll(to: "bottom"))

        scrollToBottomRelayTask = Task { @MainActor [weak self] in
            let deadline = CFAbsoluteTimeGetCurrent() + 2.2
            while let self, !Task.isCancelled,
                  self.scrollToBottomRelayActive,
                  self.scrollToBottomRelayGeneration == gen {
                try? await Task.sleep(for: .milliseconds(80))
                guard !Task.isCancelled,
                      self.scrollToBottomRelayActive,
                      self.scrollToBottomRelayGeneration == gen
                else { break }
                self.advanceScrollToBottomRelayIfNeeded(fromJSState: false)
                if CFAbsoluteTimeGetCurrent() >= deadline {
                    if self.scrollToBottomRelayActive, self.scrollToBottomRelayGeneration == gen {
                        self.advanceScrollToBottomRelayIfNeeded(fromJSState: true)
                        self.cancelScrollToBottomRelay()
                        self.updateEndButton()
                    }
                    break
                }
            }
        }
    }

    private func advanceScrollToBottomRelayIfNeeded(fromJSState: Bool) {
        guard scrollToBottomRelayActive, let sv = webView?.scrollView else { return }
        let currentY = sv.contentOffset.y
        let now = CFAbsoluteTimeGetCurrent()
        if currentY > scrollToBottomRelayLastY + 1 {
            scrollToBottomRelayLastY = currentY
            scrollToBottomRelayLastAdvanceAt = now
        }
        let hasJSStalled = fromJSState || (now - scrollToBottomRelayLastAdvanceAt) >= 0.18
        let minY = -sv.adjustedContentInset.top
        let action = LongRangeBottomRelayPlanner.evaluate(
            contentHeight: Double(sv.contentSize.height),
            viewportHeight: Double(sv.bounds.height),
            minY: Double(minY),
            currentY: Double(currentY),
            dynamicBottomInset: Double(dynamicBottomInset),
            isUserInteracting: sv.isTracking || sv.isDragging,
            isKeyboardTransitioning: isKeyboardTransitioning,
            isWithinDirectSmoothScrollRange: isWithinDirectSmoothScrollRange,
            hasJSStalled: hasJSStalled,
            jsReportedAtBottom: webReportedAtBottom,
            forSend: scrollToBottomRelayForSend
        )
        switch action {
        case .cancel:
            cancelScrollToBottomRelay()
        case .waitForJS:
            break
        case .completeImmediately:
            let wasForSend = scrollToBottomRelayForSend
            cancelScrollToBottomRelay()
            if wasForSend {
                handoffSendFollowToJSIfActive(force: true)
            } else {
                syncDynamicBottomInsetToJS(dynamicBottomInset, suppressIntentMs: 0)
            }
            updateEndButton()
        case .nativeFinishGlide(let targetY, let duration):
            let wasForSend = scrollToBottomRelayForSend
            cancelScrollToBottomRelay()
            webReportedAtBottom = true
            if showsEndButton {
                showsEndButton = false
            }
            animateScrollToBottomRetarget(on: sv, targetY: CGFloat(targetY), duration: duration) { [weak self] in
                guard let self else { return }
                if wasForSend {
                    self.handoffSendFollowToJSIfActive(force: true)
                } else {
                    self.syncDynamicBottomInsetToJS(self.dynamicBottomInset, suppressIntentMs: 0)
                    self.send(.scroll(to: "bottom"))
                }
            }
        }
    }

    func refreshEndButtonAfterKeyboardTransition() {
        isKeyboardTransitioning = false
        let wasAnchored = wasAnchoredAtBottomBeforeKeyboardTransition
        wasAnchoredAtBottomBeforeKeyboardTransition = false

        if let sv = webView?.scrollView {
            // If `keyboardDidChangeFrame` fired slightly before the shrinking animation's completion
            // callback, commit physical `contentInset.bottom` and `__aaExtraBottomInset` cleanly now.
            let hasPendingInsetCommit = abs(sv.contentInset.bottom - dynamicBottomInset) >= 0.5
            if scrollToBottomRelayActive {
                if hasPendingInsetCommit {
                    insetAnimationGeneration &+= 1
                    var inset = sv.contentInset
                    inset.bottom = dynamicBottomInset
                    sv.contentInset = inset
                    syncDynamicBottomInsetToJS(dynamicBottomInset, suppressIntentMs: 120)
                }
                advanceScrollToBottomRelayIfNeeded(fromJSState: false)
                updateEndButton()
                return
            }

            let minY = -sv.adjustedContentInset.top
            let action = PostKeyboardTransitionPlanner.evaluate(
                contentHeight: Double(sv.contentSize.height),
                viewportHeight: Double(sv.bounds.height),
                minY: Double(minY),
                currentY: Double(sv.contentOffset.y),
                dynamicBottomInset: Double(dynamicBottomInset),
                isUserInteracting: sv.isTracking || sv.isDragging,
                isFollowingSend: isFollowingSendToBottom,
                wasAnchoredAtBottomBeforeTransition: wasAnchored,
                webReportedAtBottom: webReportedAtBottom,
                showsScrollToBottom: showsEndButton,
                isWithinDirectSmoothScrollRange: isWithinDirectSmoothScrollRange
            )
            switch action {
            case .smoothCatchUpAndHandoffToJS(let targetY, let duration, let forSend):
                webReportedAtBottom = true
                if showsEndButton {
                    showsEndButton = false
                }
                animateScrollToBottomRetarget(on: sv, targetY: CGFloat(targetY), duration: duration) { [weak self] in
                    guard let self else { return }
                    if forSend {
                        self.handoffSendFollowToJSIfActive(force: true)
                    } else if self.dynamicBottomInset <= 0.5 {
                        self.syncDynamicBottomInsetToJS(0, suppressIntentMs: 0)
                        self.send(.scroll(to: "bottom"))
                    } else {
                        self.syncDynamicBottomInsetToJS(self.dynamicBottomInset, suppressIntentMs: 0)
                    }
                }
            case .handoffToJSImmediately:
                if hasPendingInsetCommit {
                    insetAnimationGeneration &+= 1
                    var inset = sv.contentInset
                    inset.bottom = dynamicBottomInset
                    sv.contentInset = inset
                }
                handoffSendFollowToJSIfActive(force: true)
            case .startLongRangeRelay(let forSend):
                if hasPendingInsetCommit {
                    insetAnimationGeneration &+= 1
                    var inset = sv.contentInset
                    inset.bottom = dynamicBottomInset
                    sv.contentInset = inset
                }
                scrollToBottom(forSend: forSend)
            case .none:
                if hasPendingInsetCommit {
                    insetAnimationGeneration &+= 1
                    var inset = sv.contentInset
                    inset.bottom = dynamicBottomInset
                    sv.contentInset = inset
                    syncDynamicBottomInsetToJS(dynamicBottomInset, suppressIntentMs: 120)
                }
            }
        }
        updateEndButton()
    }

    private var distanceToEnd: CGFloat {
        guard let scrollView = webView?.scrollView else { return 0 }
        return scrollView.contentSize.height + dynamicBottomInset
            - scrollView.contentOffset.y - scrollView.bounds.height
    }

    private func updateEndButton() {
        if isKeyboardTransitioning || scrollToBottomRelayActive {
            return
        }
        if webReportedAtBottom && !showsEndButton {
            return
        }
        let distance = distanceToEnd
        let next = showsEndButton
            ? !(webReportedAtBottom || distance <= EndButton.hideDistance)
            : (isReady && !webReportedAtBottom && distance > EndButton.showDistance)
        if next != showsEndButton {
            showsEndButton = next
            if next {
                insetPlanner.noteScrolledAwayFromBottom()
            }
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        #if DEBUG
        if message.name == "aaDebugLog" {
            NSLog("[WebViewJS] %@", String(describing: message.body))
            return
        }
        #endif
        guard message.name == Self.messageHandlerName,
              let raw = BridgeFoundationCodec.toJSONValue(message.body),
              let parsed = WebToNativeMessage.parse(raw)
        else {
            return
        }

        switch parsed {
        case .ready:
            #if DEBUG
            NSLog("[WebViewBridge] Received READY!")
            #endif
            if !isReady { isReady = true }
            inFlight = false
            resetHorizontalGestureLock()
            resetNativeScrollActivityState(notifyJS: false)
            if shouldDeferOlderPrepend() {
                let held = (webView?.scrollView.isTracking ?? false) || (webView?.scrollView.isDragging ?? false)
                syncNativeScrollActiveToJS(true, touchHeld: held)
            }
            if dynamicBottomInset > 0 {
                syncDynamicBottomInsetToJS(dynamicBottomInset, suppressIntentMs: 0)
            }
            if let envelope = outboundQueue.markReady() {
                dispatch(envelope)
            }
            onReady?()
        case .scrollState(let atBottom, _):
            if webReportedAtBottom != atBottom {
                webReportedAtBottom = atBottom
            }
            if scrollToBottomRelayActive {
                advanceScrollToBottomRelayIfNeeded(fromJSState: true)
            }
            updateEndButton()
        case .chromeGestureLock(let horizontal):
            setHorizontalGestureLocked(horizontal)
        default:
            break
        }
        onMessage?(parsed)
    }

    // MARK: - UIScrollViewDelegate (Scroll Hysteresis, Safe Older-History Prepend + Disable Pinch-to-Zoom)

    private static func envelopeContainsOlderPrepend(_ envelope: JSONValue) -> Bool {
        guard let type = envelope["type"]?.stringValue else { return false }
        if type == "aap.older" { return true }
        if type == "batch", let items = envelope["messages"]?.arrayValue {
            return items.contains { $0["type"]?.stringValue == "aap.older" }
        }
        return false
    }

    private func clearPendingOlderDeliveries() {
        pendingOlderSettleTask?.cancel()
        pendingOlderSettleTask = nil
        pendingOlderRecheckTask?.cancel()
        pendingOlderRecheckTask = nil
        pendingOlderDeliveries.removeAll()
    }

    private func resetNativeScrollActivityState(notifyJS: Bool) {
        nativeScrollIdleTask?.cancel()
        nativeScrollIdleTask = nil
        nativeScrollRecheckTask?.cancel()
        nativeScrollRecheckTask = nil
        let wasActive = jsNativeScrollActive
        let wasHeld = jsNativeTouchHeld
        jsNativeScrollActive = false
        jsNativeTouchHeld = false
        if notifyJS, (wasActive || wasHeld), isReady, let wv = webView {
            wv.evaluateJavaScript(
                "window.__aaNativeScrollActive=false;window.__aaNativeTouchHeld=false;window.dispatchEvent(new Event('aa:native-scroll-idle'));",
                completionHandler: nil
            )
        }
    }

    /// Mirrors UIKit drag/deceleration/overscroll activity & finger-held state into WebContent so
    /// `LazyTurn`/`LazyBlock` defer hydrating unmeasured above-viewport blocks until velocity reaches 0
    /// and never force-flush while the user holds their finger stationary on screen.
    private func syncNativeScrollActiveToJS(_ active: Bool, touchHeld: Bool? = nil) {
        guard isReady, let wv = webView else {
            nativeScrollIdleTask?.cancel()
            nativeScrollIdleTask = nil
            nativeScrollRecheckTask?.cancel()
            nativeScrollRecheckTask = nil
            jsNativeScrollActive = false
            jsNativeTouchHeld = false
            return
        }
        let nextHeld = active ? (touchHeld ?? jsNativeTouchHeld) : false
        if active {
            if !jsNativeScrollActive || jsNativeTouchHeld != nextHeld {
                jsNativeScrollActive = true
                jsNativeTouchHeld = nextHeld
                wv.evaluateJavaScript(
                    "window.__aaNativeScrollActive=true;window.__aaNativeTouchHeld=\(nextHeld ? "true" : "false");",
                    completionHandler: nil
                )
            }
            ensureNativeScrollRecheck()
            return
        }
        nativeScrollIdleTask?.cancel()
        nativeScrollIdleTask = nil
        nativeScrollRecheckTask?.cancel()
        nativeScrollRecheckTask = nil
        guard jsNativeScrollActive || jsNativeTouchHeld else { return }
        jsNativeScrollActive = false
        jsNativeTouchHeld = false
        wv.evaluateJavaScript(
            "window.__aaNativeScrollActive=false;window.__aaNativeTouchHeld=false;window.dispatchEvent(new Event('aa:native-scroll-idle'));",
            completionHandler: nil
        )
    }

    /// Persistent non-forcing recheck loop (mirroring `schedulePendingOlderRecheck`) kept alive for
    /// as long as `jsNativeScrollActive == true` so even if UIKit aborts deceleration without firing
    /// `scrollViewDidEndDecelerating` or `.ready` attaches mid-drag, JS still receives `aa:native-scroll-idle`.
    private func ensureNativeScrollRecheck() {
        guard nativeScrollRecheckTask == nil, jsNativeScrollActive else { return }
        nativeScrollRecheckTask = Task { @MainActor [weak self] in
            while let self, !Task.isCancelled, self.jsNativeScrollActive {
                try? await Task.sleep(for: .milliseconds(180))
                guard !Task.isCancelled, self.jsNativeScrollActive else { break }
                if let sv = self.webView?.scrollView {
                    let held = sv.isTracking || sv.isDragging
                    if self.jsNativeTouchHeld != held {
                        self.syncNativeScrollActiveToJS(true, touchHeld: held)
                    }
                }
                if !self.shouldDeferOlderPrepend() {
                    self.scheduleNativeScrollIdleFlush(delayMs: 60)
                }
            }
            self?.nativeScrollRecheckTask = nil
        }
    }

    private func scheduleNativeScrollIdleFlush(delayMs: Int = 60) {
        guard jsNativeScrollActive, nativeScrollIdleTask == nil else { return }
        nativeScrollIdleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard let self, !Task.isCancelled else { return }
            self.nativeScrollIdleTask = nil
            if self.shouldDeferOlderPrepend() {
                self.ensureNativeScrollRecheck()
            } else {
                self.syncNativeScrollActiveToJS(false)
            }
        }
    }

    /// Prepending turns above the viewport while UIKit's `UIScrollView` is actively tracking a touch,
    /// coasting with inertial momentum, or rubber-banding past the top edge (`contentOffset.y < minY`)
    /// causes WebKit's UIProcess to ignore WebContent's compensating `scrollTop` write while accepting
    /// the new layer tree, flashing violently to turn 0. Deferring delivery until the scroll view rests
    /// cleanly (and pre-encoding JSON while waiting) eliminates both flash and multi-swipe races.
    private func shouldDeferOlderPrepend() -> Bool {
        guard let sv = webView?.scrollView else { return false }
        let minY = -sv.adjustedContentInset.top
        return sv.isTracking || sv.isDragging || sv.isDecelerating || sv.contentOffset.y < minY - 0.01
    }

    private func enqueueDeferredOlder(envelope: JSONValue, encodedJSON: String? = nil, insertAtFront: Bool = false) {
        nextPendingOlderID += 1
        let item = PendingOlderDelivery(
            id: nextPendingOlderID,
            envelope: envelope,
            encodedJSON: encodedJSON,
            encodingStarted: encodedJSON != nil
        )
        if insertAtFront {
            pendingOlderDeliveries.insert(item, at: 0)
        } else {
            pendingOlderDeliveries.append(item)
        }
        preEncodePendingOlderIfNeeded()
        schedulePendingOlderRecheck()
        if !shouldDeferOlderPrepend() {
            schedulePendingOlderSettleFlush()
        }
    }

    private func preEncodePendingOlderIfNeeded() {
        let epoch = pageEpoch
        for idx in pendingOlderDeliveries.indices {
            guard !pendingOlderDeliveries[idx].encodingStarted,
                  pendingOlderDeliveries[idx].encodedJSON == nil
            else {
                continue
            }
            pendingOlderDeliveries[idx].encodingStarted = true
            let itemID = pendingOlderDeliveries[idx].id
            let envelope = pendingOlderDeliveries[idx].envelope
            Task.detached(priority: .userInitiated) { [weak self] in
                let encoded = try? BridgeOutboundQueue.jsonString(for: envelope)
                await MainActor.run { [weak self] in
                    guard let self, self.pageEpoch == epoch else { return }
                    guard let matchIdx = self.pendingOlderDeliveries.firstIndex(where: { $0.id == itemID }) else {
                        return
                    }
                    if let encoded {
                        self.pendingOlderDeliveries[matchIdx].encodedJSON = encoded
                        if !self.shouldDeferOlderPrepend() {
                            self.schedulePendingOlderSettleFlush()
                        }
                    } else {
                        self.pendingOlderDeliveries.remove(at: matchIdx)
                    }
                }
            }
        }
    }

    /// Lightweight non-forcing recheck in case UIKit stops scrolling without firing an end-deceleration
    /// callback. Never forces a prepend while the user is touching, flinging, or rubber-banding.
    private func schedulePendingOlderRecheck() {
        guard pendingOlderRecheckTask == nil, !pendingOlderDeliveries.isEmpty else { return }
        pendingOlderRecheckTask = Task { @MainActor [weak self] in
            while let self, !Task.isCancelled, !self.pendingOlderDeliveries.isEmpty {
                try? await Task.sleep(for: .milliseconds(180))
                guard !Task.isCancelled else { break }
                if !self.shouldDeferOlderPrepend() {
                    self.schedulePendingOlderSettleFlush()
                }
            }
            self?.pendingOlderRecheckTask = nil
        }
    }

    /// Waits a brief 80ms quiet-rest window after a top bounce / drag ends before injecting pre-encoded
    /// `aap.older` directly into WebContent, so rapid repeated upward swipes at the top cancel the timer
    /// instead of racing an in-flight IPC commit.
    private func schedulePendingOlderSettleFlush() {
        guard !pendingOlderDeliveries.isEmpty,
              isReady,
              !shouldDeferOlderPrepend(),
              pendingOlderSettleTask == nil
        else {
            return
        }
        pendingOlderSettleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(80))
            guard let self, !Task.isCancelled else { return }
            self.pendingOlderSettleTask = nil
            self.flushOnePendingOlderNow()
        }
    }

    private func flushOnePendingOlderNow() {
        guard isReady,
              !inFlight,
              !pendingOlderDeliveries.isEmpty,
              !shouldDeferOlderPrepend(),
              let wv = webView
        else {
            return
        }
        guard let jsonString = pendingOlderDeliveries[0].encodedJSON else {
            preEncodePendingOlderIfNeeded()
            return
        }
        pendingOlderDeliveries.removeFirst()
        if pendingOlderDeliveries.isEmpty {
            pendingOlderRecheckTask?.cancel()
            pendingOlderRecheckTask = nil
        }
        inFlight = true
        displayLink?.isPaused = true
        suppressBottomFollowUntil = CFAbsoluteTimeGetCurrent() + 0.65
        deliverJSONString(jsonString, on: wv, epoch: pageEpoch)
    }

    func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
        pendingOlderSettleTask?.cancel()
        pendingOlderSettleTask = nil
        nativeScrollIdleTask?.cancel()
        nativeScrollIdleTask = nil
        syncNativeScrollActiveToJS(true, touchHeld: true)
        cancelScrollToBottomRelay()
        cancelSendFollowToBottom()
        wasAnchoredAtBottomBeforeKeyboardTransition = false
        insetPlanner.noteUserDidScroll()
        let insetWasDeferred = abs(scrollView.contentInset.bottom - dynamicBottomInset) >= 0.5
        if insetWasDeferred {
            insetAnimationGeneration &+= 1
            var inset = scrollView.contentInset
            inset.bottom = dynamicBottomInset
            scrollView.contentInset = inset
        }
        if insetWasDeferred || jsSuppressIntentUntil > CFAbsoluteTimeGetCurrent() {
            syncDynamicBottomInsetToJS(dynamicBottomInset, suppressIntentMs: 0)
        }
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        if scrollToBottomRelayActive {
            advanceScrollToBottomRelayIfNeeded(fromJSState: false)
        }
        updateEndButton()
        let deferring = shouldDeferOlderPrepend()
        if deferring {
            nativeScrollIdleTask?.cancel()
            nativeScrollIdleTask = nil
            syncNativeScrollActiveToJS(true, touchHeld: scrollView.isTracking || scrollView.isDragging)
        } else if jsNativeScrollActive {
            scheduleNativeScrollIdleFlush(delayMs: 60)
        }
        guard !pendingOlderDeliveries.isEmpty else { return }
        if deferring {
            pendingOlderSettleTask?.cancel()
            pendingOlderSettleTask = nil
        } else {
            schedulePendingOlderSettleFlush()
        }
    }

    func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
        if jsNativeScrollActive {
            syncNativeScrollActiveToJS(true, touchHeld: false)
        }
        if !decelerate {
            if !shouldDeferOlderPrepend() {
                scheduleNativeScrollIdleFlush(delayMs: 60)
                if !pendingOlderDeliveries.isEmpty {
                    schedulePendingOlderSettleFlush()
                }
            } else {
                ensureNativeScrollRecheck()
            }
        } else {
            ensureNativeScrollRecheck()
        }
    }

    func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) {
        scheduleNativeScrollIdleFlush(delayMs: 60)
        if !pendingOlderDeliveries.isEmpty && !shouldDeferOlderPrepend() {
            schedulePendingOlderSettleFlush()
        }
    }

    func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
        scheduleNativeScrollIdleFlush(delayMs: 60)
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        nil
    }

    func scrollViewWillBeginZooming(_ scrollView: UIScrollView, with view: UIView?) {
        scrollView.pinchGestureRecognizer?.isEnabled = false
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        resetHorizontalGestureLock()
        resetNativeScrollActivityState(notifyJS: false)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        webView.scrollView.pinchGestureRecognizer?.isEnabled = false
        resetHorizontalGestureLock()
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        if navigationAction.request.url?.scheme == StaticBundleSchemeHandler.scheme,
           navigationAction.navigationType != .linkActivated {
            decisionHandler(.allow)
        } else if navigationAction.targetFrame?.isMainFrame == false {
            decisionHandler(.allow)
        } else {
            if let url = navigationAction.request.url {
                onMessage?(.navOpenLink(url: url.absoluteString))
            }
            decisionHandler(.cancel)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            onMessage?(.navOpenLink(url: url.absoluteString))
        }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        isReady = false
        inFlight = false
        showsEndButton = false
        hasSentTheme = false
        hasSentLocale = false
        resetHorizontalGestureLock()
        cancelScrollToBottomRelay()
        cancelSendFollowToBottom()
        wasAnchoredAtBottomBeforeKeyboardTransition = false
        jsSuppressIntentUntil = 0
        clearPendingOlderDeliveries()
        resetNativeScrollActivityState(notifyJS: false)
        let prevPrefs = lastPrefs
        lastPrefs = nil
        pageEpoch += 1
        outboundQueue.reset()
        outboundQueue.enqueue(.chromeTheme(lastTheme))
        outboundQueue.enqueue(.chromeLocale(lastLocale))
        if let prevPrefs {
            outboundQueue.enqueue(.chromePrefs(prevPrefs))
        }
        if let lastRoute {
            outboundQueue.enqueue(.chromeRoute(lastRoute))
        }
        webView.load(URLRequest(url: StaticBundleSchemeHandler.entryURL))
        onProcessTerminated?()
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        completionHandler()
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(false)
    }

    private static func documentStartScript(
        scheme: String,
        insets: BridgeInsets,
        fontScale: Double,
        opaqueBackground: Bool
    ) -> String {
        let isDark = scheme == "dark" ? "true" : "false"
        let bgRule = opaqueBackground
            ? "background: var(--background, \(scheme == "dark" ? "#000000" : "#ffffff")) !important;"
            : "background: transparent !important;"
        return """
        (function() {
          const root = document.documentElement;
          root.classList.toggle('dark', \(isDark));
          root.style.colorScheme = \(isDark) ? 'dark' : 'light';
          root.dataset.mobileEmbed = 'true';
          window.aaNative = true;
          root.style.setProperty('--aa-inset-top', '\(insets.top)px');
          root.style.setProperty('--aa-inset-bottom', '\(insets.bottom)px');
          root.style.setProperty('--aa-inset-left', '\(insets.left)px');
          root.style.setProperty('--aa-inset-right', '\(insets.right)px');
          root.style.setProperty('--aa-font-scale', '\(fontScale)');
          function lockViewport() {
            let meta = document.querySelector('meta[name="viewport"]');
            if (!meta) {
              meta = document.createElement('meta');
              meta.name = 'viewport';
              (document.head || root).appendChild(meta);
            }
            meta.setAttribute('content', 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover');
          }
          lockViewport();
          document.addEventListener('DOMContentLoaded', lockViewport, { once: true });
          document.addEventListener('gesturestart', function(e) { e.preventDefault(); }, { passive: false });
          document.addEventListener('gesturechange', function(e) { e.preventDefault(); }, { passive: false });
          const style = document.createElement('style');
          style.textContent = `
            html, body {
              \(bgRule)
              touch-action: pan-x pan-y;
              -webkit-tap-highlight-color: transparent !important;
              -webkit-touch-callout: none !important;
              font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif !important;
            }
            button, a, [role="button"], nav, header {
              -webkit-user-select: none !important;
              user-select: none !important;
            }
          `;
          (document.head || root).appendChild(style);
          \(Self.debugLogBootstrapJS)
        })();
        """
    }

    private static var debugLogBootstrapJS: String {
        #if DEBUG
        return """
        window.addEventListener('error', function(e) {
          try { window.webkit.messageHandlers.aaDebugLog.postMessage('ERR: ' + (e.message || e) + ' @ ' + (e.filename || '') + ':' + (e.lineno || '')); } catch(_) {}
        });
        window.addEventListener('unhandledrejection', function(e) {
          try { window.webkit.messageHandlers.aaDebugLog.postMessage('REJ: ' + String(e.reason)); } catch(_) {}
        });
        const _ce = console.error;
        console.error = function() {
          try { window.webkit.messageHandlers.aaDebugLog.postMessage('CONSOLE.ERR: ' + Array.from(arguments).map(String).join(' ')); } catch(_) {}
          return _ce.apply(console, arguments);
        };
        """
        #else
        return ""
        #endif
    }
}

private final class DisplayLinkProxy: NSObject {
    let action: () -> Void
    init(_ action: @escaping () -> Void) { self.action = action }
    @objc func tick() { action() }
}

private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?
    init(target: any WKScriptMessageHandler) { self.target = target }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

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
