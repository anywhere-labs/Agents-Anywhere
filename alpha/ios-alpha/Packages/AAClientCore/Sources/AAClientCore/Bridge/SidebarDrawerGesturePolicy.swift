// Pure decision rules for yielding sidebar drawer edge-pan gestures to nested horizontal
// scroll regions (such as wide Markdown tables and fenced code blocks in mobile embeds).
// Zero UIKit dependencies so every boundary condition is deterministically verified in `AAClientCoreTests`.

import Foundation

public enum SidebarDrawerGesturePolicy {
    /// Returns `true` when an ancestor scroll view has genuine horizontal overflow and is
    /// currently scrolled away from its leading edge, meaning a right-swipe should scroll
    /// back toward column 1 rather than opening the sidebar drawer.
    public static func canScrollLeft(
        contentWidth: Double,
        boundsWidth: Double,
        contentOffsetX: Double,
        leadingInset: Double
    ) -> Bool {
        guard contentWidth > boundsWidth + 1.0 else { return false }
        return contentOffsetX > -leadingInset + 0.5
    }

    /// Evaluates whether the sidebar drawer's horizontal pan recognizer should begin.
    ///
    /// When the drawer is closed (`progress <= 0.001`), a left-edge right-swipe yields if either:
    /// 1. A synchronous UIKit scroll-view probe detects a scrollable-left horizontal ancestor
    ///    (`hasScrollableLeftAncestor`), or
    /// 2. The WebView bridge reported `chrome.gesture_lock` with `horizontal: true`
    ///    (`isHorizontalGestureLocked`).
    ///
    /// Once the nested region returns to `scrollLeft == 0`, both flags clear and the next
    /// left-edge right-swipe opens the sidebar drawer normally.
    public static func shouldBeginDrawerPan(
        progress: Double,
        initialX: Double,
        edgeActivationWidth: Double,
        velocityX: Double,
        velocityY: Double,
        hasScrollableLeftAncestor: Bool,
        isHorizontalGestureLocked: Bool
    ) -> Bool {
        guard abs(velocityX) > abs(velocityY) else { return false }

        if progress <= 0.001 {
            guard initialX <= edgeActivationWidth, velocityX > 0 else { return false }
            if hasScrollableLeftAncestor || isHorizontalGestureLocked {
                return false
            }
            return true
        }

        if progress >= 0.999 {
            return velocityX < 0
        }

        return true
    }
}
