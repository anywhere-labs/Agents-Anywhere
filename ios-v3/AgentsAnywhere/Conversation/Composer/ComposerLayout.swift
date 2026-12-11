import SwiftUI

/// Repositions the same subviews across collapsed pill <-> expanded card (`v3poc/ios` & V2),
/// preserving the single `UITextView` instance and its live IME composition state.
///
/// Subview indices remain strictly stable across collapsed and expanded states:
/// - `subviews[0]`: leading `+` options button
/// - `subviews[1]`: placeholder + persistent `NativeComposerEditor` (`UITextView`)
/// - `subviews[2]`: trailing primary Send / Stop button
/// - `subviews[3]` (optional): middle/trailing bottom-row accessory shown when expanded
struct ComposerLayout: Layout {
    let expanded: Bool
    let maximumEditorHeight: CGFloat
    let controls: ChatControlMetrics

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = max(1, proposal.width ?? 350)
        let textHeight = editorHeight(width: width, subviews: subviews)
        let expandedHeight = controls.textInset + textHeight + controls.textToActions
            + controls.touchTarget + controls.expandedBottomInset
        return CGSize(width: width, height: expanded ? expandedHeight : controls.diameter)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let button = controls.touchTarget
        let inset = expanded ? controls.expandedBottomInset : controls.collapsedInset
        let buttonY = expanded ? bounds.maxY - inset - button : bounds.midY - button / 2

        subviews[0].place(
            at: CGPoint(x: bounds.minX + inset, y: buttonY),
            proposal: .init(width: button, height: button)
        )
        subviews[2].place(
            at: CGPoint(x: bounds.maxX - inset - button, y: buttonY),
            proposal: .init(width: button, height: button)
        )

        if subviews.count > 3 {
            if expanded {
                let middleX = bounds.minX + inset + button + 2
                let middleWidth = max(0, bounds.width - (inset + button) * 2 - 4)
                subviews[3].place(
                    at: CGPoint(x: middleX, y: buttonY),
                    proposal: .init(width: middleWidth, height: button)
                )
            } else {
                subviews[3].place(
                    at: CGPoint(x: bounds.midX, y: bounds.maxY),
                    proposal: .init(width: 0, height: 0)
                )
            }
        }

        let textHeight = editorHeight(width: bounds.width, subviews: subviews)
        let textX = expanded ? controls.textInset : inset + button + controls.collapsedTextGap
        subviews[1].place(
            at: CGPoint(
                x: bounds.minX + textX,
                y: expanded ? bounds.minY + controls.textInset : bounds.midY - textHeight / 2
            ),
            proposal: .init(width: editorWidth(in: bounds.width), height: textHeight)
        )
    }

    private func editorWidth(in width: CGFloat) -> CGFloat {
        max(
            1,
            expanded
                ? width - controls.textInset * 2
                : width - (controls.touchTarget + controls.collapsedInset + controls.collapsedTextGap) * 2
        )
    }

    private func editorHeight(width: CGFloat, subviews: Subviews) -> CGFloat {
        min(
            maximumEditorHeight,
            subviews[1].sizeThatFits(.init(width: editorWidth(in: width), height: nil)).height
        )
    }
}
