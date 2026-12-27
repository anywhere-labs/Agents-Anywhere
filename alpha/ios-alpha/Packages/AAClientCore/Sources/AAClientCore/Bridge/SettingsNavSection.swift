// Pure Swift mapping for `aa://settings/<section>` deep links on iOS.
// Rejects `"providers"` and `"models"` (App Store Guideline 3.1.1 compliance) while preserving
// `"syncPin"` and all other native Settings sections.

import Foundation

public enum IOSSettingsNavSection: String, Sendable, Hashable, CaseIterable {
    case account
    case drive
    case apps
    case syncPin
    case general
    case notifications
    case encryption
    case telemetry
    case about

    /// Maps an `aa://settings/<section>` wire section name into the corresponding iOS native Settings section.
    /// Model Gateway sections (`providers`, `models`) are intentionally unsupported on iOS and return `nil`.
    public static func resolve(_ raw: String?, isSignedIn: Bool) -> IOSSettingsNavSection? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !clean.isEmpty
        else {
            return nil
        }
        switch clean {
        case "account":
            return isSignedIn ? .account : nil
        case "providers", "models", "new-custom", "edit":
            return nil
        case "cloudservices", "cloud-services", "drive", "previews":
            return isSignedIn ? .drive : nil
        case "apps", "mcp":
            return isSignedIn ? .apps : nil
        case "syncpin", "sync-pin", "pin":
            return isSignedIn ? .syncPin : nil
        case "general", "appearance", "local":
            return .general
        case "notifications", "alerts", "push":
            return .notifications
        case "advanced", "encryption", "vault":
            return .encryption
        case "telemetry", "improvement", "diagnostics":
            return .telemetry
        case "about", "releases", "changelog":
            return .about
        default:
            return nil
        }
    }
}
