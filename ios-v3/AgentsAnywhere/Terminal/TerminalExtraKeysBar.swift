// Native Liquid Glass terminal extra-keys bar emitting `term.key` frames to xterm.js over `aa.native/3`.

import SwiftUI
import UIKit

struct TerminalExtraKeysBar: View {
    @Binding var ctrlLatched: Bool
    let onKey: (_ key: String, _ ctrl: Bool) -> Void

    private let keys: [(label: String, key: String)] = [
        ("Esc", "escape"),
        ("Tab", "tab"),
        ("↑", "up"),
        ("↓", "down"),
        ("←", "left"),
        ("→", "right"),
        ("Home", "home"),
        ("End", "end"),
        ("PgUp", "page_up"),
        ("PgDn", "page_down"),
    ]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    UISelectionFeedbackGenerator().selectionChanged()
                    ctrlLatched.toggle()
                    onKey("ctrl", false)
                } label: {
                    Text("Ctrl")
                        .font(.caption.weight(.semibold).monospaced())
                        .padding(.horizontal, 11)
                        .frame(height: 30)
                        .background(
                            ctrlLatched ? Color.primary : Color(uiColor: .secondarySystemFill),
                            in: Capsule()
                        )
                        .foregroundStyle(ctrlLatched ? Color(uiColor: .systemBackground) : .primary)
                }
                .buttonStyle(.plain)

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onKey("c", true)
                    ctrlLatched = false
                } label: {
                    Text("^C")
                        .font(.caption.weight(.semibold).monospaced())
                        .padding(.horizontal, 11)
                        .frame(height: 30)
                        .background(Color(uiColor: .secondarySystemFill), in: Capsule())
                }
                .buttonStyle(.plain)

                ForEach(keys, id: \.key) { item in
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        onKey(item.key, ctrlLatched)
                        if ctrlLatched { ctrlLatched = false }
                    } label: {
                        Text(item.label)
                            .font(.caption.weight(.medium).monospaced())
                            .padding(.horizontal, 11)
                            .frame(height: 30)
                            .background(Color(uiColor: .secondarySystemFill), in: Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
        }
        .clipShape(Capsule())
        .mask(
            HStack(spacing: 0) {
                LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 8)
                Color.black
                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 16)
            }
        )
        .padding(.horizontal, 6)
        .glassEffect(.regular, in: .capsule)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    }
}
