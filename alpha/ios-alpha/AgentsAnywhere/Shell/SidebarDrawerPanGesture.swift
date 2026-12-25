#if canImport(UIKit)
import AAClientCore
import SwiftUI
import UIKit
import WebKit

/// Synchronous UIKit hit-test and WebKit child-scroller probe for nested horizontal scroll containers
/// (e.g. wide Markdown tables and fenced code blocks rendered inside `WKWebView`).
@MainActor
enum NestedHorizontalScrollProbe {
    /// Returns `true` when `point` (in `containerView` coordinates) lies inside a visible nested
    /// `UIScrollView` (including WebKit's `WKChildScrollView`) that overflows horizontally and can
    /// still scroll back toward its leading edge (`contentOffset.x > -adjustedContentInset.left + 0.5`).
    static func hasScrollableLeftScrollView(at point: CGPoint, in containerView: UIView) -> Bool {
        let hitView: UIView?
        if let localHit = containerView.hitTest(point, with: nil) {
            hitView = localHit
        } else if let window = containerView.window {
            let windowPoint = containerView.convert(point, to: window)
            hitView = window.hitTest(windowPoint, with: nil)
        } else {
            hitView = nil
        }
        guard let hitView else { return false }

        // 1. Direct ancestor walk from the hit-tested leaf view up to `containerView`.
        var cursor: UIView? = hitView
        var enclosingWebView: WKWebView?
        while let current = cursor {
            if let scrollView = current as? UIScrollView,
               canScrollLeft(scrollView)
            {
                return true
            }
            if enclosingWebView == nil, let webView = current as? WKWebView {
                enclosingWebView = webView
            }
            if current === containerView {
                break
            }
            cursor = current.superview
        }

        // 2. WebKit fallback: when `hitTest` resolves to `WKContentView` rather than a composited
        //    `WKChildScrollView` sibling, inspect visible nested `UIScrollView`s inside that `WKWebView`
        //    whose viewport contains `point`.
        if let webView = enclosingWebView {
            let rootScrollView = webView.scrollView
            if containsScrollableLeftDescendant(
                in: rootScrollView,
                skipRoot: rootScrollView,
                pointInContainer: point,
                containerView: containerView
            ) {
                return true
            }
        }

        return false
    }

    private static func canScrollLeft(_ scrollView: UIScrollView) -> Bool {
        guard scrollView.isScrollEnabled, !scrollView.isHidden, scrollView.alpha > 0.01 else {
            return false
        }
        return SidebarDrawerGesturePolicy.canScrollLeft(
            contentWidth: Double(scrollView.contentSize.width),
            boundsWidth: Double(scrollView.bounds.width),
            contentOffsetX: Double(scrollView.contentOffset.x),
            leadingInset: Double(scrollView.adjustedContentInset.left)
        )
    }

    private static func containsScrollableLeftDescendant(
        in view: UIView,
        skipRoot: UIScrollView,
        pointInContainer: CGPoint,
        containerView: UIView
    ) -> Bool {
        guard !view.isHidden, view.alpha > 0.01 else { return false }
        if let scrollView = view as? UIScrollView, scrollView !== skipRoot {
            let localPoint = containerView.convert(pointInContainer, to: scrollView)
            if scrollView.bounds.contains(localPoint), canScrollLeft(scrollView) {
                return true
            }
        }
        for subview in view.subviews {
            if containsScrollableLeftDescendant(
                in: subview,
                skipRoot: skipRoot,
                pointInContainer: pointInContainer,
                containerView: containerView
            ) {
                return true
            }
        }
        return false
    }
}

// Establishes horizontal intent before recognition so drawer pans cancel row taps without stealing vertical scrolling
// or nested horizontal table/code back-scrolling.
struct SidebarDrawerPanGesture: UIGestureRecognizerRepresentable {
    let progress: CGFloat
    let edgeActivationWidth: CGFloat
    var isHorizontalGestureLocked: () -> Bool = { false }
    let onBegan: () -> Void
    let onChanged: (CGFloat) -> Void
    let onEnded: (CGFloat, CGFloat, Bool) -> Void

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator {
        Coordinator()
    }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let recognizer = UIPanGestureRecognizer()
        recognizer.cancelsTouchesInView = true
        recognizer.maximumNumberOfTouches = 1
        recognizer.delegate = context.coordinator
        return recognizer
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.progress = progress
        context.coordinator.edgeActivationWidth = max(edgeActivationWidth, 0)
        context.coordinator.isHorizontalGestureLocked = isHorizontalGestureLocked
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        let translationX = context.converter.localTranslation?.x ?? 0
        let velocityX = context.converter.localVelocity?.x ?? 0

        switch recognizer.state {
        case .began:
            onBegan()
        case .changed:
            onChanged(translationX)
        case .ended:
            onEnded(translationX, velocityX, false)
        case .cancelled:
            onEnded(translationX, velocityX, true)
        case .possible, .failed:
            break
        @unknown default:
            break
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var progress: CGFloat = 0
        var edgeActivationWidth: CGFloat = 0
        var isHorizontalGestureLocked: () -> Bool = { false }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard
                let pan = gestureRecognizer as? UIPanGestureRecognizer,
                let view = pan.view
            else {
                return false
            }

            let velocity = pan.velocity(in: view)
            guard abs(velocity.x) > abs(velocity.y) else { return false }

            let location = pan.location(in: view)
            let translation = pan.translation(in: view)
            let initialPoint = CGPoint(
                x: location.x - translation.x,
                y: location.y - translation.y
            )

            let locked: Bool
            let hasScrollableLeft: Bool
            if progress <= 0.001 && initialPoint.x <= edgeActivationWidth && velocity.x > 0 {
                locked = isHorizontalGestureLocked()
                hasScrollableLeft = locked
                    ? false
                    : NestedHorizontalScrollProbe.hasScrollableLeftScrollView(at: initialPoint, in: view)
            } else {
                locked = false
                hasScrollableLeft = false
            }

            return SidebarDrawerGesturePolicy.shouldBeginDrawerPan(
                progress: Double(progress),
                initialX: Double(initialPoint.x),
                edgeActivationWidth: Double(edgeActivationWidth),
                velocityX: Double(velocity.x),
                velocityY: Double(velocity.y),
                hasScrollableLeftAncestor: hasScrollableLeft,
                isHorizontalGestureLocked: locked
            )
        }
    }
}
#endif
