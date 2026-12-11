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
/// (`#000000` / `#FFFFFF`), grouped card surface (`#141414` / `#F3F3F3`), and balanced
/// compact vertical rhythm (tight top margin & 14pt section spacing) across all sheets.
struct WebAlignedList<Content: View>: View {
    var topMargin: CGFloat = 8
    var sectionSpacing: CGFloat = 14
    @Environment(\.colorScheme) private var colorScheme
    @ViewBuilder let content: Content

    var body: some View {
        List {
            Group {
                content
            }
            .listRowBackground(AppTheme.cardFill(colorScheme))
            .listRowSeparatorTint(AppTheme.border(colorScheme))
        }
        .listStyle(.insetGrouped)
        .listSectionSpacing(sectionSpacing)
        .contentMargins(.top, topMargin, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .background(AppTheme.appBackground(colorScheme))
    }
}
