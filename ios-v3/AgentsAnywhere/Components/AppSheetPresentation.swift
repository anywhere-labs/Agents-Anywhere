import SwiftUI

enum AppSheetSize {
    case compact
    case expanded
}

extension View {
    func appSheetPresentation(_ size: AppSheetSize) -> some View {
        modifier(AppSheetPresentationModifier(size: size))
    }

    /// Styles native SwiftUI `List` / `Form` sheets with Web v3's exact monochrome canvas
    /// (`--background`: `#000000` / `#FFFFFF`) and grouped card surface (`--card`: `#141414` / `#F3F3F3`).
    func webAlignedListStyle() -> some View {
        modifier(WebAlignedListStyleModifier())
    }
}

private struct AppSheetPresentationModifier: ViewModifier {
    let size: AppSheetSize
    @Environment(\.colorScheme) private var colorScheme
    @State private var compactDetent: PresentationDetent = .medium

    private var selection: Binding<PresentationDetent> {
        Binding(
            get: { size == .expanded ? .large : compactDetent },
            set: { if size == .compact { compactDetent = $0 } }
        )
    }

    func body(content: Content) -> some View {
        content
            .presentationDetents(size == .expanded ? [.large] : [.medium, .large], selection: selection)
            .presentationContentInteraction(.scrolls)
            .presentationDragIndicator(.visible)
            .presentationBackground(AppTheme.appBackground(colorScheme))
    }
}

private struct WebAlignedListStyleModifier: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .background(AppTheme.appBackground(colorScheme))
            .listRowBackground(AppTheme.cardFill(colorScheme))
            .listRowSeparatorTint(AppTheme.border(colorScheme))
    }
}

/// Drop-in `.insetGrouped` `List` that enforces Web v3's exact monochrome canvas
/// (`#000000` / `#FFFFFF`) and grouped card surface (`#141414` / `#F3F3F3`) on every row
/// in both Dark and Light appearance (propagating `.listRowBackground` inside `List`),
/// together with Web-aligned monochrome pill-in-pill switches (`AppMonochromeToggleStyle`).
struct WebAlignedList<Content: View>: View {
    @Environment(\.colorScheme) private var colorScheme
    @ViewBuilder let content: Content

    var body: some View {
        List {
            Group {
                content
            }
            .listRowBackground(AppTheme.cardFill(colorScheme))
            .listRowSeparatorTint(AppTheme.border(colorScheme))
            .toggleStyle(AppMonochromeToggleStyle())
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(AppTheme.appBackground(colorScheme))
    }
}

/// Native iOS 26 Liquid Glass `UISwitch` themed with Web v3's monochrome tokens:
/// - Active track (`onTintColor`): accent (`--primary`: `#FFFFFF` dark / `#000000` light)
/// - Thumb (`thumbTintColor`): canvas background (`--background`: `#000000` dark / `#FFFFFF` light)
/// Preserves 100% genuine UIKit Liquid Glass refractive thumb physics, press morphing, drag, and haptics.
struct AppMonochromeToggleStyle: ToggleStyle {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 12) {
            configuration.label
                .frame(maxWidth: .infinity, alignment: .leading)
            NativeMonochromeSwitch(
                isOn: configuration.$isOn,
                colorScheme: colorScheme,
                isEnabled: isEnabled
            )
            .fixedSize()
        }
    }
}

private struct NativeMonochromeSwitch: UIViewRepresentable {
    @Binding var isOn: Bool
    let colorScheme: ColorScheme
    let isEnabled: Bool

    func makeCoordinator() -> Coordinator {
        Coordinator(isOn: $isOn)
    }

    func makeUIView(context: Context) -> UISwitch {
        let control = UISwitch()
        control.isOn = isOn
        control.isEnabled = isEnabled
        applyPalette(to: control)
        control.addTarget(context.coordinator, action: #selector(Coordinator.valueChanged(_:)), for: .valueChanged)
        return control
    }

    func updateUIView(_ control: UISwitch, context: Context) {
        context.coordinator.isOn = $isOn
        control.isEnabled = isEnabled
        if control.isOn != isOn {
            control.setOn(isOn, animated: true)
        }
        applyPalette(to: control)
    }

    private func applyPalette(to control: UISwitch) {
        let isDark = colorScheme == .dark
        // Track (ON): Web v3 `--primary` accent (`#FFFFFF` dark / `#000000` light).
        control.onTintColor = isDark ? .white : .black
        // Thumb: Web v3 `--background` (`#000000` dark / `#FFFFFF` light) so the knob cleanly
        // contrasts against the accent track while keeping iOS 26's native Liquid Glass thumb.
        control.thumbTintColor = isDark ? .black : .white
    }

    final class Coordinator: NSObject {
        var isOn: Binding<Bool>

        init(isOn: Binding<Bool>) {
            self.isOn = isOn
        }

        @objc func valueChanged(_ sender: UISwitch) {
            isOn.wrappedValue = sender.isOn
        }
    }
}
