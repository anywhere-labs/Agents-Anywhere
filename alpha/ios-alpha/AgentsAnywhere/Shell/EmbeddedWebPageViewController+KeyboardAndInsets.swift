// Composer/dock height tracking, keyboard frame synchronization, dynamic bottom insets & theme/safe-area bridging.

import AAClientCore
import MeshCall
import UIKit
import WebKit

extension EmbeddedWebPageViewController {
    // MARK: - Bottom Bar Baselines & Dynamic Keyboard Inset

    private func restingConversationBarHeight() -> CGFloat {
        CGFloat(barHeightModel.resolvedCollapsedComposerHeight)
    }

    func observeBottomBarBaselinesIfNeeded() {
        guard case .conversation = currentDestination, let metrics = bottomBarMetrics else { return }
        let conv = conversationModel
        let hasUpperDockOrBlocking =
            metrics.hasBlockingInteraction ||
            !(conv?.interactions.isEmpty ?? true) ||
            !(conv?.queued.isEmpty ?? true)
        let isDraftEmptySingleLine =
            !(conv?.draft.hasVisualContent ?? false) &&
            (conv?.draft.attachments.isEmpty ?? true)
        let collapsedChanged = barHeightModel.observeRestingMeasurement(
            barHeight: Double(metrics.barFrame.height),
            composerHeight: metrics.composerHeight.map { Double($0) },
            keyboardOverlap: Double(currentKeyboardOverlap),
            composerExpanded: metrics.composerExpanded,
            isDraftEmptySingleLine: isDraftEmptySingleLine,
            hasUpperDockOrBlocking: hasUpperDockOrBlocking,
            hasBlockingInteraction: metrics.hasBlockingInteraction,
            blockingDockHeight: metrics.blockingDockHeight.map { Double($0) }
        )
        if collapsedChanged {
            scheduleInsetOnlySync(delayNanoseconds: 60_000_000)
        }
    }

    func computeConversationDynamicBottomInset(
        keyboardOverlap: CGFloat,
        expectExpandedComposer: Bool? = nil
    ) -> CGFloat {
        guard case .conversation = currentDestination else { return 0 }
        observeBottomBarBaselinesIfNeeded()
        let conv = conversationModel
        let metrics = bottomBarMetrics
        let measuredHasBlocking = metrics?.hasBlockingInteraction ?? false
        let hasBlocking = (conv?.hasBlockingInteraction ?? false) || measuredHasBlocking
        let hasUpperDockOrBlocking =
            hasBlocking ||
            !(conv?.interactions.isEmpty ?? true) ||
            !(conv?.queued.isEmpty ?? true)
        let dynamic = barHeightModel.computeDynamicBottomInset(
            safeBottom: Double(view.safeAreaInsets.bottom),
            keyboardOverlap: Double(keyboardOverlap),
            measuredBarHeight: metrics.map { Double($0.barFrame.height) },
            measuredComposerHeight: metrics?.composerHeight.map { Double($0) },
            measuredComposerExpanded: metrics?.composerExpanded ?? (conv?.draft.isExpanded ?? false),
            hasUpperDockOrBlocking: hasUpperDockOrBlocking,
            hasBlockingInteraction: hasBlocking,
            expectExpandedComposer: expectExpandedComposer,
            measuredHasBlockingInteraction: measuredHasBlocking,
            measuredBlockingDockHeight: metrics?.blockingDockHeight.map { Double($0) }
        )
        return CGFloat(dynamic)
    }

    /// Coalesces composer / dock height updates by a brief window (~40ms) so focus/blur composer morphs
    /// never fire a premature `.curveEaseOut` scroll animation 1ms before `keyboardWillChangeFrame`
    /// arrives with the real UIKit keyboard curve.
    func scheduleCoalescedBarInsetSync() {
        barInsetSyncTask?.cancel()
        guard case .conversation = currentDestination, !isKeyboardAnimating else { return }
        barInsetSyncTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(40))
            guard let self, !Task.isCancelled, !self.isKeyboardAnimating else { return }
            self.barInsetSyncTask = nil
            self.syncConversationDynamicBottomInset(
                duration: 0.18,
                curveOptions: .curveEaseOut,
                allowOffsetFollow: true
            )
        }
    }

    func handleKeyboardWillChangeFrame(endFrameScreen: CGRect?, duration: Double, curveRaw: Int) {
        barInsetSyncTask?.cancel()
        barInsetSyncTask = nil
        keyboardAnimatingWatchdogTask?.cancel()
        keyboardAnimatingWatchdogTask = nil

        guard let endFrameScreen else {
            isKeyboardAnimating = true
            insetSyncTask?.cancel()
            return
        }

        let endFrameInWindow = view.window?.convert(endFrameScreen, from: nil) ?? endFrameScreen
        let endFrameInView = view.convert(endFrameInWindow, from: nil)
        // Only treat docked bottom keyboards as lifting the conversation (ignore iPad floating/undocked keyboard).
        let isDocked = endFrameInView.maxY >= view.bounds.maxY - 2 && endFrameInView.width >= view.bounds.width * 0.7
        let overlap = isDocked ? max(0, view.bounds.maxY - endFrameInView.minY) : 0
        currentKeyboardOverlap = overlap

        guard case .conversation = currentDestination else {
            isKeyboardAnimating = duration > 0
            insetSyncTask?.cancel()
            return
        }

        let animating = duration > 0
        let isKeyboardSpring = curveRaw == 7
        isKeyboardAnimating = animating
        if animating {
            webHost.beginKeyboardTransition()
        } else {
            webHost.endKeyboardTransitionFlagOnly()
        }
        insetSyncTask?.cancel()

        if animating {
            let watchdogDelayMs = DynamicBottomInsetScrollPlanner.recommendedKeyboardWatchdogMs(
                duration: duration,
                isKeyboardSpring: isKeyboardSpring
            )
            keyboardAnimatingWatchdogTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(watchdogDelayMs))
                guard let self, !Task.isCancelled, self.isKeyboardAnimating else { return }
                self.handleKeyboardDidChangeFrame()
            }
        }

        let conv = conversationModel
        let hasDraftContent = !pendingSendCollapseForecast && (
            (conv?.draft.hasVisualContent ?? false) ||
            !(conv?.draft.attachments.isEmpty ?? true)
        )
        let expectExpanded = overlap > 0 || hasDraftContent
        let forceScrollToBottom = (overlap <= 0.5)
            && (pendingSendCollapseForecast || webHost.isFollowingSendToBottom)
            && webHost.isWithinDirectSmoothScrollRange
        let targetDynamic = computeConversationDynamicBottomInset(
            keyboardOverlap: overlap,
            expectExpandedComposer: expectExpanded
        )
        let curveOptions = UIView.AnimationOptions(rawValue: UInt(curveRaw) << 16)
        webHost.applyDynamicBottomInset(
            targetDynamic,
            duration: duration,
            curveOptions: curveOptions,
            allowOffsetFollow: true,
            forceScrollToBottom: forceScrollToBottom,
            isKeyboardSpring: isKeyboardSpring
        )
    }

    func handleKeyboardDidChangeFrame() {
        keyboardAnimatingWatchdogTask?.cancel()
        keyboardAnimatingWatchdogTask = nil
        barInsetSyncTask?.cancel()
        barInsetSyncTask = nil
        isKeyboardAnimating = false
        guard case .conversation = currentDestination else {
            webHost.refreshEndButtonAfterKeyboardTransition()
            scheduleInsetOnlySync(delayNanoseconds: 40_000_000)
            return
        }
        // Reconcile any residual difference between predicted and actual settled bar height.
        // When a residual animation is needed, run `refreshEndButtonAfterKeyboardTransition()` inside
        // its completion callback so it never races or cancels the reconciliation on the same frame.
        let settledDynamic = computeConversationDynamicBottomInset(keyboardOverlap: currentKeyboardOverlap)
        if abs(settledDynamic - webHost.dynamicBottomInset) >= 2 {
            let forceBottom = webHost.isFollowingSendToBottom && webHost.isWithinDirectSmoothScrollRange
            webHost.applyDynamicBottomInset(
                settledDynamic,
                duration: 0.14,
                curveOptions: .curveEaseOut,
                allowOffsetFollow: true,
                forceScrollToBottom: forceBottom,
                onSettled: { [weak self] in
                    self?.webHost.refreshEndButtonAfterKeyboardTransition()
                }
            )
        } else {
            webHost.refreshEndButtonAfterKeyboardTransition()
        }
    }

    private func syncConversationDynamicBottomInset(
        duration: TimeInterval,
        curveOptions: UIView.AnimationOptions,
        allowOffsetFollow: Bool
    ) {
        guard case .conversation = currentDestination else { return }
        let targetDynamic = computeConversationDynamicBottomInset(keyboardOverlap: currentKeyboardOverlap)
        webHost.applyDynamicBottomInset(
            targetDynamic,
            duration: duration,
            curveOptions: curveOptions,
            allowOffsetFollow: allowOffsetFollow
        )
    }

    // MARK: - Safe-Area Insets, Theme, Locale & Prefs Push

    func currentInsets() -> BridgeInsets {
        var extraTop: CGFloat = 0
        if case .device(let deviceID) = currentDestination,
           deviceRecoveryBannerHosting != nil,
           model.isLanDevice(deviceID) {
            let measured = bannerLayer.regions.map(\.maxY).max() ?? 0
            extraTop = measured > 10 ? (measured + 4) : 56
        }
        let top = Double((view.safeAreaInsets.top + extraTop).rounded())
        let bottom: Double
        if case .conversation = currentDestination {
            // Keep CSS `--aa-inset-bottom` fixed at the resting collapsed bottom bar height.
            // All dynamic keyboard & expanded-composer/dock lift rides natively on `WKWebView.scrollView.contentInset.bottom`
            // so keyboard open/close & interactive swipe-to-dismiss stay 120Hz spring-locked with zero post-dismiss snap.
            bottom = Double((view.safeAreaInsets.bottom + restingConversationBarHeight()).rounded())
        } else if showsDeviceTerminalExtraKeys {
            bottom = Double((view.safeAreaInsets.bottom + 54.0).rounded())
        } else {
            bottom = Double(view.safeAreaInsets.bottom.rounded())
        }
        // `webViewportVC.view` is already pinned horizontally to `view.safeAreaLayoutGuide` so WebView content
        // centers cleanly inside the visible detail column (clearing both iPadOS 26 floating sidebar insets and
        // iPhone Landscape Dynamic Island safe areas without double-insetting `mx-auto` containers).
        return BridgeInsets(
            top: top,
            bottom: bottom,
            left: 0,
            right: 0
        )
    }

    /// Debounces bottom-bar inset updates into `WKWebView` during keyboard / Liquid Glass composer animations
    /// so we never stall the 120Hz animation with per-frame `callAsyncJavaScript` + React reflows.
    func scheduleInsetOnlySync(delayNanoseconds: UInt64 = 360_000_000) {
        insetSyncTask?.cancel()
        guard !isKeyboardAnimating else { return }
        insetSyncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delayNanoseconds)
            guard !Task.isCancelled, let self, self.isViewLoaded, !self.isKeyboardAnimating else { return }
            let insets = self.currentInsets()
            if let prev = self.lastSyncedInsets,
               abs(prev.top - insets.top) < 1,
               abs(prev.bottom - insets.bottom) < 1,
               abs(prev.left - insets.left) < 1,
               abs(prev.right - insets.right) < 1 {
                return
            }
            self.lastSyncedInsets = insets
            let scheme = self.traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
            let fontMultiplier: Double = {
                if case .conversation = self.currentDestination {
                    return self.model.chatFontSize.scaleMultiplier
                }
                return 1.0
            }()
            let scale = NativeWebViewHost.bodyAnchoredWebFontScale(
                for: self.traitCollection,
                multiplier: fontMultiplier
            )
            let theme = BridgeTheme(
                scheme: scheme,
                insets: insets,
                fontScale: scale,
                reduceMotion: UIAccessibility.isReduceMotionEnabled,
                highContrast: UIAccessibility.isDarkerSystemColorsEnabled
            )
            if self.lastPushedTheme != theme {
                self.lastPushedTheme = theme
                self.webHost.send(.chromeTheme(theme))
            }
        }
    }

    func pushThemeAndInsets(force: Bool = false, deferBottomInset: Bool = false) {
        guard isViewLoaded else { return }
        let liveInsets = currentInsets()
        let effectiveInsets: BridgeInsets
        let bottomChanged: Bool
        if deferBottomInset, !force, let prev = lastPushedTheme {
            bottomChanged = abs(prev.insets.bottom - liveInsets.bottom) >= 1
            effectiveInsets = BridgeInsets(
                top: liveInsets.top,
                bottom: prev.insets.bottom,
                left: liveInsets.left,
                right: liveInsets.right
            )
        } else {
            insetSyncTask?.cancel()
            lastSyncedInsets = liveInsets
            effectiveInsets = liveInsets
            bottomChanged = false
        }
        let scheme = traitCollection.userInterfaceStyle == .dark ? "dark" : "light"
        let fontMultiplier: Double = {
            if case .conversation = currentDestination {
                return model.chatFontSize.scaleMultiplier
            }
            return 1.0
        }()
        let scale = NativeWebViewHost.bodyAnchoredWebFontScale(
            for: traitCollection,
            multiplier: fontMultiplier
        )
        let theme = BridgeTheme(
            scheme: scheme,
            insets: effectiveInsets,
            fontScale: scale,
            reduceMotion: UIAccessibility.isReduceMotionEnabled,
            highContrast: UIAccessibility.isDarkerSystemColorsEnabled
        )
        if force || lastPushedTheme != theme {
            lastPushedTheme = theme
            lastSyncedInsets = effectiveInsets
            webHost.send(.chromeTheme(theme))
        }
        if bottomChanged {
            scheduleInsetOnlySync()
        }
        let lang = Locale.preferredLanguages.first?.lowercased().hasPrefix("en") == true ? "en" : "zh-CN"
        if force || lastPushedLocale != lang {
            lastPushedLocale = lang
            webHost.send(.chromeLocale(lang))
        }
        let prefs = model.chromePrefsPayload()
        if force || lastPushedPrefs != prefs {
            lastPushedPrefs = prefs
            webHost.send(.chromePrefs(prefs))
        }
        let windowSafeTop = view.window?.safeAreaInsets.top ?? view.safeAreaInsets.top
        let safeTopPx = Int(max(0, windowSafeTop.rounded()))
        if webHost.isReady && safeTopPx != lastSyncedSafeTop {
            lastSyncedSafeTop = safeTopPx
            webHost.updateSafeTopCSSVariable(Double(safeTopPx))
        }
    }
}
