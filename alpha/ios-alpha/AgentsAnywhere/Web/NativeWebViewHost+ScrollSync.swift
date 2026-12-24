// Dynamic keyboard / bottom-bar scroll synchronization, long-range scroll-to-bottom relay & end-pill hysteresis.

import AAClientCore
import UIKit
import WebKit

extension NativeWebViewHost {
    // MARK: - Content Size KVO Follow

    func handleContentSizeChanged(scrollView sv: UIScrollView) {
        let h = sv.contentSize.height
        let prevH = lastObservedContentHeight
        guard abs(h - prevH) >= 1 else { return }
        lastObservedContentHeight = h
        let now = CFAbsoluteTimeGetCurrent()
        let minY = -sv.adjustedContentInset.top
        let action = NativeContentSizeFollowPolicy.evaluate(
            previousContentHeight: Double(prevH),
            currentContentHeight: Double(h),
            viewportHeight: Double(sv.bounds.height),
            minY: Double(minY),
            currentY: Double(sv.contentOffset.y),
            dynamicBottomInset: Double(dynamicBottomInset),
            isKeyboardTransitioning: isKeyboardTransitioning,
            isUserInteracting: sv.isTracking || sv.isDragging,
            isDecelerating: sv.isDecelerating,
            isBottomFollowSuppressed: now < suppressBottomFollowUntil,
            isFollowingSend: isFollowingSendToBottom,
            isSendFollowHandedOffToJS: sendFollowHandedOffToJS,
            isJSScrollIntentSuppressed: now < jsSuppressIntentUntil,
            isWithinDirectSmoothScrollRange: isWithinDirectSmoothScrollRange,
            webReportedAtBottom: webReportedAtBottom,
            showsScrollToBottom: showsEndButton
        )
        switch action {
        case .none:
            break
        case .snap(let targetY):
            sv.contentOffset = CGPoint(x: sv.contentOffset.x, y: CGFloat(targetY))
            if isFollowingSendToBottom {
                webReportedAtBottom = true
                if showsEndButton {
                    showsEndButton = false
                }
            }
        case .smoothRetarget(let targetY, let duration):
            animateScrollToBottomRetarget(on: sv, targetY: CGFloat(targetY), duration: duration)
            webReportedAtBottom = true
            if showsEndButton {
                showsEndButton = false
            }
        }
        if scrollToBottomRelayActive {
            advanceScrollToBottomRelayIfNeeded(fromJSState: false)
        }
        updateEndButton()
    }

    // MARK: - Dynamic Keyboard / Bottom-Bar Scroll Synchronization

    func syncDynamicBottomInsetToJS(_ inset: CGFloat, suppressIntentMs: Int) {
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

    // MARK: - Scroll-to-Bottom & Long-Range Relay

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

    func advanceScrollToBottomRelayIfNeeded(fromJSState: Bool) {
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

    // MARK: - End Button Hysteresis

    private var distanceToEnd: CGFloat {
        guard let scrollView = webView?.scrollView else { return 0 }
        return scrollView.contentSize.height + dynamicBottomInset
            - scrollView.contentOffset.y - scrollView.bounds.height
    }

    func updateEndButton() {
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
}
