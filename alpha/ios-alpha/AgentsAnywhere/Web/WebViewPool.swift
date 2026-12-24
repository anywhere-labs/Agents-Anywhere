// Single long-lived `WKWebView` host (`NativeWebViewHost`) configuration, lifecycle, and document-start script injection.
//
// Responsibilities are decomposed into focused sibling files under `AgentsAnywhere/Web/`:
// - `WebViewPool.swift`: `NativeWebViewHost` state, `WKWebView` creation/teardown & document-start bootstrap JS
// - `NativeWebViewHost+BridgeTransport.swift`: `CADisplayLink` outbox pump, `WKScriptMessageHandler`, navigation & Jetsam recovery
// - `NativeWebViewHost+ScrollSync.swift`: dynamic bottom-inset keyboard synchronization, long-range bottom relay & end-pill hysteresis
// - `NativeWebViewHost+OlderHistoryDeferral.swift`: `UIScrollViewDelegate`, native scroll mirroring & safe `aap.older` deferral
// - `PrewarmedSettingsWebHost.swift`: sheet-scoped prewarmed WebView pool for Device/Account settings
// - `PrewarmedSettingsSectionViewController.swift`: SwiftUI/UIKit parking container & snapshot-preserving section host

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
final class NativeWebViewHost: NSObject {
    static let messageHandlerName = "aa"

    /// Constant JS trampoline passed to `WKWebView.callAsyncJavaScript` so JavaScriptCore compiles it once
    /// and parses the payload string via its native C++ `JSON.parse` fast path instead of lexing megabytes
    /// of JS source literals on every dispatch.
    static let receiveJSONScript = "window.aa && window.aa.receive(JSON.parse(p));"

    enum EndButton {
        static let showDistance: CGFloat = 160
        static let hideDistance: CGFloat = 24
    }

    struct PendingOlderDelivery {
        let id: Int
        let envelope: JSONValue
        var encodedJSON: String?
        var encodingStarted: Bool = false
    }

    @ObservationIgnored let outboundQueue = BridgeOutboundQueue()
    @ObservationIgnored let schemeHandler: StaticBundleSchemeHandler
    /// When `true` (used by `ConversationPanelSheet`), the WebView renders Web's native opaque `--background`
    /// (`#FFFFFF` light / `#000000` dark) instead of forcing transparency over iOS sheet material.
    let opaqueBackground: Bool
    @ObservationIgnored var displayLink: CADisplayLink?
    @ObservationIgnored var inFlight = false
    @ObservationIgnored var pageEpoch = 0
    @ObservationIgnored var scrollObservations: [NSKeyValueObservation] = []
    @ObservationIgnored var lastObservedContentHeight: CGFloat = -1
    @ObservationIgnored var insetPlanner = DynamicBottomInsetScrollPlanner()
    @ObservationIgnored var insetAnimationGeneration: UInt64 = 0
    @ObservationIgnored var restingBottomIndicatorInset: CGFloat = 0

    var dynamicBottomInset: CGFloat {
        CGFloat(insetPlanner.currentInset)
    }

    @ObservationIgnored var isKeyboardTransitioning: Bool = false
    @ObservationIgnored var wasAnchoredAtBottomBeforeKeyboardTransition: Bool = false
    @ObservationIgnored var jsSuppressIntentUntil: CFAbsoluteTime = 0
    @ObservationIgnored var nextPendingOlderID = 0
    @ObservationIgnored var pendingOlderDeliveries: [PendingOlderDelivery] = []
    @ObservationIgnored var pendingOlderSettleTask: Task<Void, Never>?
    @ObservationIgnored var pendingOlderRecheckTask: Task<Void, Never>?
    @ObservationIgnored var jsNativeScrollActive: Bool = false
    @ObservationIgnored var jsNativeTouchHeld: Bool = false
    @ObservationIgnored var nativeScrollIdleTask: Task<Void, Never>?
    @ObservationIgnored var nativeScrollRecheckTask: Task<Void, Never>?
    @ObservationIgnored var suppressBottomFollowUntil: CFAbsoluteTime = 0
    @ObservationIgnored var sendFollowBottomUntil: CFAbsoluteTime = 0
    @ObservationIgnored var sendFollowHandedOffToJS: Bool = false
    @ObservationIgnored var scrollToBottomRelayActive: Bool = false
    @ObservationIgnored var scrollToBottomRelayForSend: Bool = false
    @ObservationIgnored var scrollToBottomRelayLastY: CGFloat = -.greatestFiniteMagnitude
    @ObservationIgnored var scrollToBottomRelayLastAdvanceAt: CFAbsoluteTime = 0
    @ObservationIgnored var scrollToBottomRelayTask: Task<Void, Never>?
    @ObservationIgnored var scrollToBottomRelayGeneration: UInt64 = 0

    @ObservationIgnored private(set) var webView: WKWebView?
    var isReady = false
    var webReportedAtBottom = true
    var showsEndButton = false

    @ObservationIgnored var lastTheme: BridgeTheme = BridgeTheme(scheme: "light")
    @ObservationIgnored var hasSentTheme = false
    @ObservationIgnored var lastLocale: String = "zh-CN"
    @ObservationIgnored var hasSentLocale = false
    @ObservationIgnored var lastPrefs: [String: JSONValue]?
    @ObservationIgnored var lastRoute: BridgeRoute?

    @ObservationIgnored var onMessage: ((WebToNativeMessage) -> Void)?
    @ObservationIgnored var onReady: (() -> Void)?
    @ObservationIgnored var onProcessTerminated: (() -> Void)?
    /// Non-observed lock mirrored from WebView `chrome.gesture_lock` (`touchstart` inside a
    /// right-scrolled horizontal table/code block) so gesture evaluation incurs zero SwiftUI invalidations.
    @ObservationIgnored private(set) var isHorizontalGestureLocked = false
    @ObservationIgnored var onHorizontalGestureLockChanged: ((Bool) -> Void)?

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
                    self?.handleContentSizeChanged(scrollView: sv)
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

    // MARK: - Document-Start Bootstrap Script Injection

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

final class DisplayLinkProxy: NSObject {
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
