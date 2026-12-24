// `aa.native/3` outbound bridge pump, incoming `WKScriptMessageHandler`, navigation policies, and Jetsam recovery.

import AAClientCore
import MeshCall
import QuartzCore
import UIKit
import WebKit

extension NativeWebViewHost: WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    // MARK: - Outbound Bridge Transport & `CADisplayLink` Backpressure Pump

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

    func schedulePump() {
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

    func dispatch(_ envelope: JSONValue) {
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

    func deliverJSONString(_ jsonString: String, on webView: WKWebView, epoch: Int) {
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

    // MARK: - WKNavigationDelegate & Jetsam Recovery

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
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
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
        completionHandler: @escaping @MainActor () -> Void
    ) {
        completionHandler()
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping @MainActor (Bool) -> Void
    ) {
        completionHandler(false)
    }
}
