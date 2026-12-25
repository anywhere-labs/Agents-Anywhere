import SwiftUI
import UIKit

/// Shared tactile concentric pill-in-pill discrete stop slider (1:1 geometry with Web v3 `EffortSlider` / `TurnRangeSlider`).
///
/// Renders a 24pt pill track, solid foreground active fill from the left edge, 4pt stop dots along the
/// track, and a concentric 28×20 right-side capsule thumb with selection haptics on each stop crossing.
struct PillStopSlider: View {
    let stopCount: Int
    let selectedIndex: Int
    var disabled: Bool = false
    var leadingLabel: String? = nil
    var trailingLabel: String? = nil
    var accessibilityLabel: String = ""
    var accessibilityValue: String = ""
    var onScrubIndex: ((_ index: Int) -> Void)? = nil
    let onCommitIndex: (_ index: Int) -> Void

    @State private var dragIndex: Int?
    @Environment(\.colorScheme) private var colorScheme

    private let trackHeight: CGFloat = 24
    private let thumbHeight: CGFloat = 20
    private let thumbWidth: CGFloat = 28
    private var inset: CGFloat { (trackHeight - thumbHeight) / 2 }
    private var edge: CGFloat { thumbWidth / 2 + inset }

    private var lastIndex: Int { max(0, stopCount - 1) }

    private var committedIndex: Int {
        min(lastIndex, max(0, selectedIndex))
    }

    private var activeIndex: Int {
        min(lastIndex, max(0, dragIndex ?? committedIndex))
    }

    private var interactive: Bool {
        !disabled && stopCount >= 2
    }

    var body: some View {
        VStack(spacing: 6) {
            GeometryReader { geo in
                let width = max(edge * 2 + 1, geo.size.width)
                let ratio: CGFloat = lastIndex == 0 ? 1 : CGFloat(activeIndex) / CGFloat(lastIndex)
                let fillWidth = edge * 2 + ratio * (width - edge * 2)
                let thumbCenterX = edge + ratio * (width - edge * 2)

                ZStack(alignment: .leading) {
                    Capsule()
                        .fill(AppTheme.secondaryFill(colorScheme))
                        .frame(height: trackHeight)

                    Capsule()
                        .fill(AppTheme.primaryText(colorScheme))
                        .frame(width: fillWidth, height: trackHeight)

                    if stopCount >= 2 {
                        ForEach(0..<stopCount, id: \.self) { idx in
                            let stopRatio = CGFloat(idx) / CGFloat(lastIndex)
                            let stopX = edge + stopRatio * (width - edge * 2)
                            Circle()
                                .fill(
                                    idx <= activeIndex
                                        ? AppTheme.appBackground(colorScheme).opacity(0.45)
                                        : AppTheme.primaryText(colorScheme).opacity(0.25)
                                )
                                .frame(width: 4, height: 4)
                                .position(x: stopX, y: trackHeight / 2)
                        }
                    }

                    Capsule()
                        .fill(colorScheme == .dark ? AppTheme.secondaryFill(colorScheme) : AppTheme.appBackground(colorScheme))
                        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.35 : 0.14), radius: 2, y: 1)
                        .frame(width: thumbWidth, height: thumbHeight)
                        .position(x: thumbCenterX, y: trackHeight / 2)
                }
                .frame(height: trackHeight)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            guard interactive else { return }
                            let next = nearestIndex(for: value.location.x, width: width)
                            if next != activeIndex {
                                UISelectionFeedbackGenerator().selectionChanged()
                                onScrubIndex?(next)
                            }
                            dragIndex = next
                        }
                        .onEnded { value in
                            guard interactive else {
                                dragIndex = nil
                                return
                            }
                            let next = nearestIndex(for: value.location.x, width: width)
                            dragIndex = nil
                            if next != committedIndex {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            }
                            onCommitIndex(next)
                        }
                )
            }
            .frame(height: trackHeight)
            .opacity(interactive ? 1 : 0.45)
            .animation(.smooth(duration: 0.16), value: activeIndex)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(accessibilityLabel)
            .accessibilityValue(accessibilityValue)
            .accessibilityAdjustableAction { direction in
                guard interactive else { return }
                switch direction {
                case .increment:
                    let next = min(lastIndex, committedIndex + 1)
                    if next != committedIndex { onCommitIndex(next) }
                case .decrement:
                    let next = max(0, committedIndex - 1)
                    if next != committedIndex { onCommitIndex(next) }
                @unknown default:
                    break
                }
            }

            if stopCount >= 2, leadingLabel != nil || trailingLabel != nil {
                HStack {
                    Text(leadingLabel ?? "")
                    Spacer()
                    Text(trailingLabel ?? "")
                }
                .font(.caption2.monospacedDigit())
                .foregroundStyle(AppTheme.secondaryText(colorScheme))
            }
        }
    }

    private func nearestIndex(for x: CGFloat, width: CGFloat) -> Int {
        guard lastIndex > 0 else { return 0 }
        let usable = max(1, width - edge * 2)
        let normalized = (x - edge) / usable
        let clamped = min(1, max(0, normalized))
        return min(lastIndex, max(0, Int((clamped * CGFloat(lastIndex)).rounded())))
    }
}
