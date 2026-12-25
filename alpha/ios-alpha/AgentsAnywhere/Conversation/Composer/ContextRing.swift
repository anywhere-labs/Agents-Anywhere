import SwiftUI

struct ContextRing: View {
    let fraction: Double
    var lineWidth: CGFloat = 1.8

    var body: some View {
        ZStack {
            Circle()
                .stroke(.secondary.opacity(0.28), lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: min(max(fraction, 0), 1))
                .stroke(
                    fraction > 0.8 ? Color.orange : Color.primary,
                    style: StrokeStyle(lineWidth: lineWidth, lineCap: .round)
                )
                .rotationEffect(.degrees(-90))
        }
        .padding(lineWidth / 2)
        .accessibilityLabel("上下文已用 \(Int((min(max(fraction, 0), 1) * 100).rounded()))%")
    }
}
