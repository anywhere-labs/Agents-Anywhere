import AAClientCore
import MeshCall
import Observation
import QuartzCore
import UIKit
import WebKit

/// Single long-lived `WKWebView` host for the main shell (`aa.native/3`), incorporating `v3poc/ios` scroll-edge
/// polish, `CADisplayLink` frame-synced outbox backpressure, native KVO hysteresis for the `到底部` pill, and
/// automatic Jetsam recovery — never recreated across route switches (`newSession` ↔ `chat` ↔ `device` ↔ `drive`).
@MainActor
@Observable
final class NativeWebViewHost: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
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

    @ObservationIgnored private(set) var webView: WKWebView?
    private(set) var isReady = false
    private(set) var webReportedAtBottom = true
    private(set) var showsEndButton = false

    @ObservationIgnored private var lastTheme: BridgeTheme = BridgeTheme(scheme: "light")
    @ObservationIgnored private var lastLocale: String = "zh-CN"
    @ObservationIgnored private var lastRoute: BridgeRoute?

    @ObservationIgnored var onMessage: ((WebToNativeMessage) -> Void)?
    @ObservationIgnored var onReady: (() -> Void)?
    @ObservationIgnored var onProcessTerminated: (() -> Void)?

    init(
        bundleRoot: URL = StaticBundleSchemeHandler.defaultBundleRoot(),
        opaqueBackground: Bool = false
    ) {
        self.schemeHandler = StaticBundleSchemeHandler(bundleRoot: bundleRoot)
        self.opaqueBackground = opaqueBackground
        super.init()
    }

    /// Computes the Web `rem` font scale anchored on iOS's native 17pt `.body` typography reference
    /// (`--reading-size: 0.9375rem` = 15px at scale 1.0 → `17px` at default Dynamic Type `17 / 15 = 1.133`),
    /// scaling proportionally with `UITraitPreferredContentSizeCategory`.
    static func bodyAnchoredWebFontScale(for traitCollection: UITraitCollection) -> Double {
        let bodyPoints = UIFontMetrics(forTextStyle: .body).scaledValue(for: 17.0, compatibleWith: traitCollection)
        return Double(((bodyPoints / 15.0) * 1000).rounded() / 1000)
    }

    /// Creates the single WKWebView ONLY once the host view is in a window (prevents UIKit delayed-touch crashes).
    func ensureWebView(initialScheme: String, initialInsets: BridgeInsets, initialFontScale: Double = 1.133) -> WKWebView {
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
        scrollView.minimumZoomScale = 1
        scrollView.maximumZoomScale = 1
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
        scrollObservations = [
            scrollView.observe(\.contentOffset) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.updateEndButton() }
            },
            scrollView.observe(\.contentSize) { [weak self] _, _ in
                MainActor.assumeIsolated { self?.updateEndButton() }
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
        outboundQueue.reset()
    }

    func send(_ message: NativeToWebMessage) {
        switch message {
        case .chromeTheme(let theme):
            lastTheme = theme
            webView?.scrollView.verticalScrollIndicatorInsets = UIEdgeInsets(
                top: theme.insets.top,
                left: 0,
                bottom: theme.insets.bottom,
                right: 0
            )
        case .chromeLocale(let locale):
            lastLocale = locale
        case .chromeRoute(let route):
            lastRoute = route
            webReportedAtBottom = true
            showsEndButton = false
        default:
            break
        }
        outboundQueue.enqueue(message)
        schedulePump()
    }

    private func schedulePump() {
        guard isReady else { return }
        if displayLink == nil {
            let link = CADisplayLink(
                target: DisplayLinkProxy { [weak self] in self?.pump() },
                selector: #selector(DisplayLinkProxy.tick)
            )
            link.add(to: .main, forMode: .common)
            displayLink = link
        }
        displayLink?.isPaused = false
    }

    private func pump() {
        guard isReady, !inFlight else { return }
        guard let envelope = outboundQueue.flushIfReady() else {
            displayLink?.isPaused = true
            return
        }
        dispatch(envelope)
    }

    private func dispatch(_ envelope: JSONValue) {
        guard let webView, let js = try? BridgeOutboundQueue.javaScriptDispatchCall(for: envelope) else { return }
        inFlight = true
        let epoch = pageEpoch
        webView.evaluateJavaScript(js) { [weak self] _, error in
            #if DEBUG
            if let error {
                NSLog("[WebViewBridge] evaluateJavaScript error: %@", error.localizedDescription)
            }
            #endif
            guard let self, self.pageEpoch == epoch else { return }
            self.inFlight = false
            self.pump()
        }
    }

    // MARK: - Scroll-to-End Pill Hysteresis

    private var distanceToEnd: CGFloat {
        guard let scrollView = webView?.scrollView else { return 0 }
        return scrollView.contentSize.height + scrollView.adjustedContentInset.bottom
            - scrollView.contentOffset.y - scrollView.bounds.height
    }

    private func updateEndButton() {
        let distance = distanceToEnd
        let next = showsEndButton
            ? !(webReportedAtBottom || distance <= EndButton.hideDistance)
            : (isReady && !webReportedAtBottom && distance > EndButton.showDistance)
        if next != showsEndButton {
            showsEndButton = next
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
              JSONSerialization.isValidJSONObject(message.body),
              let data = try? JSONSerialization.data(withJSONObject: message.body),
              let raw = try? JSONValue(json: data),
              let parsed = WebToNativeMessage.parse(raw)
        else {
            return
        }

        switch parsed {
        case .ready:
            #if DEBUG
            NSLog("[WebViewBridge] Received READY!")
            #endif
            isReady = true
            inFlight = false
            if let envelope = outboundQueue.markReady() {
                dispatch(envelope)
            }
            onReady?()
        case .scrollState(let atBottom, _):
            webReportedAtBottom = atBottom
            updateEndButton()
        default:
            break
        }
        onMessage?(parsed)
    }

    // MARK: - WKNavigationDelegate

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
        pageEpoch += 1
        outboundQueue.reset()
        outboundQueue.enqueue(.chromeTheme(lastTheme))
        outboundQueue.enqueue(.chromeLocale(lastLocale))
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
          const style = document.createElement('style');
          style.textContent = `
            html, body {
              \(bgRule)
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
