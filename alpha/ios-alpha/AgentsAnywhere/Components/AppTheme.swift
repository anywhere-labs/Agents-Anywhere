import SwiftUI

/// Exact monochrome & semantic color tokens from `web-v3/app/globals.css`.
enum AppTheme {
    /// `--background`: `#000000` (dark) / `#FFFFFF` (light)
    static func appBackground(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.black : Color.white
    }

    /// `--foreground`: `#FFFFFF` (dark) / `oklch(0.145 0 0)` ≈ `#0A0A0A` (light)
    static func primaryText(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color.white
            : Color(red: 0x0A / 255.0, green: 0x0A / 255.0, blue: 0x0A / 255.0)
    }

    /// `--muted-foreground`: `#929292` (dark) / `#666666` (light)
    static func secondaryText(_ scheme: ColorScheme) -> Color {
        mutedForeground(scheme)
    }

    /// `--muted-foreground`: `#929292` (dark) / `#666666` (light)
    static func mutedForeground(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0x92 / 255.0, green: 0x92 / 255.0, blue: 0x92 / 255.0)
            : Color(red: 0x66 / 255.0, green: 0x66 / 255.0, blue: 0x66 / 255.0)
    }

    /// `--card`: `#141414` (dark) / `#F3F3F3` (light)
    static func cardFill(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0x14 / 255.0, green: 0x14 / 255.0, blue: 0x14 / 255.0)
            : Color(red: 0xF3 / 255.0, green: 0xF3 / 255.0, blue: 0xF3 / 255.0)
    }

    /// `--muted` / `--surface-raised`: `#191919` (dark) / `#ECECEC` (light)
    static func mutedFill(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0x19 / 255.0, green: 0x19 / 255.0, blue: 0x19 / 255.0)
            : Color(red: 0xEC / 255.0, green: 0xEC / 255.0, blue: 0xEC / 255.0)
    }

    /// `--secondary` / `--accent`: `#262626` (dark) / `#E4E4E4` (light)
    static func secondaryFill(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0x26 / 255.0, green: 0x26 / 255.0, blue: 0x26 / 255.0)
            : Color(red: 0xE4 / 255.0, green: 0xE4 / 255.0, blue: 0xE4 / 255.0)
    }

    /// `--primary`: `#FFFFFF` (dark) / `oklch(0.205 0 0)` ≈ `#171717` (light)
    static func primaryControlBackground(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color.white
            : Color(red: 0x17 / 255.0, green: 0x17 / 255.0, blue: 0x17 / 255.0)
    }

    /// `--primary-foreground`: `#000000` (dark) / `oklch(0.985 0 0)` ≈ `#FAFAFA` (light)
    static func primaryControlForeground(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color.black
            : Color(red: 0xFA / 255.0, green: 0xFA / 255.0, blue: 0xFA / 255.0)
    }

    static func primaryControlHighlight(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.52) : Color.white.opacity(0.34)
    }

    /// `--border`: `rgb(255 255 255 / 10%)` (dark) / `rgb(0 0 0 / 10%)` (light)
    static func border(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.10) : Color.black.opacity(0.10)
    }

    /// `--input`: `rgb(255 255 255 / 12%)` (dark) / `rgb(0 0 0 / 12%)` (light)
    static func inputBorder(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.white.opacity(0.12) : Color.black.opacity(0.12)
    }

    /// `--border-strong`: `#303030` (dark) / `#D0D0D0` (light) — used by Web v3 `CHIP` capsules
    static func borderStrong(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0x30 / 255.0, green: 0x30 / 255.0, blue: 0x30 / 255.0)
            : Color(red: 0xD0 / 255.0, green: 0xD0 / 255.0, blue: 0xD0 / 255.0)
    }

    static func secondaryControlStroke(_ scheme: ColorScheme) -> Color {
        borderStrong(scheme)
    }

    static func glassScrim(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.black.opacity(0.55) : Color.black.opacity(0.42)
    }

    static func controlShadow(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color.clear : Color.black.opacity(0.06)
    }

    static func groupedFill(_ scheme: ColorScheme) -> Color {
        cardFill(scheme)
    }

    /// `--sidebar-accent`: `#191919` (dark) / `oklch(0.92 0 0)` ≈ `#E6E6E6` (light)
    static func sidebarSelectionFill(_ scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0x19 / 255.0, green: 0x19 / 255.0, blue: 0x19 / 255.0)
            : Color(red: 0xE6 / 255.0, green: 0xE6 / 255.0, blue: 0xE6 / 255.0)
    }

    /// `--sidebar-border`: `rgb(255 255 255 / 10%)` (dark) / `oklch(0.922 0 0)` ≈ `rgb(0 0 0 / 10%)` (light)
    static func sidebarBorder(_ scheme: ColorScheme) -> Color {
        border(scheme)
    }

    /// Unified monochrome ON track tint for native `Toggle` switches, staying 1:1 aligned with
    /// Web `Switch` and Android `AASwitch` (foreground-colored track: white in dark / black in light,
    /// paired with background-colored thumb via `UISwitch.appearance()`).
    static let toggleTint = Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? .white : .black })

    /// Semantic positive / connected / update-available accent color (`#199E70`).
    static let statusPositive = Color(red: 0x19 / 255.0, green: 0x9E / 255.0, blue: 0x70 / 255.0)
}

extension View {
    /// Applies the unified monochrome `AppTheme.toggleTint` to a `Toggle`, eliminating scattered
    /// per-view `UIColor` closures while keeping 1:1 parity with Web `Switch` and Android `AASwitch`.
    func appToggleTint() -> some View {
        tint(AppTheme.toggleTint)
    }
}
