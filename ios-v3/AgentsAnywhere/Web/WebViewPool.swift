import AAClientCore
import MeshCall
import UIKit
import WebKit

/// Anti-WebView-Tell WKWebView host managing a single reusable WKWebView instance and its `aa.native/3` bridge:
/// - Transparent background + `.atDocumentStart` theme/insets bootstrap (zero white flash).
/// - Disables pinch zoom, back/forward swipe, tap highlights, callouts, and raw JS alert/confirm boxes.
/// - Coalesces outbound bridge messages into ~16ms frame batches and buffers until `ready`.
/// - Automatically recovers if iOS Jetsam terminates the WebContent process.
final class NativeWebViewHost: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    static let messageHandlerName = "aa"

    private let outboundQueue = BridgeOutboundQueue()
    private let schemeHandler: StaticBundleSchemeHandler
    private var flushScheduled = false
    private(set) var webView: WKWebView?
    private(set) var isReady = false

    private var lastTheme: BridgeTheme = BridgeTheme(scheme: "light")
    private var lastLocale: String = "zh-CN"
    private var lastRoute: BridgeRoute?

    var onMessage: ((WebToNativeMessage) -> Void)?
    var onReady: (() -> Void)?
    var onProcessTerminated: (() -> Void)?

    init(bundleRoot: URL = StaticBundleSchemeHandler.defaultBundleRoot()) {
        self.schemeHandler = StaticBundleSchemeHandler(bundleRoot: bundleRoot)
        super.init()
    }

    /// Creates the WKWebView ONLY once the host view is attached to a window (prevents iOS touch delay bugs).
    func ensureWebView(initialScheme: String, initialInsets: BridgeInsets) -> WKWebView {
        if let existing = webView { return existing }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.setURLSchemeHandler(schemeHandler, forURLScheme: StaticBundleSchemeHandler.scheme)

        // Inject initial theme + insets + anti-web-tell CSS BEFORE first paint so there is zero flash.
        let bootstrapJS = Self.documentStartScript(scheme: initialScheme, insets: initialInsets)
        config.userContentController.addUserScript(
            WKUserScript(source: bootstrapJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        )
        config.userContentController.add(WeakScriptMessageProxy(target: self), name: Self.messageHandlerName)
        #if DEBUG
        config.userContentController.add(WeakScriptMessageProxy(target: self), name: "aaDebugLog")
        #endif

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.isOpaque = false
        wv.backgroundColor = .clear
        wv.scrollView.backgroundColor = .clear
        wv.underPageBackgroundColor = .systemBackground
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.scrollView.keyboardDismissMode = .interactive
        wv.scrollView.scrollsToTop = true
        wv.allowsBackForwardNavigationGestures = false
        wv.navigationDelegate = self
        wv.uiDelegate = self
        #if DEBUG
        if #available(iOS 16.4, *) {
            wv.isInspectable = true
        }
        #endif

        self.webView = wv
        wv.load(URLRequest(url: StaticBundleSchemeHandler.entryURL))
        return wv
    }

    func send(_ message: NativeToWebMessage) {
        switch message {
        case .chromeTheme(let theme): lastTheme = theme
        case .chromeLocale(let locale): lastLocale = locale
        case .chromeRoute(let route): lastRoute = route
        default: break
        }
        outboundQueue.enqueue(message)
        scheduleFlush()
    }

    private func scheduleFlush() {
        guard isReady, !flushScheduled else { return }
        flushScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(16)) { [weak self] in
            self?.flushNow()
        }
    }

    private func flushNow() {
        flushScheduled = false
        guard let envelope = outboundQueue.flushIfReady() else { return }
        dispatch(envelope)
    }

    private func dispatch(_ envelope: JSONValue) {
        guard let webView, let js = try? BridgeOutboundQueue.javaScriptDispatchCall(for: envelope) else { return }
        webView.evaluateJavaScript(js, completionHandler: nil)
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
            #if DEBUG
            NSLog("[WebViewBridge] Failed to parse message name=%@ body=%@", message.name, String(describing: message.body))
            #endif
            return
        }

        if case .ready = parsed {
            #if DEBUG
            NSLog("[WebViewBridge] Received READY!")
            #endif
            isReady = true
            if let envelope = outboundQueue.markReady() {
                dispatch(envelope)
            }
            onReady?()
        }
        onMessage?(parsed)
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        // Only allow navigating inside our signed local `aa-app://` bundle; external links go through `nav.open_link`.
        if navigationAction.request.url?.scheme == StaticBundleSchemeHandler.scheme {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Seamless Jetsam recovery: reset bridge queue, reload static bundle, and re-enqueue last theme/locale/route.
        isReady = false
        outboundQueue.reset()
        outboundQueue.enqueue(.chromeTheme(lastTheme))
        outboundQueue.enqueue(.chromeLocale(lastLocale))
        if let lastRoute {
            outboundQueue.enqueue(.chromeRoute(lastRoute))
        }
        webView.load(URLRequest(url: StaticBundleSchemeHandler.entryURL))
        onProcessTerminated?()
    }

    // MARK: - WKUIDelegate (Block ugly browser JS alert/confirm/prompt boxes)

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

    private static func documentStartScript(scheme: String, insets: BridgeInsets) -> String {
        let isDark = scheme == "dark" ? "true" : "false"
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
          const style = document.createElement('style');
          style.textContent = `
            html, body {
              background: transparent !important;
              -webkit-tap-highlight-color: transparent !important;
              -webkit-touch-callout: none !important;
              font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif !important;
            }
            button, a, [role="button"], nav, header {
              -webkit-user-select: none !important;
              user-select: none !important;
            }
            input, textarea { font-size: max(16px, 1em) !important; }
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

/// Breaks retain cycle between `WKUserContentController` and `NativeWebViewHost`.
private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    private weak var target: (any WKScriptMessageHandler)?

    init(target: any WKScriptMessageHandler) {
        self.target = target
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
