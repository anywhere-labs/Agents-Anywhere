// Pure Foundation state machine (`DynamicBottomInsetScrollPlanner` + `ConversationBottomBarHeightModel`)
// coordinating `WKWebView` `contentInset.bottom` and `contentOffset.y` across keyboard show/hide
// and multiline composer height changes.
//
// Invariants:
// - Lift ONLY when anchored at bottom (`!showsScrollToBottom`); scrolled-up readers receive updated
//   `contentInset.bottom` without moving `contentOffset.y`.
// - Shrinking reverses at most `appliedLift` (or clamps smoothly to `newMaxY` when inside overhang)
//   and never yanks scrolled-up viewports; any user drag resets `appliedLift = 0`.
// - Never fights active touch or interactive keyboard swipe-to-dismiss; closing composer uses
//   `restingCollapsedComposerHeight` to keep dismiss animation heights stable.
//
// Gotchas:
// - Keep strictly UIKit-free (`Foundation` only) so every edge case stays covered by `swift test`.

import Foundation

/// Output of `DynamicBottomInsetScrollPlanner.planTransition(...)`, instructing the `WKWebView` scroll
/// container how to update `contentInset.bottom` and whether to animate `contentOffset.y`.
public struct DynamicBottomInsetPlan: Sendable, Equatable {
    public let previousInset: Double
    public let nextInset: Double
    /// Desired `scrollView.contentOffset.y`, or `nil` when the viewport must remain completely stationary.
    public let targetOffsetY: Double?
    /// `true` when the dynamic bottom overhang is shrinking (`nextInset < previousInset`).
    public let isShrinking: Bool

    public init(
        previousInset: Double,
        nextInset: Double,
        targetOffsetY: Double?,
        isShrinking: Bool
    ) {
        self.previousInset = previousInset
        self.nextInset = nextInset
        self.targetOffsetY = targetOffsetY
        self.isShrinking = isShrinking
    }
}

/// Pure state machine governing `WKWebView` vertical lift & restoration when the iOS software keyboard
/// or native composer height changes.
///
/// Product invariants:
/// 1. **Lift ONLY at the bottom**: Growing the bottom inset (`delta > 0`) shifts `contentOffset.y`
///    upward *if and only if* the user is at the bottom of the thread (`!showsScrollToBottom`).
///    When the user has scrolled up (`showsScrollToBottom == true`), `contentInset.bottom` still
///    updates so they can scroll down past the keyboard, but `contentOffset.y` stays untouched.
/// 2. **Lower ONLY when previously lifted (or clamped by shrinking maxY)**: Shrinking the bottom
///    inset (`delta < 0`) reverses at most the net lift that was actually applied (`appliedLift`),
///    and never yanks a scrolled-up viewport downward. If the user manually scrolled into the extra
///    inset region (`currentY > newMaxY`), it smoothly clamps down to `newMaxY` instead of snapping.
/// 3. **Manual scrolling invalidates prior lift**: Once the user drags the thread or scrolls away
///    from the bottom (`noteUserDidScroll()` / `noteScrolledAwayFromBottom()`), `appliedLift` resets
///    to `0` so dismissing the keyboard afterwards will never pull their reading position upward.
public struct DynamicBottomInsetScrollPlanner: Sendable, Equatable {
    public private(set) var currentInset: Double = 0
    public private(set) var appliedLift: Double = 0

    public init() {}

    public mutating func noteUserDidScroll() {
        appliedLift = 0
    }

    public mutating func noteScrolledAwayFromBottom() {
        appliedLift = 0
    }

    public mutating func reset() {
        currentInset = 0
        appliedLift = 0
    }

    /// Computes how long JS scroll-intent detection (`window.__aaSuppressScrollIntentUntil`)
    /// should ignore programmatic UIKit offset glides during a dynamic bottom-inset transition.
    ///
    /// iOS system keyboard transitions (`UIKeyboardAnimationCurveUserInfoKey == 7`) report
    /// `duration = 0.25s`, while the underlying critically-damped UIKit spring settles over
    /// ~450–500ms. Using `>= 640ms` prevents JS `onScroll` from misreading the downward spring
    /// tail as a manual upward scroll and prematurely un-anchoring `stickRef`.
    public static func recommendedJSSuppressIntentMs(
        duration: Double,
        isKeyboardSpring: Bool,
        isShrinking: Bool
    ) -> Int {
        guard duration > 0 else { return 100 }
        let effectiveDuration: Double
        if isKeyboardSpring {
            effectiveDuration = max(duration, 0.50)
        } else {
            effectiveDuration = duration
        }
        let bufferMs = isShrinking ? 140 : 120
        return Int((effectiveDuration * 1000).rounded()) + bufferMs
    }

    /// Computes the fallback watchdog delay for `UIKeyboardDidChangeFrameNotification` so it
    /// never fires mid-spring when UIKit reports `duration = 0.25s` for a ~500ms `curveRaw == 7` spring.
    public static func recommendedKeyboardWatchdogMs(
        duration: Double,
        isKeyboardSpring: Bool
    ) -> Int {
        let minSeconds = isKeyboardSpring ? 0.70 : 0.35
        return Int((max(duration + 0.25, minSeconds) * 1000).rounded())
    }

    public mutating func planTransition(
        targetInset: Double,
        contentHeight: Double,
        viewportHeight: Double,
        minY: Double,
        currentY: Double,
        showsScrollToBottom: Bool,
        isUserInteracting: Bool,
        allowOffsetFollow: Bool,
        forceScrollToBottom: Bool = false,
        snapToBottomThreshold: Double = 24
    ) -> DynamicBottomInsetPlan {
        let nextInset = max(0, targetInset.rounded())
        let previousInset = currentInset
        let delta = nextInset - previousInset

        let oldMaxY = max(minY, contentHeight + previousInset - viewportHeight)
        let newMaxY = max(minY, contentHeight + nextInset - viewportHeight)

        currentInset = nextInset

        // Never fight an active touch / interactive keyboard swipe-to-dismiss, or non-following syncs.
        // Only clamp softly if shrinking left `currentY` past `newMaxY`.
        if isUserInteracting || !allowOffsetFollow {
            if nextInset <= 0.5 {
                appliedLift = 0
            } else if delta < 0 {
                appliedLift = max(0, appliedLift + delta)
            }
            let targetY: Double? = currentY > newMaxY + 0.5 ? newMaxY : nil
            return DynamicBottomInsetPlan(
                previousInset: previousInset,
                nextInset: nextInset,
                targetOffsetY: targetY,
                isShrinking: delta < -0.5
            )
        }

        // Explicit send-to-bottom transition: glide directly to `newMaxY` in one unified animation
        // alongside the dismissing keyboard & collapsing composer, even when previously scrolled up.
        if forceScrollToBottom {
            appliedLift = nextInset <= 0.5 ? 0 : min(nextInset, max(0, newMaxY - minY))
            let targetY: Double? = abs(newMaxY - currentY) >= 0.5 ? newMaxY : nil
            return DynamicBottomInsetPlan(
                previousInset: previousInset,
                nextInset: nextInset,
                targetOffsetY: targetY,
                isShrinking: delta < -0.5
            )
        }

        if delta > 0.5 {
            // Growing (keyboard rising, composer expanding/multiline, dock appearing):
            // Lift the WebView IF AND ONLY IF the scroll-to-bottom button is NOT visible.
            guard !showsScrollToBottom else {
                appliedLift = 0
                return DynamicBottomInsetPlan(
                    previousInset: previousInset,
                    nextInset: nextInset,
                    targetOffsetY: nil,
                    isShrinking: false
                )
            }

            let isGluedToBottom = (oldMaxY - currentY) <= snapToBottomThreshold
            let desired = isGluedToBottom ? newMaxY : (currentY + delta)
            let clamped = min(newMaxY, max(minY, desired))
            let actualLift = max(0, clamped - currentY)
            appliedLift += actualLift

            let targetY: Double? = abs(clamped - currentY) >= 0.5 ? clamped : nil
            return DynamicBottomInsetPlan(
                previousInset: previousInset,
                nextInset: nextInset,
                targetOffsetY: targetY,
                isShrinking: false
            )
        } else if delta < -0.5 {
            // Shrinking (keyboard dismissing, composer collapsing, dock dismissing):
            // Reverse lift ONLY if the WebView was actually lifted and is still at the bottom;
            // otherwise stay stationary unless `currentY` exceeds `newMaxY` (smooth clamp, no snap).
            let shrinkAmount = -delta
            let plannedLower: Double = (appliedLift > 0.5 && !showsScrollToBottom)
                ? min(appliedLift, shrinkAmount)
                : 0

            let clamped: Double
            if plannedLower > 0.5 {
                clamped = min(newMaxY, max(minY, currentY - plannedLower))
            } else if currentY > newMaxY + 0.5 {
                clamped = newMaxY
            } else {
                clamped = currentY
            }

            let actualDrop = max(0, currentY - clamped)
            appliedLift = nextInset <= 0.5 ? 0 : max(0, appliedLift - actualDrop)

            let targetY: Double? = abs(clamped - currentY) >= 0.5 ? clamped : nil
            return DynamicBottomInsetPlan(
                previousInset: previousInset,
                nextInset: nextInset,
                targetOffsetY: targetY,
                isShrinking: true
            )
        } else {
            // Inset unchanged numerically (e.g., reconciling physical contentInset after interrupted animation).
            if nextInset <= 0.5 {
                appliedLift = 0
            }
            let targetY: Double? = currentY > newMaxY + 0.5 ? newMaxY : nil
            return DynamicBottomInsetPlan(
                previousInset: previousInset,
                nextInset: nextInset,
                targetOffsetY: targetY,
                isShrinking: false
            )
        }
    }
}

/// Predicts and reconciles the exact dynamic bottom inset above the resting collapsed composer bar
/// across keyboard open/close transitions, multiline composer growth, and upper queue/approval docks.
public struct ConversationBottomBarHeightModel: Sendable, Equatable {
    public static let defaultCollapsedComposerHeight: Double = 66
    public static let defaultExpansionDelta: Double = 50
    /// Conservative first-time fallback height for a blocking `ApprovalDock` before SwiftUI reports its
    /// exact frame (prevents `-340pt -> +194pt` yo-yo bounce when a blocking approval dismisses the keyboard).
    public static let defaultBlockingDockHeight: Double = 250

    public private(set) var restingCollapsedComposerHeight: Double?
    public private(set) var restingExpandedComposerHeight: Double?
    public private(set) var lastBlockingDockHeight: Double?

    public init() {}

    public var resolvedCollapsedComposerHeight: Double {
        restingCollapsedComposerHeight ?? Self.defaultCollapsedComposerHeight
    }

    public var resolvedExpandedComposerHeight: Double {
        restingExpandedComposerHeight ?? (resolvedCollapsedComposerHeight + Self.defaultExpansionDelta)
    }

    public var resolvedBlockingDockHeight: Double {
        lastBlockingDockHeight ?? Self.defaultBlockingDockHeight
    }

    /// Learns the exact device-specific collapsed / single-line expanded composer and blocking-dock baselines
    /// once so `keyboardWillChangeFrame` predicts the final bar height to the pixel with zero post-dismiss hitch.
    /// Returns `true` when `restingCollapsedComposerHeight` changed (caller should sync resting CSS inset).
    @discardableResult
    public mutating func observeRestingMeasurement(
        barHeight: Double,
        composerHeight: Double?,
        keyboardOverlap: Double,
        composerExpanded: Bool,
        isDraftEmptySingleLine: Bool,
        hasUpperDockOrBlocking: Bool,
        hasBlockingInteraction: Bool = false,
        blockingDockHeight: Double? = nil
    ) -> Bool {
        var collapsedChanged = false
        if keyboardOverlap <= 0.5,
           !composerExpanded,
           !hasUpperDockOrBlocking,
           barHeight >= 48,
           barHeight <= 96 {
            let rounded = barHeight.rounded()
            if restingCollapsedComposerHeight != rounded {
                restingCollapsedComposerHeight = rounded
                collapsedChanged = true
            }
        }
        if composerExpanded,
           isDraftEmptySingleLine,
           !hasUpperDockOrBlocking {
            let candidate = (composerHeight ?? barHeight).rounded()
            if candidate >= resolvedCollapsedComposerHeight + 24,
               candidate <= 168,
               restingExpandedComposerHeight != candidate {
                restingExpandedComposerHeight = candidate
            }
        }
        if hasBlockingInteraction, keyboardOverlap <= 0.5 {
            let candidate = (blockingDockHeight ?? barHeight).rounded()
            if candidate >= 120, candidate <= 520, lastBlockingDockHeight != candidate {
                lastBlockingDockHeight = candidate
            }
        }
        return collapsedChanged
    }

    /// Computes dynamic bottom overhang above `safeBottom + resolvedCollapsedComposerHeight`.
    ///
    /// When `expectExpandedComposer` is provided (inside `keyboardWillChangeFrame`):
    /// - `false` (collapsing to 1-row pill): preserves exact `dockOverhead` (queue / approval dock)
    ///   while replacing the expanded/multiline composer height with `resolvedCollapsedComposerHeight`,
    ///   so multiline or expanded composer heights never corrupt or delay the dismiss animation.
    /// - `true` (opening / keeping expanded): uses exact `measuredBarHeight` if SwiftUI already laid
    ///   out the expanded composer (`measuredComposerExpanded == true`), or `dockOverhead + resolvedExpandedComposerHeight`
    ///   if `keyboardWillChangeFrame` arrived before SwiftUI's layout pass.
    ///
    /// When `hasBlockingInteraction == true` while `measuredHasBlockingInteraction == false` (blocking
    /// `ApprovalDock` just arrived and synchronously dismissed the keyboard before SwiftUI measured the dock),
    /// transitions directly to `dockOverhead + resolvedBlockingDockHeight` so the thread glides straight to
    /// the approval dock instead of dropping to `0pt` and bouncing back up.
    public func computeDynamicBottomInset(
        safeBottom: Double,
        keyboardOverlap: Double,
        measuredBarHeight: Double?,
        measuredComposerHeight: Double?,
        measuredComposerExpanded: Bool,
        hasUpperDockOrBlocking: Bool,
        hasBlockingInteraction: Bool = false,
        expectExpandedComposer: Bool? = nil,
        measuredHasBlockingInteraction: Bool? = nil,
        measuredBlockingDockHeight: Double? = nil
    ) -> Double {
        let baseCollapsed = resolvedCollapsedComposerHeight
        let baseExpanded = resolvedExpandedComposerHeight
        let barH = measuredBarHeight ?? baseCollapsed
        let measuredBlocking = measuredHasBlockingInteraction ?? hasBlockingInteraction

        let dockOverhead: Double
        if measuredBlocking {
            let primaryH = measuredBlockingDockHeight ?? barH
            dockOverhead = max(0, barH - primaryH)
        } else {
            let composerH = measuredComposerHeight ?? (
                hasUpperDockOrBlocking
                    ? (measuredComposerExpanded ? baseExpanded : baseCollapsed)
                    : barH
            )
            dockOverhead = max(0, barH - composerH)
        }

        let expectedBarH: Double
        if hasBlockingInteraction {
            if measuredBlocking, measuredBarHeight != nil {
                expectedBarH = barH
            } else {
                expectedBarH = dockOverhead + resolvedBlockingDockHeight
            }
        } else if let expectExpanded = expectExpandedComposer {
            if expectExpanded {
                expectedBarH = (!measuredBlocking && measuredComposerExpanded)
                    ? max(barH, dockOverhead + baseExpanded)
                    : (dockOverhead + baseExpanded)
            } else {
                expectedBarH = dockOverhead + baseCollapsed
            }
        } else if measuredBlocking {
            // Blocking approval just cleared before SwiftUI re-measured the restored composer.
            expectedBarH = dockOverhead + (measuredComposerExpanded ? baseExpanded : baseCollapsed)
        } else {
            expectedBarH = barH
        }

        let restingTotal = safeBottom + baseCollapsed
        let liveTotal = max(safeBottom, keyboardOverlap) + expectedBarH
        return max(0, (liveTotal - restingTotal).rounded())
    }
}

/// Decision for `WKWebView.scrollView.contentSize` KVO when the thread grows (`currentContentHeight > previousContentHeight`).
/// Enforces single-writer ownership between UIKit and WebView JS so normal streaming at `dynamicBottomInset == 0`
/// never triggers competing `UIView.animate` and JS `writeScrollTop` writes.
public enum NativeContentSizeFollowAction: Sendable, Equatable {
    case none
    case snap(targetY: Double)
    case smoothRetarget(targetY: Double, duration: Double)
}

public enum NativeContentSizeFollowPolicy {
    public static func evaluate(
        previousContentHeight: Double,
        currentContentHeight: Double,
        viewportHeight: Double,
        minY: Double,
        currentY: Double,
        dynamicBottomInset: Double,
        isKeyboardTransitioning: Bool,
        isUserInteracting: Bool,
        isDecelerating: Bool,
        isBottomFollowSuppressed: Bool,
        isFollowingSend: Bool,
        isSendFollowHandedOffToJS: Bool,
        isJSScrollIntentSuppressed: Bool,
        isWithinDirectSmoothScrollRange: Bool,
        webReportedAtBottom: Bool,
        showsScrollToBottom: Bool
    ) -> NativeContentSizeFollowAction {
        guard currentContentHeight > previousContentHeight,
              previousContentHeight > 0,
              !isKeyboardTransitioning,
              !isUserInteracting,
              !isBottomFollowSuppressed
        else {
            return .none
        }

        let newMaxY = max(minY, currentContentHeight + dynamicBottomInset - viewportHeight)
        guard newMaxY > currentY + 0.5 else {
            return .none
        }
        let oldMaxY = max(minY, previousContentHeight + dynamicBottomInset - viewportHeight)

        if isFollowingSend {
            // Single-owner handoff: once `dynamicBottomInset == 0`, JS has been re-armed with `stickRef = true`,
            // and JS intent suppression has expired, JS `ResizeObserver -> settle()` owns streaming follow exclusively.
            if dynamicBottomInset <= 0.5, isSendFollowHandedOffToJS, !isJSScrollIntentSuppressed {
                return .none
            }
            guard isWithinDirectSmoothScrollRange else {
                return .none
            }
            // Inside an active native overhang (`dynamicBottomInset > 0`), snap small incremental streaming lines
            // directly when already glued at bottom so 60Hz token bursts never queue stacked animations.
            if dynamicBottomInset > 0.5,
               (oldMaxY - currentY) <= 64,
               (newMaxY - currentY) <= 48 {
                return .snap(targetY: newMaxY)
            }
            return .smoothRetarget(targetY: newMaxY, duration: 0.18)
        }

        if dynamicBottomInset > 0.5,
           webReportedAtBottom,
           !showsScrollToBottom,
           !isDecelerating,
           (oldMaxY - currentY) <= 64 {
            return .snap(targetY: newMaxY)
        }

        return .none
    }
}

/// Decision run once `UIKeyboardDidChangeFrameNotification` finishes a keyboard transition.
/// Guarantees UIKit never fires `animateScrollToBottomRetarget` and `.scroll(to: "bottom")` on the same frame,
/// and catches up replies of any height (including > 320pt arriving during background resume) when the user
/// stayed anchored at the bottom.
public enum PostKeyboardTransitionAction: Sendable, Equatable {
    case none
    case smoothCatchUpAndHandoffToJS(targetY: Double, duration: Double, forSend: Bool)
    case handoffToJSImmediately
    case startLongRangeRelay(forSend: Bool)
}

public enum PostKeyboardTransitionPlanner {
    public static func evaluate(
        contentHeight: Double,
        viewportHeight: Double,
        minY: Double,
        currentY: Double,
        dynamicBottomInset: Double,
        isUserInteracting: Bool,
        isFollowingSend: Bool,
        wasAnchoredAtBottomBeforeTransition: Bool,
        webReportedAtBottom: Bool,
        showsScrollToBottom: Bool,
        isWithinDirectSmoothScrollRange: Bool
    ) -> PostKeyboardTransitionAction {
        guard !isUserInteracting else { return .none }
        let maxY = max(minY, contentHeight + dynamicBottomInset - viewportHeight)
        let gap = maxY - currentY

        if isFollowingSend {
            if !isWithinDirectSmoothScrollRange {
                return .startLongRangeRelay(forSend: true)
            }
            if gap > 1 {
                return .smoothCatchUpAndHandoffToJS(targetY: maxY, duration: 0.18, forSend: true)
            }
            return .handoffToJSImmediately
        }

        if wasAnchoredAtBottomBeforeTransition, webReportedAtBottom, !showsScrollToBottom {
            if gap > 1.5 {
                if !isWithinDirectSmoothScrollRange {
                    return .startLongRangeRelay(forSend: false)
                }
                return .smoothCatchUpAndHandoffToJS(targetY: maxY, duration: 0.18, forSend: false)
            }
        }

        return .none
    }
}

/// Coordinates long-range (> 3.5 viewports) scroll-to-bottom where WebView JS performs the LazyTurn-safe leap
/// and glides to `scrollHeight - clientHeight`, after which UIKit finishes gliding into `dynamicBottomInset`
/// (or closes any newly grown send-bubble gap) so messages are never stranded behind the keyboard or approval dock.
public enum LongRangeBottomRelayAction: Sendable, Equatable {
    case cancel
    case waitForJS
    case completeImmediately
    case nativeFinishGlide(targetY: Double, duration: Double)
}

public enum LongRangeBottomRelayPlanner {
    public static func evaluate(
        contentHeight: Double,
        viewportHeight: Double,
        minY: Double,
        currentY: Double,
        dynamicBottomInset: Double,
        isUserInteracting: Bool,
        isKeyboardTransitioning: Bool,
        isWithinDirectSmoothScrollRange: Bool,
        hasJSStalled: Bool,
        jsReportedAtBottom: Bool,
        forSend: Bool
    ) -> LongRangeBottomRelayAction {
        if isUserInteracting {
            return .cancel
        }

        let webMaxY = max(minY, contentHeight - viewportHeight)
        let trueMaxY = max(minY, contentHeight + dynamicBottomInset - viewportHeight)
        let remainingToTrueBottom = trueMaxY - currentY

        if remainingToTrueBottom <= 2 {
            return .completeImmediately
        }

        guard isWithinDirectSmoothScrollRange else {
            return .waitForJS
        }

        // Wait until an active keyboard spring finishes before taking over offset control,
        // unless JS already reached the web edge while keyboard stays open.
        if isKeyboardTransitioning {
            return .waitForJS
        }

        if dynamicBottomInset > 0.5 {
            // WKWebView JS cannot scroll past `webMaxY`; take over smoothly once JS lands near `webMaxY`
            // (or stalls inside smooth range) and glide the remaining `+dynamicBottomInset` overhang.
            let nearWebBottom = currentY >= webMaxY - 24
            if nearWebBottom || hasJSStalled {
                return .nativeFinishGlide(targetY: trueMaxY, duration: 0.24)
            }
            return .waitForJS
        }

        // `dynamicBottomInset == 0`: JS can reach `trueMaxY` itself. Only intervene if JS stalled
        // short of the bottom (e.g., new user bubble arrived during a suppressed window or after glide ended).
        if hasJSStalled && (forSend || !jsReportedAtBottom) {
            return .nativeFinishGlide(targetY: trueMaxY, duration: 0.20)
        }
        return .waitForJS
    }
}
