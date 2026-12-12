import AAClientCore
import SwiftUI
import UIKit

/// Floating Liquid Glass slash-command candidate popover rendered directly above the composer
/// when typing `/` on the first line.
struct SlashCommandPopover: View {
    let commands: [AAPCommand]
    let onSelect: (AAPCommand) -> Void

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ScrollView {
            LazyVStack(spacing: 2) {
                ForEach(commands) { cmd in
                    Button {
                        onSelect(cmd)
                    } label: {
                        HStack(spacing: 10) {
                            Text("/\(cmd.name)")
                                .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                                .foregroundStyle(AppTheme.primaryText(colorScheme))
                                .lineLimit(1)

                            Spacer(minLength: 8)

                            if let detail = (cmd.description?.isEmpty == false ? cmd.description : cmd.title),
                               !detail.isEmpty {
                                Text(detail)
                                    .font(.caption)
                                    .foregroundStyle(AppTheme.secondaryText(colorScheme))
                                    .lineLimit(1)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(SlashCommandRowButtonStyle(colorScheme: colorScheme))
                }
            }
            .padding(6)
        }
        .scrollIndicators(.automatic)
        .frame(maxHeight: 204)
        .fixedSize(horizontal: false, vertical: commands.count <= 4)
        .glassEffect(.regular, in: .rect(cornerRadius: 18))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("斜杠命令列表")
    }
}

private struct SlashCommandRowButtonStyle: ButtonStyle {
    let colorScheme: ColorScheme

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                configuration.isPressed
                    ? AppTheme.secondaryFill(colorScheme)
                    : Color.clear,
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
    }
}
