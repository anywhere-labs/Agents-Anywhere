import Foundation
import Testing
@testable import AAClientCore

private final class InMemoryUpdatePreferencesStore: AppUpdatePreferencesStore, @unchecked Sendable {
    private let lock = NSLock()
    private var allowPrerelease: Bool?
    private var ignored: Set<String> = []
    private var lastCheckedAt: Date?

    init(allowPrerelease: Bool? = nil, ignored: Set<String> = [], lastCheckedAt: Date? = nil) {
        self.allowPrerelease = allowPrerelease
        self.ignored = ignored
        self.lastCheckedAt = lastCheckedAt
    }

    func loadAllowPrerelease() -> Bool? {
        lock.withLock { allowPrerelease }
    }

    func saveAllowPrerelease(_ allow: Bool) {
        lock.withLock { allowPrerelease = allow }
    }

    func loadIgnoredVersions() -> Set<String> {
        lock.withLock { ignored }
    }

    func saveIgnoredVersions(_ versions: Set<String>) {
        lock.withLock { ignored = versions }
    }

    func loadLastCheckedAt() -> Date? {
        lock.withLock { lastCheckedAt }
    }

    func saveLastCheckedAt(_ date: Date) {
        lock.withLock { lastCheckedAt = date }
    }
}

private final class MutableClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(_ initial: Date) {
        self.current = initial
    }

    func now() -> Date {
        lock.withLock { current }
    }

    func advance(by seconds: TimeInterval) {
        lock.withLock { current = current.addingTimeInterval(seconds) }
    }
}

private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0

    func increment() -> Int {
        lock.withLock {
            value += 1
            return value
        }
    }

    var count: Int {
        lock.withLock { value }
    }
}

@Suite("AppUpdateChecker, SemVer & GitHub Releases Atom")
struct AppUpdateTests {
    @Test("UpdateVersion orders alpha < beta < rc < stable and handles numeric prerelease segments")
    func semverAndPrereleaseOrdering() {
        let ordered = [
            "2.2.0",
            "3.0.0-dev.1",
            "3.0.0-alpha.1",
            "3.0.0-alpha.2",
            "3.0.0-alpha.10",
            "3.0.0-beta.1",
            "3.0.0-beta.2",
            "3.0.0-beta.7",
            "3.0.0-beta.10",
            "3.0.0-rc.1",
            "3.0.0-rc.2",
            "3.0.0",
            "3.0.1",
            "3.1.0-alpha.1",
            "3.1.0",
        ]

        for i in 0..<ordered.count {
            #expect(UpdateVersion.compare(ordered[i], ordered[i]) == 0)
            for j in (i + 1)..<ordered.count {
                #expect(
                    UpdateVersion.compare(ordered[i], ordered[j]) == -1,
                    "Expected \(ordered[i]) < \(ordered[j])"
                )
                #expect(
                    UpdateVersion.compare(ordered[j], ordered[i]) == 1,
                    "Expected \(ordered[j]) > \(ordered[i])"
                )
            }
        }

        // Optional `v` prefix, build metadata, and compact tags.
        #expect(UpdateVersion.compare("v3.0.0-beta.8", "3.0.0-beta.8+build.99") == 0)
        #expect(UpdateVersion.compare("3.0.0a1", "3.0.0b1") == -1)
        #expect(UpdateVersion.compare("3.0.0b2", "3.0.0rc1") == -1)
        #expect(UpdateVersion.compare("3.0.0rc1", "3.0.0") == -1)

        // Prerelease detection and channel extraction.
        #expect(UpdateVersion.isPrerelease("3.0.0-beta.7") == true)
        #expect(UpdateVersion.isPrerelease("3.0.0-alpha.1") == true)
        #expect(UpdateVersion.isPrerelease("3.0.0-rc.2") == true)
        #expect(UpdateVersion.isPrerelease("3.0.0") == false)
        #expect(UpdateVersion.prereleaseChannel(of: "3.0.0-beta.7") == "beta")
        #expect(UpdateVersion.prereleaseChannel(of: "3.0.0") == nil)

        // Invalid versions rejected cleanly.
        #expect(UpdateVersion.compare("not-a-version", "3.0.0") == nil)
        #expect(UpdateVersion.compare("", "3.0.0") == nil)
        #expect(UpdateVersion.compare("3.0..1", "3.0.1") == nil)
    }

    @Test("GitHubReleasesAtomParser extracts entries and strips all raw HTML into readable Markdown and blocks")
    func atomParsingAndHTMLSanitization() throws {
        let xml = """
        <?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <title>Release notes from Agents-Anywhere</title>
          <entry>
            <id>tag:github.com,2008:Repository/1246211773/v3.0.0-beta.8</id>
            <updated>2026-12-15T08:30:00Z</updated>
            <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.8"/>
            <title>Agents Anywhere v3.0.0-beta.8</title>
            <content type="html">&lt;h2&gt;What&#39;s Changed&lt;/h2&gt;
        &lt;p&gt;Includes &lt;code&gt;latest*.yml&lt;/code&gt; &amp;amp; fixes &lt;code&gt;&amp;lt;div&amp;gt;&lt;/code&gt; escaping.&lt;/p&gt;
        &lt;ul&gt;
        &lt;li&gt;&lt;strong&gt;iOS v3 更新检测&lt;/strong&gt;：支持 &lt;a class=&quot;issue-link&quot; data-url=&quot;https://github.com/org/repo/issues/1090&quot; href=&quot;https://github.com/org/repo/pull/1090&quot;&gt;#1090&lt;/a&gt; by &lt;a href=&quot;https://github.com/t4wefan&quot;&gt;@t4wefan&lt;/a&gt;&lt;/li&gt;
        &lt;li&gt;CLI install:
        &lt;div class=&quot;highlight&quot; data-snippet-clipboard-copy-content=&quot;line1
        line2&quot;&gt;&lt;pre&gt;npm install -g @agents-anywhere/connector@beta&lt;/pre&gt;&lt;/div&gt;
        &lt;/li&gt;
        &lt;/ul&gt;
        &lt;script&gt;alert('xss')&lt;/script&gt;
        &lt;!-- internal comment --&gt;</content>
          </entry>
          <entry>
            <id>tag:github.com,2008:Repository/1246211773/non-semver-nightly</id>
            <updated>2026-12-14T00:00:00Z</updated>
            <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/nightly"/>
            <title>Nightly</title>
            <content type="html">&lt;p&gt;Ignored tag&lt;/p&gt;</content>
          </entry>
          <entry>
            <id>tag:github.com,2008:Repository/1246211773/v3.0.0-beta.7</id>
            <updated>2026-12-14T06:44:51Z</updated>
            <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.7"/>
            <title>Agents Anywhere v3.0.0-beta.7</title>
            <content type="html">&lt;p&gt;No content.&lt;/p&gt;</content>
          </entry>
        </feed>
        """

        let entries = GitHubReleasesAtomParser.parse(xml: xml)
        #expect(entries.count == 2)

        let newest = try #require(entries.first)
        #expect(newest.tag == "v3.0.0-beta.8")
        #expect(newest.version == "3.0.0-beta.8")
        #expect(newest.htmlURL.absoluteString == "https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.8")
        #expect(newest.releaseDate == "2026-12-15T08:30:00Z")

        let notes = try #require(newest.releaseNotes)
        #expect(notes.contains("## What's Changed"))
        #expect(notes.contains("`latest*.yml` & fixes `<div>` escaping."))
        #expect(notes.contains("**iOS v3 更新检测**：支持 #1090 by @t4wefan"))
        #expect(notes.contains("npm install -g @agents-anywhere/connector@beta"))

        // Strict zero-raw-HTML guarantee: no structural tags, attributes, scripts, or comments leak.
        #expect(!notes.contains("<h2>"))
        #expect(!notes.contains("<p>"))
        #expect(!notes.contains("<ul>"))
        #expect(!notes.contains("<li>"))
        #expect(!notes.contains("<strong>"))
        #expect(!notes.contains("<a "))
        #expect(!notes.contains("<pre>"))
        #expect(!notes.contains("data-snippet"))
        #expect(!notes.contains("alert('xss')"))
        #expect(!notes.contains("internal comment"))

        #expect(newest.releaseNoteBlocks.contains(.heading(level: 2, text: "What's Changed")))
        #expect(newest.releaseNoteBlocks.contains(.codeBlock("npm install -g @agents-anywhere/connector@beta")))

        // GitHub's empty-body placeholder `"No content."` becomes nil.
        #expect(entries[1].releaseNotes == nil)
        #expect(entries[1].releaseNoteBlocks.isEmpty)
    }

    @Test("ReleaseNotesHTMLCleaner handles plain Markdown fallback and HTML entities cleanly")
    func releaseNotesPlainMarkdownAndEntities() {
        let html = "<h3>Highlights</h3><p>Faster&nbsp;sync &mdash; 100&#x25; native &amp; &quot;calm&quot;.</p>"
        let cleaned = ReleaseNotesHTMLCleaner.clean(html)
        #expect(cleaned.blocks == [
            .heading(level: 3, text: "Highlights"),
            .paragraph("Faster sync — 100% native & \"calm\"."),
        ])

        let md = """
        ## Summary
        - Fix sidebar flicker
        - Polish update sheet

        ```
        swift test
        ```
        """
        let mdCleaned = ReleaseNotesHTMLCleaner.clean(md)
        #expect(mdCleaned.blocks == [
            .heading(level: 2, text: "Summary"),
            .bullet("Fix sidebar flicker"),
            .bullet("Polish update sheet"),
            .codeBlock("swift test"),
        ])
    }

    @Test("AppUpdateChecker defaults prerelease channel from current version and respects toggle")
    func prereleaseChannelDefaultsAndToggle() async {
        let atomData = Data("""
        <?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
          <entry>
            <updated>2026-12-15T10:00:00Z</updated>
            <link rel="alternate" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.8"/>
            <title>v3.0.0-beta.8</title>
            <content type="html">&lt;p&gt;Beta improvements&lt;/p&gt;</content>
          </entry>
          <entry>
            <updated>2026-11-14T10:00:00Z</updated>
            <link rel="alternate" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v2.2.0"/>
            <title>v2.2.0</title>
            <content type="html">&lt;p&gt;Stable release&lt;/p&gt;</content>
          </entry>
        </feed>
        """.utf8)

        // Beta build defaults allowPrerelease = true and finds beta.8.
        let betaPrefs = InMemoryUpdatePreferencesStore()
        let betaChecker = AppUpdateChecker(
            ownerScope: Scope.root("test-update-beta"),
            currentVersion: "3.0.0-beta.7",
            preferences: betaPrefs,
            clock: FakeClockService(),
            fetchAtom: { _ in atomData }
        )
        #expect(await betaChecker.currentState().allowPrerelease == true)
        let betaResult = await betaChecker.check(manual: false)
        #expect(betaResult.status == .available)
        #expect(betaResult.latestRelease?.version == "3.0.0-beta.8")
        #expect(betaResult.hasUnignoredUpdate == true)

        // Turning off prerelease immediately re-evaluates to upToDate (v2.2.0 < 3.0.0-beta.7).
        let afterDisable = await betaChecker.setAllowPrerelease(false)
        #expect(afterDisable.allowPrerelease == false)
        #expect(afterDisable.status == .upToDate)
        #expect(afterDisable.hasUnignoredUpdate == false)
        #expect(betaPrefs.loadAllowPrerelease() == false)

        // Stable build defaults allowPrerelease = false and ignores beta.8 until opted in.
        let stablePrefs = InMemoryUpdatePreferencesStore()
        let stableChecker = AppUpdateChecker(
            ownerScope: Scope.root("test-update-stable"),
            currentVersion: "2.2.0",
            preferences: stablePrefs,
            clock: FakeClockService(),
            fetchAtom: { _ in atomData }
        )
        #expect(await stableChecker.currentState().allowPrerelease == false)
        let stableResult = await stableChecker.check(manual: false)
        #expect(stableResult.status == .upToDate)
        let afterEnable = await stableChecker.setAllowPrerelease(true)
        #expect(afterEnable.status == .available)
        #expect(afterEnable.latestRelease?.version == "3.0.0-beta.8")
    }

    @Test("AppUpdateChecker ignores skipped version on silent checks, resurfaces newer versions & manual checks")
    func ignoreVersionAndManualOverride() async {
        let prefs = InMemoryUpdatePreferencesStore()
        let feedBox = MutableFeedBox(atomXML(tags: ["v3.0.0-beta.8"]))

        let checker = AppUpdateChecker(
            ownerScope: Scope.root("test-update-ignore"),
            currentVersion: "3.0.0-beta.7",
            preferences: prefs,
            clock: FakeClockService(),
            fetchAtom: { _ in feedBox.data }
        )

        let first = await checker.check(manual: false)
        #expect(first.hasUnignoredUpdate == true)

        // Ignore beta.8 -> badge disappears immediately and persists.
        let ignored = await checker.ignoreVersion("v3.0.0-beta.8")
        #expect(ignored.isIgnored == true)
        #expect(ignored.hasUnignoredUpdate == false)
        #expect(prefs.loadIgnoredVersions().contains("3.0.0-beta.8"))

        // Silent re-check keeps beta.8 ignored.
        let silentRecheck = await checker.check(manual: false)
        #expect(silentRecheck.status == .available)
        #expect(silentRecheck.isIgnored == true)
        #expect(silentRecheck.hasUnignoredUpdate == false)

        // Publishing beta.9 automatically surfaces as unignored even though beta.8 was skipped.
        feedBox.set(atomXML(tags: ["v3.0.0-beta.9", "v3.0.0-beta.8"]))
        let newer = await checker.check(manual: false)
        #expect(newer.latestRelease?.version == "3.0.0-beta.9")
        #expect(newer.isIgnored == false)
        #expect(newer.hasUnignoredUpdate == true)

        // Ignore beta.9, then verify manual check re-surfaces it explicitly.
        _ = await checker.ignoreVersion("3.0.0-beta.9")
        #expect(await checker.currentState().hasUnignoredUpdate == false)
        let manual = await checker.check(manual: true)
        #expect(manual.status == .available)
        #expect(manual.isIgnored == false)
        #expect(manual.hasUnignoredUpdate == true)
    }

    @Test("AppUpdateChecker tracks 4-hour periodic wall clock, deduplicates in-flight checks, and guards silent errors")
    func periodicClockDedupAndSilentErrorPreservation() async {
        let clock = MutableClock(Date(timeIntervalSince1970: 1_700_000_000))
        let prefs = InMemoryUpdatePreferencesStore()
        let fetches = AtomicCounter()
        let shouldFail = MutableFlag(false)
        let feedData = atomXML(tags: ["v3.0.0-beta.8"])

        let checker = AppUpdateChecker(
            ownerScope: Scope.root("test-update-periodic"),
            currentVersion: "3.0.0-beta.7",
            preferences: prefs,
            periodicInterval: 4 * 3600,
            now: { clock.now() },
            fetchAtom: { _ in
                _ = fetches.increment()
                try? await Task.sleep(for: .milliseconds(40))
                if shouldFail.value {
                    throw URLError(.notConnectedToInternet)
                }
                return feedData
            }
        )

        #expect(await checker.isPeriodicCheckDue() == true)

        // Concurrent checks share a single network fetch.
        async let c1 = checker.check(manual: false)
        async let c2 = checker.check(manual: false)
        let (r1, r2) = await (c1, c2)
        #expect(fetches.count == 1)
        #expect(r1.latestRelease?.version == "3.0.0-beta.8")
        #expect(r2.latestRelease?.version == "3.0.0-beta.8")
        #expect(await checker.isPeriodicCheckDue() == false)

        // Advance 3h59m -> still not due; advance +2m -> due.
        clock.advance(by: 4 * 3600 - 60)
        #expect(await checker.isPeriodicCheckDue() == false)
        #expect(await checker.secondsUntilNextPeriodicCheck() == 60)
        clock.advance(by: 120)
        #expect(await checker.isPeriodicCheckDue() == true)

        // Silent background failure must not wipe out an already-discovered update.
        shouldFail.value = true
        let silentFail = await checker.check(manual: false)
        #expect(silentFail.status == .available)
        #expect(silentFail.hasUnignoredUpdate == true)

        // Manual check failure surfaces `.error` honestly.
        let manualFail = await checker.check(manual: true)
        #expect(manualFail.status == .error)
        #expect(manualFail.errorMessage != nil)
    }

    @Test("AppInstallChannel and AppUpdateOpenPlan enforce Apple-compliant destinations")
    func installChannelAndOpenPlan() {
        #expect(
            AppInstallChannel.detect(receiptLastPathComponent: "sandboxReceipt", receiptExistsOnDisk: true, isSimulator: false)
                == .testFlight
        )
        #expect(
            AppInstallChannel.detect(receiptLastPathComponent: "sandboxReceipt", receiptExistsOnDisk: false, isSimulator: false)
                == .direct
        )
        #expect(
            AppInstallChannel.detect(receiptLastPathComponent: "receipt", receiptExistsOnDisk: true, isSimulator: false)
                == .appStore
        )
        #expect(
            AppInstallChannel.detect(receiptLastPathComponent: "sandboxReceipt", receiptExistsOnDisk: true, isSimulator: true)
                == .direct
        )
        #expect(AppInstallChannel.fromStoreKitEnvironment("Sandbox") == .testFlight)
        #expect(AppInstallChannel.fromStoreKitEnvironment("Production") == .appStore)
        #expect(AppInstallChannel.fromStoreKitEnvironment("Xcode") == .direct)

        let release = GitHubReleaseEntry(
            tag: "v3.0.0-beta.8",
            version: "3.0.0-beta.8",
            title: "Agents Anywhere v3.0.0-beta.8",
            htmlURL: URL(string: "https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.8")!,
            releaseDate: nil,
            releaseNotes: nil,
            releaseNoteBlocks: []
        )

        let tfPlan = AppUpdateOpenPlan.resolve(for: release, channel: .testFlight)
        #expect(tfPlan.primaryURL.absoluteString == "itms-beta://")
        #expect(tfPlan.fallbackURL == release.htmlURL)

        let storeURL = URL(string: "https://apps.apple.com/app/id6787125178")!
        let storePlan = AppUpdateOpenPlan.resolve(for: release, channel: .appStore, appStoreURL: storeURL)
        #expect(storePlan.primaryURL == storeURL)
        #expect(storePlan.fallbackURL == release.htmlURL)

        let storeFallbackPlan = AppUpdateOpenPlan.resolve(for: release, channel: .appStore, appStoreURL: nil)
        #expect(storeFallbackPlan.primaryURL == release.htmlURL)
        #expect(storeFallbackPlan.fallbackURL == nil)

        let directPlan = AppUpdateOpenPlan.resolve(for: release, channel: .direct)
        #expect(directPlan.primaryURL == release.htmlURL)
        #expect(directPlan.fallbackURL == nil)
    }

    @Test("Disabling allowPrerelease while a background check is in flight is NOT undone when the background check fails (P2-12)")
    func disableAllowPrereleaseDuringFailingBackgroundCheck() async {
        // Case A: Beta build running 3.0.0-beta.11 with beta.12 shown; no newer stable release exists.
        do {
            let prefs = InMemoryUpdatePreferencesStore(allowPrerelease: true)
            let gate = AsyncFetchGate()
            let callIndex = AtomicCounter()
            let initialFeed = atomXML(tags: ["v3.0.0-beta.12", "v2.2.0"])

            let checker = AppUpdateChecker(
                ownerScope: Scope.root("test-update-p2-12a"),
                currentVersion: "3.0.0-beta.11",
                preferences: prefs,
                clock: FakeClockService(),
                fetchAtom: { _ in
                    let n = callIndex.increment()
                    if n == 1 {
                        return initialFeed
                    }
                    return try await gate.wait()
                }
            )

            let first = await checker.check(manual: false)
            #expect(first.status == .available)
            #expect(first.latestRelease?.version == "3.0.0-beta.12")
            #expect(first.hasUnignoredUpdate == true)

            // Start a background check and pause until it is genuinely in flight inside `fetchAtom`.
            let bgTask = Task { await checker.check(manual: false) }
            await gate.waitUntilEntered()

            // While background check is in flight, user turns OFF `allowPrerelease`.
            let afterToggle = await checker.setAllowPrerelease(false)
            #expect(afterToggle.allowPrerelease == false)
            #expect(afterToggle.status == .upToDate)
            #expect(afterToggle.latestRelease == nil)
            #expect(afterToggle.hasUnignoredUpdate == false)

            // Now fail/timeout the background network request.
            await gate.fail(URLError(.timedOut))
            let finalState = await bgTask.value

            #expect(finalState.allowPrerelease == false)
            #expect(finalState.status == .upToDate)
            #expect(finalState.latestRelease == nil)
            #expect(finalState.hasUnignoredUpdate == false)
            #expect(await checker.currentState() == finalState)
        }

        // Case B: Stable build running 2.2.0 with cached [v3.0.0-beta.12, v2.3.0]; disabling prerelease
        // mid-flight must keep the eligible stable v2.3.0 and NEVER restore v3.0.0-beta.12 on failure.
        do {
            let prefs = InMemoryUpdatePreferencesStore(allowPrerelease: true)
            let gate = AsyncFetchGate()
            let callIndex = AtomicCounter()
            let feed = atomXML(tags: ["v3.0.0-beta.12", "v2.3.0"])

            let checker = AppUpdateChecker(
                ownerScope: Scope.root("test-update-p2-12b"),
                currentVersion: "2.2.0",
                preferences: prefs,
                clock: FakeClockService(),
                fetchAtom: { _ in
                    if callIndex.increment() == 1 { return feed }
                    return try await gate.wait()
                }
            )

            let first = await checker.check(manual: false)
            #expect(first.latestRelease?.version == "3.0.0-beta.12")

            let bgTask = Task { await checker.check(manual: false) }
            await gate.waitUntilEntered()

            let afterToggle = await checker.setAllowPrerelease(false)
            #expect(afterToggle.status == .available)
            #expect(afterToggle.latestRelease?.version == "2.3.0")

            await gate.fail(URLError(.notConnectedToInternet))
            let finalState = await bgTask.value

            #expect(finalState.allowPrerelease == false)
            #expect(finalState.status == .available)
            #expect(finalState.latestRelease?.version == "2.3.0")
            #expect(finalState.hasUnignoredUpdate == true)
        }
    }

    @Test("Ignoring beta.12 while a background check is in flight is NOT undone when the background check fails (P2-12)")
    func ignoreVersionDuringFailingBackgroundCheck() async {
        let prefs = InMemoryUpdatePreferencesStore(allowPrerelease: true)
        let gate = AsyncFetchGate()
        let callIndex = AtomicCounter()
        let feed = atomXML(tags: ["v3.0.0-beta.12"])

        let checker = AppUpdateChecker(
            ownerScope: Scope.root("test-update-p2-12-ignore"),
            currentVersion: "3.0.0-beta.11",
            preferences: prefs,
            clock: FakeClockService(),
            fetchAtom: { _ in
                if callIndex.increment() == 1 { return feed }
                return try await gate.wait()
            }
        )

        let first = await checker.check(manual: false)
        #expect(first.status == .available)
        #expect(first.latestRelease?.version == "3.0.0-beta.12")
        #expect(first.isIgnored == false)
        #expect(first.hasUnignoredUpdate == true)

        // Start background check and wait until in-flight inside `fetchAtom`.
        let bgTask = Task { await checker.check(manual: false) }
        await gate.waitUntilEntered()

        // While background check is in flight, user ignores `beta.12`.
        let afterIgnore = await checker.ignoreVersion("3.0.0-beta.12")
        #expect(afterIgnore.isIgnored == true)
        #expect(afterIgnore.ignoredVersions.contains("3.0.0-beta.12"))
        #expect(afterIgnore.hasUnignoredUpdate == false)

        // Background request fails/times out.
        await gate.fail(URLError(.timedOut))
        let finalState = await bgTask.value

        #expect(finalState.status == .available)
        #expect(finalState.latestRelease?.version == "3.0.0-beta.12")
        #expect(finalState.ignoredVersions.contains("3.0.0-beta.12"))
        #expect(finalState.isIgnored == true)
        #expect(finalState.hasUnignoredUpdate == false)
        #expect(await checker.currentState() == finalState)
    }

    @Test("Manual check failure and in-flight completion respect live allowPrerelease and mid-flight ignoreVersion (P2-12)")
    func manualCheckFailureAndInFlightPreferenceChanges() async {
        // 1. Manual check fails after user disables allowPrerelease mid-flight -> `.error` must NOT leak beta.12.
        do {
            let prefs = InMemoryUpdatePreferencesStore(allowPrerelease: true)
            let gate = AsyncFetchGate()
            let callIndex = AtomicCounter()
            let feed = atomXML(tags: ["v3.0.0-beta.12"])
            let checker = AppUpdateChecker(
                ownerScope: Scope.root("test-update-p2-12-manual"),
                currentVersion: "3.0.0-beta.11",
                preferences: prefs,
                clock: FakeClockService(),
                fetchAtom: { _ in
                    if callIndex.increment() == 1 { return feed }
                    return try await gate.wait()
                }
            )
            _ = await checker.check(manual: false)

            let manualTask = Task { await checker.check(manual: true) }
            await gate.waitUntilEntered()
            _ = await checker.setAllowPrerelease(false)
            await gate.fail(URLError(.cannotConnectToHost))

            let failed = await manualTask.value
            #expect(failed.status == .error)
            #expect(failed.allowPrerelease == false)
            #expect(failed.latestRelease == nil)
            #expect(failed.isIgnored == false)
            #expect(failed.hasUnignoredUpdate == false)
        }

        // 2. Manual check SUCCEEDS after user explicitly ignored beta.12 mid-flight -> keeps beta.12 ignored.
        do {
            let prefs = InMemoryUpdatePreferencesStore(allowPrerelease: true)
            let gate = AsyncFetchGate()
            let callIndex = AtomicCounter()
            let feed = atomXML(tags: ["v3.0.0-beta.12"])
            let checker = AppUpdateChecker(
                ownerScope: Scope.root("test-update-p2-12-manual"),
                currentVersion: "3.0.0-beta.11",
                preferences: prefs,
                clock: FakeClockService(),
                fetchAtom: { _ in
                    if callIndex.increment() == 1 { return feed }
                    return try await gate.wait()
                }
            )
            _ = await checker.check(manual: false)

            let manualTask = Task { await checker.check(manual: true) }
            await gate.waitUntilEntered()
            _ = await checker.ignoreVersion("3.0.0-beta.12")
            await gate.succeed(feed)

            let finished = await manualTask.value
            #expect(finished.status == .available)
            #expect(finished.latestRelease?.version == "3.0.0-beta.12")
            #expect(finished.isIgnored == true)
            #expect(finished.hasUnignoredUpdate == false)
        }
    }

    private func atomXML(tags: [String]) -> Data {
        let entries = tags.map { tag in
            """
              <entry>
                <updated>2026-12-15T10:00:00Z</updated>
                <link rel="alternate" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/\(tag)"/>
                <title>Agents Anywhere \(tag)</title>
                <content type="html">&lt;p&gt;Notes for \(tag)&lt;/p&gt;</content>
              </entry>
            """
        }.joined(separator: "\n")
        return Data("""
        <?xml version="1.0" encoding="UTF-8"?>
        <feed xmlns="http://www.w3.org/2005/Atom">
        \(entries)
        </feed>
        """.utf8)
    }
}

private final class MutableFeedBox: @unchecked Sendable {
    private let lock = NSLock()
    private var payload: Data

    init(_ initial: Data) {
        self.payload = initial
    }

    var data: Data {
        lock.withLock { payload }
    }

    func set(_ newData: Data) {
        lock.withLock { payload = newData }
    }
}

private final class MutableFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag: Bool

    init(_ initial: Bool) {
        self.flag = initial
    }

    var value: Bool {
        get { lock.withLock { flag } }
        set { lock.withLock { flag = newValue } }
    }
}

private actor AsyncFetchGate {
    private var entered = false
    private var enteredWaiters: [CheckedContinuation<Void, Never>] = []
    private var fetchContinuation: CheckedContinuation<Data, Error>?
    private var pendingOutcome: Result<Data, Error>?

    func wait() async throws -> Data {
        entered = true
        for waiter in enteredWaiters {
            waiter.resume()
        }
        enteredWaiters.removeAll()
        if let outcome = pendingOutcome {
            pendingOutcome = nil
            return try outcome.get()
        }
        return try await withCheckedThrowingContinuation { cont in
            fetchContinuation = cont
        }
    }

    func waitUntilEntered() async {
        if entered { return }
        await withCheckedContinuation { cont in
            enteredWaiters.append(cont)
        }
    }

    func succeed(_ data: Data) {
        if let cont = fetchContinuation {
            fetchContinuation = nil
            cont.resume(returning: data)
        } else {
            pendingOutcome = .success(data)
        }
    }

    func fail(_ error: Error) {
        if let cont = fetchContinuation {
            fetchContinuation = nil
            cont.resume(throwing: error)
        } else {
            pendingOutcome = .failure(error)
        }
    }
}
