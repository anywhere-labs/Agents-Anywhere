import SwiftUI

/// Shared geometry tokens for Plan B (`ChatGPT iOS 26` split single-row Liquid Glass capsule
/// morphing smoothly into a 2-row Liquid Glass card on focus / input / attachments).
nonisolated struct ChatControlMetrics: Sendable {
    static let collapsedHorizontalInset: CGFloat = 16
    static let expandedHorizontalInset: CGFloat = 12
    static let maximumContentWidth: CGFloat = 780

    let diameter: CGFloat

    init(bodyLineHeight: CGFloat) {
        diameter = max(48, ceil(bodyLineHeight) + 12)
    }

    /// Gap between standalone circular `+` glass button and the single-line capsule pill in resting state.
    let splitGap: CGFloat = 9
    /// Touch target for the collapsed leading `+` circle and trailing action button.
    var touchTarget: CGFloat { max(44, diameter - 4) }
    /// Compact toolbar row height inside the expanded card.
    var toolbarRowHeight: CGFloat { 38 }
    /// Visual diameter of the circular Send / Stop buttons (Codex pure-circle style).
    var actionCircleDiameter: CGFloat { 34 }
    /// Visual diameter of the expanded in-card `+` button.
    var expandedPlusDiameter: CGFloat { 34 }
    var collapsedInset: CGFloat { (diameter - touchTarget) / 2 }
    var collapsedCornerRadius: CGFloat { diameter / 2 }
    var expandedCornerRadius: CGFloat { 26 }
    let textInset: CGFloat = 16
    let textTopInset: CGFloat = 13
    let textToActions: CGFloat = 9
    let expandedSideInset: CGFloat = 10
    let expandedBottomInset: CGFloat = 7
    let collapsedTextLeading: CGFloat = 16
    let collapsedTextTrailingGap: CGFloat = 6
}
