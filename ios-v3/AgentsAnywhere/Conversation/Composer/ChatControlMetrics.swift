import SwiftUI

/// Shared geometry tokens for Plan B (`ChatGPT iOS 26` split single-row Liquid Glass capsule
/// morphing smoothly into a 2-row Liquid Glass card on focus / input / attachments).
nonisolated struct ChatControlMetrics: Sendable {
    static let collapsedHorizontalInset: CGFloat = 14
    static let expandedHorizontalInset: CGFloat = 14
    static let maximumContentWidth: CGFloat = 780

    let diameter: CGFloat

    init(bodyLineHeight: CGFloat) {
        diameter = max(48, ceil(bodyLineHeight) + 12)
    }

    /// Gap between standalone circular `+` glass button and the single-line capsule pill in resting state.
    let splitGap: CGFloat = 9
    /// Touch target for the collapsed leading `+` circle and trailing action button.
    var touchTarget: CGFloat { max(44, diameter - 4) }
    /// Compact toolbar row height inside the expanded card (matches 34pt controls exactly).
    var toolbarRowHeight: CGFloat { 34 }
    /// Visual diameter of the circular Send / Stop buttons (Codex pure-circle style).
    var actionCircleDiameter: CGFloat { 34 }
    /// Visual diameter of the expanded in-card `+` button.
    var expandedPlusDiameter: CGFloat { 34 }
    var collapsedInset: CGFloat { (diameter - touchTarget) / 2 }
    var collapsedCornerRadius: CGFloat { diameter / 2 }
    /// Match collapsed capsule radius (`24pt`) so iOS 26 Liquid Glass never reallocates its SDF mask mid-morph.
    var expandedCornerRadius: CGFloat { diameter / 2 }
    let textInset: CGFloat = 16
    /// Generous top breathing room above the editor text when expanded without attachments.
    let textTopInset: CGFloat = 18
    /// Compact top breathing room below the attachment tray when attachments are present.
    let textTopInsetWithAttachments: CGFloat = 12
    /// Generous vertical separation between the editor text and the bottom toolbar row.
    let textToActions: CGFloat = 22
    let expandedSideInset: CGFloat = 10
    let expandedBottomInset: CGFloat = 10
    let collapsedTextLeading: CGFloat = 16
    let collapsedTextTrailingGap: CGFloat = 8
}
