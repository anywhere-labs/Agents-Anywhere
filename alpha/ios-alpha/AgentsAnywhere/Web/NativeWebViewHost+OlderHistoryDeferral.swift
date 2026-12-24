// `UIScrollViewDelegate`, native scroll activity mirroring into WebContent, and safe deferred `aap.older` prepending.

import AAClientCore
import MeshCall
import UIKit
import WebKit

extension NativeWebViewHost: UIScrollViewDelegate {
    // MARK: - Native Scroll Activity Mirroring & Deferred Older-History Prepending

    static func envelopeContainsOlderPrepend(_ envelope: JSONValue) -> Bool {
        guard let type = envelope["type"]?.stringValue else { return false }
        if type == "aap.older" { return true }
        if type == "batch", let items = envelope["messages"]?.arrayValue {
            return items.contains { $0["type"]?.stringValue == "aap.older" }
        }
        return false
    }

    func clearPendingOlderDeliveries() {
        pendingOlderSettleTask?.cancel()
        pendingOlderSettleTask = nil
        pendingOlderRecheckTask?.cancel()
        pendingOlderRecheckTask = nil
        pendingOlderDeliveries.removeAll()
    }

    func resetNativeScrollActivityState(notifyJS: Bool) {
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
    func syncNativeScrollActiveToJS(_ active: Bool, touchHeld: Bool? = nil) {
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
    func shouldDeferOlderPrepend() -> Bool {
        guard let sv = webView?.scrollView else { return false }
        let minY = -sv.adjustedContentInset.top
        return sv.isTracking || sv.isDragging || sv.isDecelerating || sv.contentOffset.y < minY - 0.01
    }

    func enqueueDeferredOlder(envelope: JSONValue, encodedJSON: String? = nil, insertAtFront: Bool = false) {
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
    func schedulePendingOlderSettleFlush() {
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

    // MARK: - UIScrollViewDelegate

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
}
