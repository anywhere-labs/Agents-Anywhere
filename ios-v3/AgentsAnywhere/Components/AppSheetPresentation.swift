import SwiftUI

enum AppSheetSize {
    case compact
    case expanded
}

extension View {
    func appSheetPresentation(
        _ size: AppSheetSize,
        preferLarge: Bool = false,
        collapseWhenCompact: Bool = false
    ) -> some View {
        modifier(
            AppSheetPresentationModifier(
                size: size,
                preferLarge: preferLarge,
                collapseWhenCompact: collapseWhenCompact
            )
        )
    }

    /// Styles native SwiftUI `List` / `Form` sheets with Web v3's exact monochrome canvas
    /// (`--background`: `#000000` / `#FFFFFF`) and grouped card surface (`--card`: `#141414` / `#F3F3F3`).
    func webAlignedListStyle() -> some View {
        modifier(WebAlignedListStyleModifier())
    }
}

private struct AppSheetPresentationSizing: PresentationSizing {
    let size: AppSheetSize

    func proposedSize(
        for root: PresentationSizingRoot,
        context: PresentationSizingContext
    ) -> ProposedViewSize {
        switch size {
        case .expanded:
            PagePresentationSizing.page.proposedSize(for: root, context: context)
        case .compact:
            FormPresentationSizing.form.proposedSize(for: root, context: context)
        }
    }
}

private struct AppSheetPresentationModifier: ViewModifier {
    let size: AppSheetSize
    let preferLarge: Bool
    let collapseWhenCompact: Bool
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var compactDetent: PresentationDetent = .medium

    init(size: AppSheetSize, preferLarge: Bool = false, collapseWhenCompact: Bool = false) {
        self.size = size
        self.preferLarge = preferLarge
        self.collapseWhenCompact = collapseWhenCompact
        self._compactDetent = State(initialValue: preferLarge ? .large : .medium)
    }

    private var forcesFullSheet: Bool {
        size == .expanded || horizontalSizeClass == .regular || verticalSizeClass == .compact
    }

    private var selection: Binding<PresentationDetent> {
        Binding(
            get: { forcesFullSheet ? .large : compactDetent },
            set: { if !forcesFullSheet { compactDetent = $0 } }
        )
    }

    func body(content: Content) -> some View {
        content
            .presentationDetents(forcesFullSheet ? [.large] : [.medium, .large], selection: selection)
            .presentationContentInteraction(.scrolls)
            .presentationDragIndicator(horizontalSizeClass == .regular ? .hidden : .visible)
            .presentationBackground(AppTheme.appBackground(colorScheme))
            .presentationSizing(AppSheetPresentationSizing(size: size))
            .onChange(of: preferLarge) { _, expand in
                guard !forcesFullSheet else { return }
                if expand {
                    withAnimation(.smooth(duration: 0.35)) {
                        compactDetent = .large
                    }
                } else if collapseWhenCompact {
                    withAnimation(.smooth(duration: 0.35)) {
                        compactDetent = .medium
                    }
                }
            }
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
