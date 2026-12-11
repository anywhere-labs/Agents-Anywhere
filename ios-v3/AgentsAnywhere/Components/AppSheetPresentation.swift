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

    /// Exact visual target matching Web v3's `Switch` (`w-11 h-5` = `2.75rem × 1.25rem`)
    /// at our body-anchored Web scale (`17/15 = 1.1333x` -> `49.87pt × 22.67pt`).
    private static let webTargetSize = CGSize(width: 50, height: 22.7)

    func makeCoordinator() -> Coordinator {
        Coordinator(isOn: $isOn)
    }

    func makeUIView(context: Context) -> ScaledSwitchContainer {
        let container = ScaledSwitchContainer(targetSize: Self.webTargetSize)
        container.control.isOn = isOn
        container.control.isEnabled = isEnabled
        applyPalette(to: container.control)
        container.control.addTarget(context.coordinator, action: #selector(Coordinator.valueChanged(_:)), for: .valueChanged)
        return container
    }

    func updateUIView(_ container: ScaledSwitchContainer, context: Context) {
        context.coordinator.isOn = $isOn
        container.control.isEnabled = isEnabled
        if container.control.isOn != isOn {
            container.control.setOn(isOn, animated: true)
        }
        applyPalette(to: container.control)
    }

    private func applyPalette(to control: UISwitch) {
        let isDark = colorScheme == .dark
        // Track (ON): Web v3 `--primary` accent (`#FFFFFF` dark / `#000000` light).
        control.onTintColor = isDark ? .white : .black
        // Thumb: Web v3 `--background` (`#000000` dark / `#FFFFFF` light) so the knob cleanly
        // contrasts against the accent track while keeping iOS 26's native Liquid Glass thumb.
        control.thumbTintColor = isDark ? .black : .white
    }

    /// Hosts a genuine `UISwitch` uniformly scaled to Web v3's exact `w-11 h-5` footprint
    /// with `clipsToBounds = false` (so iOS 26's expanding Liquid Glass thumb never clips)
    /// and a generous 44pt touch hit area.
    final class ScaledSwitchContainer: UIView {
        let control = UISwitch()
        private let targetSize: CGSize

        init(targetSize: CGSize) {
            self.targetSize = targetSize
            super.init(frame: CGRect(origin: .zero, size: targetSize))
            backgroundColor = .clear
            clipsToBounds = false
            control.sizeToFit()
            let natural = control.intrinsicContentSize
            let sx = natural.width > 0 ? targetSize.width / natural.width : 0.8
            let sy = natural.height > 0 ? targetSize.height / natural.height : 0.8
            let uniform = min(sx, sy)
            control.transform = CGAffineTransform(scaleX: uniform, y: uniform)
            addSubview(control)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError() }

        override var intrinsicContentSize: CGSize { targetSize }

        override func sizeThatFits(_ size: CGSize) -> CGSize { targetSize }

        override func layoutSubviews() {
            super.layoutSubviews()
            control.center = CGPoint(x: bounds.midX, y: bounds.midY)
        }

        override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
            let dx = min(0, -(44 - bounds.width) / 2)
            let dy = min(0, -(44 - bounds.height) / 2)
            return bounds.insetBy(dx: dx, dy: dy).contains(point)
        }

        override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
            guard isUserInteractionEnabled, !isHidden, alpha > 0.01, self.point(inside: point, with: event) else {
                return nil
            }
            return control
        }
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
