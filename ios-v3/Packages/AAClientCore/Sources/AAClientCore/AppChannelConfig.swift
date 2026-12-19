// Channel-specific runtime identity resolved from `Info.plist` (populated via `Config/Channel.xcconfig`).
// Keeps 100% of Stable/Beta defaults identical when keys are absent (e.g. unit tests) while enabling
// side-by-side Alpha installs with isolated URL scheme, App Group, Bonjour type, and cloud origin.

import Foundation

public struct AppChannelConfig: Sendable, Equatable, Hashable {
    public static let defaultChannel = "release"
    public static let alphaChannel = "alpha"
    public static let defaultURLScheme = "agents-anywhere"
    public static let alphaURLScheme = "agents-anywhere-alpha"
    public static let defaultAppGroupIdentifier = "group.com.agentsanywhere.app"
    public static let defaultCloudServerURL = "https://v3.agents-anywhere.com/api/control"
    public static let defaultCloudOrigin = "https://v3.agents-anywhere.com"
    public static let defaultDisplayName = "Agents Anywhere"
    public static let alphaDisplayName = "Agents Anywhere Alpha"
    public static let defaultLanBonjourServiceType = "_agents-anywhere._tcp"
    public static let alphaLanBonjourServiceType = "_agents-anywhere-alpha._tcp"

    public let channel: String
    public let urlScheme: String
    public let appGroupIdentifier: String
    public let defaultServerURL: String
    public let displayName: String

    public init(
        channel: String = AppChannelConfig.defaultChannel,
        urlScheme: String = AppChannelConfig.defaultURLScheme,
        appGroupIdentifier: String = AppChannelConfig.defaultAppGroupIdentifier,
        defaultServerURL: String = AppChannelConfig.defaultCloudServerURL,
        displayName: String = AppChannelConfig.defaultDisplayName
    ) {
        let normalizedChannel = Self.sanitized(channel) ?? Self.defaultChannel
        let alpha = normalizedChannel.lowercased() == Self.alphaChannel
        self.channel = normalizedChannel
        self.urlScheme = Self.sanitized(urlScheme)?.lowercased()
            ?? (alpha ? Self.alphaURLScheme : Self.defaultURLScheme)
        self.appGroupIdentifier = Self.sanitized(appGroupIdentifier)
            ?? Self.defaultAppGroupIdentifier
        self.defaultServerURL = Self.sanitized(defaultServerURL)
            ?? Self.defaultCloudServerURL
        self.displayName = Self.sanitized(displayName)
            ?? (alpha ? Self.alphaDisplayName : Self.defaultDisplayName)
    }

    public static let stable = AppChannelConfig()

    public static let current: AppChannelConfig = AppChannelConfig.from(bundle: .main)

    public var isAlpha: Bool {
        channel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == Self.alphaChannel
    }

    /// Cloud web origin derived from `defaultServerURL` (stripping trailing slashes and `/api/control`).
    public var defaultCloudWebOrigin: String {
        Self.deriveWebOrigin(from: defaultServerURL) ?? Self.defaultCloudOrigin
    }

    /// Bonjour service type advertised and browsed by this channel (`_agents-anywhere-alpha._tcp` in Alpha).
    public var lanBonjourServiceType: String {
        isAlpha ? Self.alphaLanBonjourServiceType : Self.defaultLanBonjourServiceType
    }

    /// OIDC custom-scheme callback URI (`<urlScheme>://auth/callback`).
    public var oidcRedirectURI: String {
        "\(urlScheme)://auth/callback"
    }

    /// Custom URL schemes accepted when parsing deep links (active channel + both canonical schemes).
    public var acceptedURLSchemes: Set<String> {
        [urlScheme.lowercased(), Self.defaultURLScheme, Self.alphaURLScheme]
    }

    public func acceptsURLScheme(_ scheme: String?) -> Bool {
        guard let normalized = scheme?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !normalized.isEmpty
        else {
            return false
        }
        return acceptedURLSchemes.contains(normalized)
    }

    public static func from(bundle: Bundle) -> AppChannelConfig {
        from(infoDictionary: bundle.infoDictionary)
    }

    public static func from(infoDictionary: [String: Any]?) -> AppChannelConfig {
        guard let dict = infoDictionary else { return .stable }
        let channel = sanitized(dict["AAAppChannel"] as? String) ?? defaultChannel
        let alpha = channel.lowercased() == alphaChannel
        let urlScheme = sanitized(dict["AAURLScheme"] as? String)?.lowercased()
            ?? (alpha ? alphaURLScheme : defaultURLScheme)
        let appGroupIdentifier = sanitized(dict["AAAppGroupIdentifier"] as? String)
            ?? defaultAppGroupIdentifier
        let defaultServerURL = sanitized(dict["AADefaultServerURL"] as? String)
            ?? defaultCloudServerURL

        let explicitAppName = sanitized(dict["AAAppDisplayName"] as? String)
        let bundleDisplayName = sanitized(dict["CFBundleDisplayName"] as? String)
        let displayName = explicitAppName
            ?? bundleDisplayName
            ?? (alpha ? alphaDisplayName : defaultDisplayName)

        return AppChannelConfig(
            channel: channel,
            urlScheme: urlScheme,
            appGroupIdentifier: appGroupIdentifier,
            defaultServerURL: defaultServerURL,
            displayName: displayName
        )
    }

    public static func deriveWebOrigin(from serverURL: String) -> String? {
        let trimmed = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              var components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host,
              !host.isEmpty
        else {
            return nil
        }
        components.scheme = scheme
        components.query = nil
        components.fragment = nil

        var path = stripTrailingSlashes(components.path)
        let lowered = path.lowercased()
        if lowered == "/api/control" {
            path = ""
        } else if lowered.hasSuffix("/api/control") {
            path = stripTrailingSlashes(String(path.dropLast("/api/control".count)))
        }
        components.path = path
        return components.url?.absoluteString
    }

    private static func sanitized(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("$(") else { return nil }
        return trimmed
    }

    private static func stripTrailingSlashes(_ path: String) -> String {
        var result = path
        while result.hasSuffix("/") {
            result.removeLast()
        }
        return result
    }
}
