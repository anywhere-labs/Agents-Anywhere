import SwiftUI

/// Repositions the same subviews across collapsed single-line pill ↔ expanded 2-row card
/// INSIDE the single Liquid Glass surface, preserving the `NativeComposerEditor` (`UITextView`)
/// identity and live IME composition state.
///
/// Subview indices (always 4 stable views):
/// - `subviews[0]`: Expanded bottom-left `+` menu button (0×0 when collapsed; collapsed standalone `+` lives outside)
/// - `subviews[1]`: Placeholder + persistent `NativeComposerEditor` (`UITextView`)
/// - `subviews[2]`: Expanded bottom-row middle controls (Model pill, Permission icon/pill, ContextRing)
/// - `subviews[3]`: Trailing Codex circular action cluster (`[↑]`, `[■]`, or `[■][↑]`)
struct ComposerLayout: Layout {
    let expanded: Bool
    let hasAttachments: Bool
    let maximumEditorHeight: CGFloat
    let controls: ChatControlMetrics

    private var effectiveTextTopInset: CGFloat {
        hasAttachments ? controls.textTopInsetWithAttachments : controls.textTopInset
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = max(1, proposal.width ?? 300)
        guard expanded else {
            return CGSize(width: width, height: controls.diameter)
        }
        let textHeight = editorHeight(width: width, subviews: subviews, trailingWidth: 0)
        let total = effectiveTextTopInset
            + textHeight
            + controls.textToActions
            + controls.toolbarRowHeight
            + controls.expandedBottomInset
        return CGSize(width: width, height: max(controls.diameter, total))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count >= 4 else { return }

        let width = bounds.width
        let rowH = controls.toolbarRowHeight
        let trailingSize = subviews[3].sizeThatFits(.init(width: nil, height: rowH))
        let trailingWidth = max(controls.actionCircleDiameter, ceil(trailingSize.width))

        if expanded {
            let side = controls.expandedSideInset
            let bottom = controls.expandedBottomInset
            let plusSize = controls.expandedPlusDiameter
            let toolbarMidY = bounds.maxY - bottom - rowH / 2

            // 0. Bottom-left `+` menu button (symmetrically inset with trailing action circle).
            subviews[0].place(
                at: CGPoint(x: bounds.minX + side, y: toolbarMidY),
                anchor: .leading,
                proposal: .init(width: plusSize, height: rowH)
            )
            // 1. Full-width multi-line editor above toolbar with generous top & bottom breathing room.
            let textW = max(1, width - controls.textInset * 2)
            let textH = editorHeight(width: width, subviews: subviews, trailingWidth: trailingWidth)
            subviews[1].place(
                at: CGPoint(x: bounds.minX + controls.textInset, y: bounds.minY + effectiveTextTopInset),
                anchor: .topLeading,
                proposal: .init(width: textW, height: textH)
            )
            // 2. Middle toolbar controls (Model pill, always-folded Permission icon, ContextRing).
            let middleMinX = bounds.minX + side + plusSize + 8
            let middleMaxX = bounds.maxX - side - trailingWidth - 6
            let middleWidth = max(0, middleMaxX - middleMinX)
            subviews[2].place(
                at: CGPoint(x: middleMinX, y: toolbarMidY),
                anchor: .leading,
                proposal: .init(width: middleWidth, height: rowH)
            )
            // 3. Trailing Codex circular action cluster (exact same vertical axis as `+` & model pill).
            subviews[3].place(
                at: CGPoint(x: bounds.maxX - side, y: toolbarMidY),
                anchor: .trailing,
                proposal: .init(width: trailingWidth, height: rowH)
            )
        } else {
            // Exact concentric inset so top, bottom, and right gaps around the circular action button are identical.
            let trailingInset = max(6, (controls.diameter - controls.actionCircleDiameter) / 2)

            // 0. Collapsed: in-card `+` hidden at 0×0 (standalone Liquid Glass `+` circle sits to the left).
            subviews[0].place(
                at: bounds.origin,
                proposal: .init(width: 0, height: 0)
            )
            // 1. Single-line persistent editor vertically centered inside pill.
            let textMinX = bounds.minX + controls.collapsedTextLeading
            let textW = max(1, width - controls.collapsedTextLeading - trailingInset - trailingWidth - controls.collapsedTextTrailingGap)
            let textH = editorHeight(width: width, subviews: subviews, trailingWidth: trailingWidth)
            subviews[1].place(
                at: CGPoint(x: textMinX, y: bounds.midY),
                anchor: .leading,
                proposal: .init(width: textW, height: textH)
            )
            // 2. Collapsed: middle toolbar hidden at 0×0.
            subviews[2].place(
                at: CGPoint(x: bounds.midX, y: bounds.midY),
                proposal: .init(width: 0, height: 0)
            )
            // 3. Trailing single circular Send / Stop button centered concentrically inside the pill.
            subviews[3].place(
                at: CGPoint(x: bounds.maxX - trailingInset, y: bounds.midY),
                anchor: .trailing,
                proposal: .init(width: trailingWidth, height: controls.actionCircleDiameter)
            )
        }
    }

    private func editorHeight(width: CGFloat, subviews: Subviews, trailingWidth: CGFloat) -> CGFloat {
        let editorWidth: CGFloat
        if expanded {
            editorWidth = max(1, width - controls.textInset * 2)
        } else {
            let trailingInset = max(6, (controls.diameter - controls.actionCircleDiameter) / 2)
            editorWidth = max(1, width - controls.collapsedTextLeading - trailingInset - trailingWidth - controls.collapsedTextTrailingGap)
        }
        return min(
            maximumEditorHeight,
            ceil(subviews[1].sizeThatFits(.init(width: editorWidth, height: nil)).height)
        )
    }
}
