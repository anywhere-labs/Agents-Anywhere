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

    public private(set) var restingCollapsedComposerHeight: Double?
    public private(set) var restingExpandedComposerHeight: Double?

    public init() {}

    public var resolvedCollapsedComposerHeight: Double {
        restingCollapsedComposerHeight ?? Self.defaultCollapsedComposerHeight
    }

    public var resolvedExpandedComposerHeight: Double {
        restingExpandedComposerHeight ?? (resolvedCollapsedComposerHeight + Self.defaultExpansionDelta)
    }

    /// Learns the exact device-specific collapsed / single-line expanded composer baselines once so
    /// `keyboardWillChangeFrame` predicts the final bar height to the pixel with zero post-dismiss hitch.
    /// Returns `true` when `restingCollapsedComposerHeight` changed (caller should sync resting CSS inset).
    @discardableResult
    public mutating func observeRestingMeasurement(
        barHeight: Double,
        composerHeight: Double?,
        keyboardOverlap: Double,
        composerExpanded: Bool,
        isDraftEmptySingleLine: Bool,
        hasUpperDockOrBlocking: Bool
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
    public func computeDynamicBottomInset(
        safeBottom: Double,
        keyboardOverlap: Double,
        measuredBarHeight: Double?,
        measuredComposerHeight: Double?,
        measuredComposerExpanded: Bool,
        hasUpperDockOrBlocking: Bool,
        hasBlockingInteraction: Bool = false,
        expectExpandedComposer: Bool? = nil
    ) -> Double {
        let baseCollapsed = resolvedCollapsedComposerHeight
        let baseExpanded = resolvedExpandedComposerHeight
        let barH = measuredBarHeight ?? baseCollapsed
        let composerH = measuredComposerHeight ?? (
            hasUpperDockOrBlocking
                ? (measuredComposerExpanded ? baseExpanded : baseCollapsed)
                : barH
        )
        let dockOverhead = max(0, barH - composerH)

        let expectedBarH: Double
        if hasBlockingInteraction {
            expectedBarH = barH
        } else if let expectExpanded = expectExpandedComposer {
            if expectExpanded {
                expectedBarH = measuredComposerExpanded
                    ? max(barH, dockOverhead + baseExpanded)
                    : (dockOverhead + baseExpanded)
            } else {
                expectedBarH = dockOverhead + baseCollapsed
            }
        } else {
            expectedBarH = barH
        }

        let restingTotal = safeBottom + baseCollapsed
        let liveTotal = max(safeBottom, keyboardOverlap) + expectedBarH
        return max(0, (liveTotal - restingTotal).rounded())
    }
}
