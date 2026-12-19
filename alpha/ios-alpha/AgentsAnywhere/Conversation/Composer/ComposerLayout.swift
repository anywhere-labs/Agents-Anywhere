import SwiftUI

/// Animatably interpolates the same 4 persistent subviews across collapsed single-line pill (`expansion == 0`)
/// ↔ expanded 2-row Liquid Glass card (`expansion == 1`), preserving `NativeComposerEditor` (`UITextView`)
/// identity, live IME composition state, and smooth 120Hz frame-by-frame sizing alongside the iOS keyboard.
///
/// Subview indices (always 4 stable, persistently mounted views — never torn down on focus/blur):
/// - `subviews[0]`: Expanded bottom-left `+` menu button (fades via opacity, pinned to bottom toolbar row)
/// - `subviews[1]`: Placeholder + persistent `NativeComposerEditor` (`UITextView`)
/// - `subviews[2]`: Expanded bottom-row middle controls (Model/Permission pill, ContextRing; fades via opacity)
/// - `subviews[3]`: Trailing Codex circular action cluster (`[↑]`, `[■]`, or `[■][↑]`)
struct ComposerLayout: Layout, Animatable {
    var expansion: CGFloat
    let hasAttachments: Bool
    let maximumEditorHeight: CGFloat
    let controls: ChatControlMetrics

    var animatableData: CGFloat {
        get { expansion }
        set { expansion = newValue }
    }

    private var effectiveTextTopInset: CGFloat {
        hasAttachments ? controls.textTopInsetWithAttachments : controls.textTopInset
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = max(1, proposal.width ?? 300)
        let t = max(0, min(1, expansion))
        let collapsedHeight = controls.diameter
        guard t > 0.001, subviews.count >= 4 else {
            return CGSize(width: width, height: collapsedHeight)
        }
        let expandedTextW = max(1, width - controls.textInset * 2)
        let textHeight = min(
            maximumEditorHeight,
            ceil(subviews[1].sizeThatFits(.init(width: expandedTextW, height: nil)).height)
        )
        let expandedHeight = max(
            collapsedHeight,
            effectiveTextTopInset
                + textHeight
                + controls.textToActions
                + controls.toolbarRowHeight
                + controls.expandedBottomInset
        )
        let height = collapsedHeight + (expandedHeight - collapsedHeight) * t
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count >= 4 else { return }

        let t = max(0, min(1, expansion))
        let width = bounds.width
        let rowH = controls.toolbarRowHeight
        let trailingSize = subviews[3].sizeThatFits(.init(width: nil, height: rowH))
        let trailingWidth = max(controls.actionCircleDiameter, ceil(trailingSize.width))

        let collapsedTrailingInset = max(6, (controls.diameter - controls.actionCircleDiameter) / 2)
        let expandedTextW = max(1, width - controls.textInset * 2)
        let collapsedTextW = max(
            1,
            width - controls.collapsedTextLeading - collapsedTrailingInset - trailingWidth - controls.collapsedTextTrailingGap
        )
        let textW = collapsedTextW + (expandedTextW - collapsedTextW) * t
        let measureW = t < 0.05 ? collapsedTextW : expandedTextW
        let textH = min(
            maximumEditorHeight,
            ceil(subviews[1].sizeThatFits(.init(width: measureW, height: nil)).height)
        )

        // 1. Persistent editor + placeholder: smoothly glides from dead-center in collapsed pill to top-padded in card.
        let collapsedTextTopY = bounds.midY - textH / 2
        let expandedTextTopY = bounds.minY + effectiveTextTopInset
        let textTopY = collapsedTextTopY + (expandedTextTopY - collapsedTextTopY) * t
        subviews[1].place(
            at: CGPoint(x: bounds.minX + controls.textInset, y: textTopY),
            anchor: .topLeading,
            proposal: .init(width: textW, height: textH)
        )

        // 3. Trailing Codex circular action cluster: glides smoothly from pill midY (7pt right) to toolbar midY (10pt right).
        let side = controls.expandedSideInset
        let bottom = controls.expandedBottomInset
        let expandedToolbarMidY = bounds.maxY - bottom - rowH / 2
        let trailingMidY = bounds.midY + (expandedToolbarMidY - bounds.midY) * t
        let trailingRightInset = collapsedTrailingInset + (side - collapsedTrailingInset) * t
        subviews[3].place(
            at: CGPoint(x: bounds.maxX - trailingRightInset, y: trailingMidY),
            anchor: .trailing,
            proposal: .init(width: trailingWidth, height: rowH)
        )

        // 0 & 2. Persistent bottom toolbar controls: always laid out at their real sizes (visibility driven by opacity),
        // eliminating SwiftUI view destruction/creation stalls on the first frame of keyboard presentation.
        let plusSize = controls.expandedPlusDiameter
        subviews[0].place(
            at: CGPoint(x: bounds.minX + side, y: expandedToolbarMidY),
            anchor: .leading,
            proposal: .init(width: plusSize, height: rowH)
        )
        let middleMinX = bounds.minX + side + plusSize + 8
        let middleMaxX = bounds.maxX - side - trailingWidth - 6
        let middleWidth = max(0, middleMaxX - middleMinX)
        subviews[2].place(
            at: CGPoint(x: middleMinX, y: expandedToolbarMidY),
            anchor: .leading,
            proposal: .init(width: middleWidth, height: rowH)
        )
    }
}
