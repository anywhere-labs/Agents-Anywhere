import SwiftUI

struct AAWordmark: View {
    static let brandFontSize: CGFloat = 42

    let fontSize: CGFloat

    var body: some View {
        Text(verbatim: "Agents Anywhere\u{2009}")
            .font(.custom("Caveat", fixedSize: fontSize).weight(.medium))
            .tracking(0)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: true)
            .frame(height: fontSize)
    }
}
