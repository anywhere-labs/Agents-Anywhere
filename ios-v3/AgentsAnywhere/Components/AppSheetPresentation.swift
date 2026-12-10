import SwiftUI

enum AppSheetSize {
    case compact
    case expanded
}

extension View {
    func appSheetPresentation(_ size: AppSheetSize) -> some View {
        modifier(AppSheetPresentationModifier(size: size))
    }
}

private struct AppSheetPresentationModifier: ViewModifier {
    let size: AppSheetSize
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
    }
}
