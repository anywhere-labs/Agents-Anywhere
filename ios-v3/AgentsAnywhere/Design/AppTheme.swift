import SwiftUI
import UIKit

/// Semantic theme tokens aligned with `web-v3` (`anywhere-ui`) and iOS system background layers
/// so native chrome and embedded WKWebView share pixel-identical surfaces with zero visible seams.
enum AppTheme {
    static func primaryControlBackground(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? .white : .black
    }

    static func primaryControlForeground(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? .black : .white
    }

    /// Maps `server-v3` / `connector-v3` device indicator color keys to crisp semantic SwiftUI colors.
    static func deviceDotColor(online: Bool, colorKey: String?) -> Color {
        guard online else { return Color(uiColor: .tertiaryLabel) }
        switch colorKey?.lowercased() {
        case "blue", "sky": return .blue
        case "green", "emerald": return .green
        case "orange", "amber": return .orange
        case "red", "rose": return .red
        case "purple", "violet": return .purple
        case "pink": return .pink
        case "teal", "cyan": return .teal
        case "indigo": return .indigo
        default: return .green
        }
    }
}
