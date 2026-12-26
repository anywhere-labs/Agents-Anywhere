import Foundation
import Testing
@testable import AAClientCore

private final class InMemoryAlphaUpdatePreferencesStore: AppUpdatePreferencesStore, @unchecked Sendable {
    private let lock = NSLock()
    private var allowPrerelease: Bool?
    private var ignored: Set<String> = []
    private var lastCheckedAt: Date?

    func loadAllowPrerelease() -> Bool? { lock.withLock { allowPrerelease } }
    func saveAllowPrerelease(_ allow: Bool) { lock.withLock { allowPrerelease = allow } }
    func loadIgnoredVersions() -> Set<String> { lock.withLock { ignored } }
    func saveIgnoredVersions(_ versions: Set<String>) { lock.withLock { ignored = versions } }
    func loadLastCheckedAt() -> Date? { lock.withLock { lastCheckedAt } }
    func saveLastCheckedAt(_ date: Date) { lock.withLock { lastCheckedAt = date } }
}

@Suite("AppChannelConfig (Release vs Alpha)")
struct AppChannelConfigTests {
    @Test("Stable fallback defaults match Release identity exactly when Info.plist keys are absent")
    func stableDefaultsWhenKeysMissing() {
        let cfg = AppChannelConfig.from(infoDictionary: [:])
        #expect(cfg.channel == "release")
        #expect(cfg.isAlpha == false)
        #expect(cfg.urlScheme == "agents-anywhere")
        #expect(cfg.appGroupIdentifier == "group.com.agentsanywhere.app")
        #expect(cfg.defaultServerURL == "https://v3.agents-anywhere.com/api/control")
        #expect(cfg.defaultCloudWebOrigin == "https://v3.agents-anywhere.com")
        #expect(cfg.displayName == "Agents Anywhere")
        #expect(cfg.lanBonjourServiceType == "_agents-anywhere._tcp")
        #expect(cfg.oidcRedirectURI == "agents-anywhere://auth/callback")

        // Unexpanded Xcode variable placeholders must safely fall back to Stable defaults.
        let unexpanded = AppChannelConfig.from(infoDictionary: [
            "AAAppChannel": "$(AA_APP_CHANNEL)",
            "AAURLScheme": "$(AA_URL_SCHEME)",
            "AAAppGroupIdentifier": "$(AA_APP_GROUP_ID)",
            "AADefaultServerURL": "$(AA_DEFAULT_SERVER_URL)",
            "CFBundleDisplayName": "$(AA_APP_DISPLAY_NAME)",
        ])
        #expect(unexpanded == .stable)
    }

    @Test("Alpha Info.plist keys derive isolated Alpha identity, Bonjour service, OIDC redirect, and cloud origin")
    func alphaInfoPlistDerivation() {
        let alpha = AppChannelConfig.from(infoDictionary: [
            "AAAppChannel": "alpha",
            "AAURLScheme": "agents-anywhere-alpha",
            "AAAppGroupIdentifier": "group.com.agentsanywhere.app.alpha",
            "AADefaultServerURL": "https://alpha.agents-anywhere.com/api/control",
            "CFBundleDisplayName": "Agents Anywhere Alpha",
        ])

        #expect(alpha.isAlpha == true)
        #expect(alpha.channel == "alpha")
        #expect(alpha.urlScheme == "agents-anywhere-alpha")
        #expect(alpha.appGroupIdentifier == "group.com.agentsanywhere.app.alpha")
        #expect(alpha.defaultServerURL == "https://alpha.agents-anywhere.com/api/control")
        #expect(alpha.defaultCloudWebOrigin == "https://alpha.agents-anywhere.com")
        #expect(alpha.displayName == "Agents Anywhere Alpha")
        #expect(alpha.lanBonjourServiceType == "_agents-anywhere-alpha._tcp")
        #expect(alpha.oidcRedirectURI == "agents-anywhere-alpha://auth/callback")

        // Extension Info.plist with explicit AAAppDisplayName wins over extension CFBundleDisplayName.
        let notifExt = AppChannelConfig.from(infoDictionary: [
            "AAAppChannel": "alpha",
            "AAURLScheme": "agents-anywhere-alpha",
            "AAAppGroupIdentifier": "group.com.agentsanywhere.app.alpha",
            "AAAppDisplayName": "Agents Anywhere Alpha",
            "CFBundleDisplayName": "Agents Anywhere Alpha Notifications",
        ])
        #expect(notifExt.displayName == "Agents Anywhere Alpha")
    }

    @Test("URL scheme parsing accepts Stable and Alpha custom schemes while rejecting unknown schemes")
    func urlSchemeParsingForShareAndLiveActivity() {
        let alphaCfg = AppChannelConfig(
            channel: "alpha",
            urlScheme: "agents-anywhere-alpha",
            appGroupIdentifier: "group.com.agentsanywhere.app.alpha",
            defaultServerURL: "https://alpha.agents-anywhere.com/api/control",
            displayName: "Agents Anywhere Alpha"
        )

        // Share invite links
        let stableShare = URL(string: "agents-anywhere://share/accept?token=tok_stable_1")!
        let alphaShare = URL(string: "agents-anywhere-alpha://share/accept?token=tok_alpha_2")!
        let alphaHashShare = URL(string: "agents-anywhere-alpha://share/accept#token=tok_alpha_hash")!
        let foreignShare = URL(string: "evil-app://share/accept?token=tok_bad")!

        #expect(ShareInviteDeepLink.parse(stableShare)?.token == "tok_stable_1")
        #expect(ShareInviteDeepLink.parse(alphaShare)?.token == "tok_alpha_2")
        #expect(ShareInviteDeepLink.parse(alphaHashShare, channelConfig: alphaCfg)?.token == "tok_alpha_hash")
        #expect(ShareInviteDeepLink.parseRawInput("agents-anywhere-alpha://share/accept?token=tok_raw_3")?.token == "tok_raw_3")
        #expect(ShareInviteDeepLink.parse(foreignShare) == nil)

        // LiveActivity deep links built with Alpha scheme round-trip cleanly
        let alphaSessionURL = LiveActivityDeepLink.url(
            deviceID: "dev-alpha",
            sessionID: "sess-1",
            encrypted: false,
            scheme: alphaCfg.urlScheme
        )
        #expect(alphaSessionURL?.scheme == "agents-anywhere-alpha")
        #expect(
            LiveActivityDeepLink.parse(alphaSessionURL!, channelConfig: alphaCfg)
                == .session(deviceID: "dev-alpha", sessionID: "sess-1")
        )
        // Cross-accepted by default parser as well
        #expect(
            LiveActivityDeepLink.parse(alphaSessionURL!)
                == .session(deviceID: "dev-alpha", sessionID: "sess-1")
        )

        let alphaEncURL = LiveActivityDeepLink.url(
            deviceID: "dev-enc",
            sessionID: "secret",
            encrypted: true,
            scheme: alphaCfg.urlScheme
        )
        #expect(alphaEncURL?.absoluteString == "agents-anywhere-alpha://device?device_id=dev-enc")
        #expect(LiveActivityDeepLink.parse(alphaEncURL!, channelConfig: alphaCfg) == .device(deviceID: "dev-enc"))

        let bogusURL = URL(string: "https://example.com/session?device_id=d1&session_id=s1")!
        #expect(LiveActivityDeepLink.parse(bogusURL, channelConfig: alphaCfg) == nil)
    }

    @Test("HelpURLResolver derives Help Center URLs from Alpha default cloud origin when signed out")
    func helpURLResolutionForAlphaOrigin() {
        let alpha = AppChannelConfig(
            channel: "alpha",
            urlScheme: "agents-anywhere-alpha",
            appGroupIdentifier: "group.com.agentsanywhere.app.alpha",
            defaultServerURL: "https://alpha.agents-anywhere.com/api/control",
            displayName: "Agents Anywhere Alpha"
        )

        #expect(
            HelpURLResolver.resolveHelpURL(
                webOrigin: nil,
                serverURL: nil,
                defaultCloudOrigin: alpha.defaultCloudWebOrigin
            ).absoluteString == "https://alpha.agents-anywhere.com/help"
        )
        #expect(
            HelpURLResolver.resolveHelpURL(
                webOrigin: nil,
                serverURL: "https://alpha.agents-anywhere.com/api/control",
                path: "/help/e2ee",
                defaultCloudOrigin: alpha.defaultCloudWebOrigin
            ).absoluteString == "https://alpha.agents-anywhere.com/help/e2ee"
        )
        #expect(
            AppChannelConfig.deriveWebOrigin(from: "https://alpha.example.com/sub/api/control/")
                == "https://alpha.example.com/sub"
        )
    }

    @Test("AppUpdateChecker in Alpha mode strictly filters to -alpha.* releases and suppresses Beta/Stable cross-prompts")
    func alphaUpdateFilteringSuppressesBetaAndStable() async {
        let feedXML = """
        <?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <id>tag:github.com,2008:Repository/1/v3.0.0</id>
            <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0"/>
            <title>Agents Anywhere v3.0.0</title>
            <updated>2026-12-19T12:00:00Z</updated>
            <content type="html">&lt;p&gt;Stable release&lt;/p&gt;</content>
          </entry>
          <entry>
            <id>tag:github.com,2008:Repository/1/v3.0.0-beta.12</id>
            <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.12"/>
            <title>Agents Anywhere v3.0.0-beta.12</title>
            <updated>2026-12-18T12:00:00Z</updated>
            <content type="html">&lt;p&gt;Beta release&lt;/p&gt;</content>
          </entry>
          <entry>
            <id>tag:github.com,2008:Repository/1/v3.0.0-alpha.4</id>
            <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-alpha.4"/>
            <title>Agents Anywhere Alpha v3.0.0-alpha.4</title>
            <updated>2026-12-17T12:00:00Z</updated>
            <content type="html">&lt;p&gt;Alpha release 4&lt;/p&gt;</content>
          </entry>
          <entry>
            <id>tag:github.com,2008:Repository/1/v3.0.0-alpha.2</id>
            <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-alpha.2"/>
            <title>Agents Anywhere Alpha v3.0.0-alpha.2</title>
            <updated>2026-12-16T12:00:00Z</updated>
            <content type="html">&lt;p&gt;Alpha release 2&lt;/p&gt;</content>
          </entry>
        </feed>
        """
        let feedData = Data(feedXML.utf8)

        // Running 3.0.0-alpha.2 -> must select 3.0.0-alpha.4, NOT 3.0.0-beta.12 or 3.0.0.
        let alphaBehind = AppUpdateChecker(
            ownerScope: Scope.root("test-channel-alpha-behind"),
            currentVersion: "3.0.0-alpha.2",
            preferences: InMemoryAlphaUpdatePreferencesStore(),
            alphaOnly: true,
            clock: FakeClockService(),
            fetchAtom: { _ in feedData }
        )
        let behindState = await alphaBehind.check(manual: true)
        #expect(behindState.status == .available)
        #expect(behindState.latestRelease?.version == "3.0.0-alpha.4")

        // Running 3.0.0-alpha.4 -> must report upToDate even though 3.0.0-beta.12 and 3.0.0 exist.
        let alphaLatest = AppUpdateChecker(
            ownerScope: Scope.root("test-channel-alpha-latest"),
            currentVersion: "3.0.0-alpha.4",
            preferences: InMemoryAlphaUpdatePreferencesStore(),
            alphaOnly: true,
            clock: FakeClockService(),
            fetchAtom: { _ in feedData }
        )
        let latestState = await alphaLatest.check(manual: true)
        #expect(latestState.status == .upToDate)
        #expect(latestState.latestRelease == nil)

        // Non-alpha build (Release/Beta) continues to pick highest eligible release (v3.0.0).
        let betaBuild = AppUpdateChecker(
            ownerScope: Scope.root("test-channel-beta"),
            currentVersion: "3.0.0-beta.11",
            preferences: InMemoryAlphaUpdatePreferencesStore(),
            alphaOnly: false,
            clock: FakeClockService(),
            fetchAtom: { _ in feedData }
        )
        let betaState = await betaBuild.check(manual: true)
        #expect(betaState.status == .available)
        #expect(betaState.latestRelease?.version == "3.0.0")
    }
}
