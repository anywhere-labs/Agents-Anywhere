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

/// Web-v3-aligned pill-in-pill monochrome switch matching `web-v3/components/ui/switch.tsx`
/// and iOS 26's elongated capsule switch geometry:
/// - Active track: accent (`--primary`: `#FFFFFF` dark / `#000000` light)
/// - Inactive track: muted neutral surface (`#3D3D3D` dark / `#D4D4D4` light)
/// - Thumb: canvas background (`--background`: `#000000` dark / `#FFFFFF` light)
/// Supports tap, horizontal drag, subtle iOS-style press stretch, and light haptic feedback.
struct AppMonochromeToggleStyle: ToggleStyle {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 12) {
            configuration.label
                .frame(maxWidth: .infinity, alignment: .leading)
            AppMonochromeSwitchControl(
                isOn: configuration.$isOn,
                colorScheme: colorScheme,
                isEnabled: isEnabled,
                reduceMotion: reduceMotion
            )
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityValue(configuration.isOn ? "已开启" : "已关闭")
        .accessibilityAction {
            guard isEnabled else { return }
            configuration.isOn.toggle()
        }
    }
}

private struct AppMonochromeSwitchControl: View {
    @Binding var isOn: Bool
    let colorScheme: ColorScheme
    let isEnabled: Bool
    let reduceMotion: Bool

    @State private var isPressed = false
    @State private var dragTargetOn: Bool?

    private let trackWidth: CGFloat = 52
    private let trackHeight: CGFloat = 28
    private let trackPadding: CGFloat = 3
    private let baseThumbWidth: CGFloat = 28
    private let pressedThumbWidth: CGFloat = 32

    private var effectiveOn: Bool {
        dragTargetOn ?? isOn
    }

    private var trackColor: Color {
        if effectiveOn {
            return AppTheme.primaryControlBackground(colorScheme)
        }
        return colorScheme == .dark ? Color(white: 0.24) : Color(white: 0.83)
    }

    private var thumbColor: Color {
        AppTheme.appBackground(colorScheme)
    }

    var body: some View {
        let thumbHeight = trackHeight - trackPadding * 2
        let thumbWidth = isPressed ? pressedThumbWidth : baseThumbWidth

        ZStack(alignment: effectiveOn ? .trailing : .leading) {
            Capsule(style: .continuous)
                .fill(trackColor)
                .overlay(
                    Capsule(style: .continuous)
                        .strokeBorder(
                            effectiveOn
                                ? Color.clear
                                : (colorScheme == .dark ? Color.white.opacity(0.08) : Color.black.opacity(0.06)),
                            lineWidth: 0.5
                        )
                )

            Capsule(style: .continuous)
                .fill(thumbColor)
                .frame(width: thumbWidth, height: thumbHeight)
                .overlay(
                    Capsule(style: .continuous)
                        .strokeBorder(
                            colorScheme == .dark && !effectiveOn ? Color.white.opacity(0.10) : Color.clear,
                            lineWidth: 0.5
                        )
                )
                .shadow(
                    color: colorScheme == .dark ? Color.black.opacity(0.35) : Color.black.opacity(0.16),
                    radius: 2,
                    x: 0,
                    y: 1
                )
                .padding(trackPadding)
        }
        .frame(width: trackWidth, height: trackHeight)
        .opacity(isEnabled ? 1 : 0.45)
        .contentShape(Rectangle().inset(by: -8))
        .animation(reduceMotion ? nil : .spring(duration: 0.24, bounce: 0.14), value: effectiveOn)
        .animation(reduceMotion ? nil : .spring(duration: 0.18, bounce: 0), value: isPressed)
        .onTapGesture {
            guard isEnabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            isOn.toggle()
        }
        .gesture(
            DragGesture(minimumDistance: 10)
                .onChanged { value in
                    guard isEnabled else { return }
                    guard abs(value.translation.width) > abs(value.translation.height) else { return }
                    if !isPressed { isPressed = true }
                    dragTargetOn = value.translation.width > 0
                }
                .onEnded { value in
                    defer {
                        isPressed = false
                        dragTargetOn = nil
                    }
                    guard isEnabled, let dragged = dragTargetOn else { return }
                    if dragged != isOn {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        isOn = dragged
                    }
                }
        )
    }
}
