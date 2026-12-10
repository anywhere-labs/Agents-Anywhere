import SwiftUI

/// Iconic v2 / v3 Liquid Glass action button (`glass` / `glassProminent` on iOS 26+, graceful material fallback on iOS 18–25).
struct AppGlassButton: View {
    enum Style {
        case regular
        case prominent
    }

    let title: String?
    let systemImage: String?
    let role: ButtonRole?
    let style: Style
    let isLoading: Bool
    let disabled: Bool
    let maxWidth: CGFloat?
    let action: () -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    init(
        _ title: String,
        systemImage: String? = nil,
        role: ButtonRole? = nil,
        style: Style = .regular,
        isLoading: Bool = false,
        disabled: Bool = false,
        maxWidth: CGFloat? = .infinity,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.role = role
        self.style = style
        self.isLoading = isLoading
        self.disabled = disabled
        self.maxWidth = maxWidth
        self.action = action
    }

    init(
        systemImage: String,
        role: ButtonRole? = nil,
        style: Style = .regular,
        isLoading: Bool = false,
        disabled: Bool = false,
        maxWidth: CGFloat? = nil,
        action: @escaping () -> Void
    ) {
        self.title = nil
        self.systemImage = systemImage
        self.role = role
        self.style = style
        self.isLoading = isLoading
        self.disabled = disabled
        self.maxWidth = maxWidth
        self.action = action
    }

    var body: some View {
        styledButton
            .disabled(disabled || isLoading)
            .animation(.easeInOut(duration: 0.18), value: isLoading)
    }

    @ViewBuilder
    private var styledButton: some View {
        if #available(iOS 26.0, *), !reduceTransparency {
            if style == .prominent {
                baseButton
                    .buttonStyle(.glassProminent)
                    .tint(AppTheme.primaryControlBackground(colorScheme))
                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
            } else {
                baseButton
                    .buttonStyle(.glass)
            }
        } else {
            if style == .prominent {
                baseButton
                    .buttonStyle(.borderedProminent)
                    .tint(AppTheme.primaryControlBackground(colorScheme))
                    .foregroundStyle(AppTheme.primaryControlForeground(colorScheme))
            } else {
                baseButton
                    .buttonStyle(.bordered)
            }
        }
    }

    private var baseButton: some View {
        Button(role: role, action: action) {
            label
                .opacity(isLoading ? 0 : 1)
                .overlay {
                    if isLoading {
                        ProgressView()
                            .scaleEffect(0.75)
                            .tint(style == .prominent ? AppTheme.primaryControlForeground(colorScheme) : .primary)
                    }
                }
                .frame(maxWidth: maxWidth)
        }
        .buttonBorderShape(title == nil ? .circle : .capsule)
        .controlSize(.large)
    }

    @ViewBuilder
    private var label: some View {
        if let title, let systemImage {
            Label(title, systemImage: systemImage)
                .font(.body.weight(.semibold))
        } else if let title {
            Text(title)
                .font(.body.weight(.semibold))
        } else if let systemImage {
            Image(systemName: systemImage)
                .font(.body.weight(.semibold))
        }
    }
}
