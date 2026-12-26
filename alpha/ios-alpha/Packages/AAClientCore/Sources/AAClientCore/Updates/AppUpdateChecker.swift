// `AppUpdateChecker` actor and `AppInstallChannel` detector: polls GitHub's zero-rate-limit
// `releases.atom` feed, evaluates prerelease/ignored-version policies, and routes updates cleanly.
//
// Invariants:
// - App Store compliance: NEVER downloads or side-loads IPA binaries; uses read-only StoreKit 2
//   `AppTransaction.shared` (never triggers an Apple ID sign-in prompt) to distinguish App Store,
//   TestFlight, and direct/dev installs.
// - Actor-level single-flight deduplicates concurrent `check()` calls.
//
// Gotchas:
// - Keep receipt/channel classification in pure helpers so `swift test` covers it on macOS/Linux.

import Foundation

/// Distribution channel of the running iOS binary, used to pick an App Store–policy-compliant
/// update destination (never downloads or side-loads IPA files).
public enum AppInstallChannel: String, Sendable, Equatable, Hashable {
    case testFlight
    case appStore
    case direct

    /// Pure receipt-based channel classification (unit-testable across platforms).
    public static func detect(
        receiptLastPathComponent: String?,
        receiptExistsOnDisk: Bool,
        isSimulator: Bool
    ) -> AppInstallChannel {
        if isSimulator { return .direct }
        guard receiptExistsOnDisk, let name = receiptLastPathComponent else {
            return .direct
        }
        if name == "sandboxReceipt" {
            return .testFlight
        }
        if name == "receipt" {
            return .appStore
        }
        return .direct
    }

    /// Maps StoreKit 2 `AppStore.Environment.rawValue` into `AppInstallChannel`.
    public static func fromStoreKitEnvironment(_ environmentRawValue: String) -> AppInstallChannel {
        switch environmentRawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "sandbox":
            return .testFlight
        case "production":
            return .appStore
        default:
            return .direct
        }
    }
}

/// Resolved destination URL plan when the user taps「前往更新」.
public struct AppUpdateOpenPlan: Sendable, Equatable {
    public let primaryURL: URL
    public let fallbackURL: URL?
    public let channel: AppInstallChannel

    public init(primaryURL: URL, fallbackURL: URL?, channel: AppInstallChannel) {
        self.primaryURL = primaryURL
        self.fallbackURL = fallbackURL
        self.channel = channel
    }

    public static let testFlightSchemeURL = URL(string: "itms-beta://")!

    /// Resolves the App Store–compliant update destination:
    /// - TestFlight install: open TestFlight (`itms-beta://`), falling back to the GitHub Release page.
    /// - App Store install with configured `appStoreURL`: open App Store, falling back to GitHub Release page.
    /// - Direct / dev / simulator install (or App Store without configured URL): open GitHub Release page.
    public static func resolve(
        for release: GitHubReleaseEntry,
        channel: AppInstallChannel,
        appStoreURL: URL? = nil
    ) -> AppUpdateOpenPlan {
        switch channel {
        case .testFlight:
            return AppUpdateOpenPlan(
                primaryURL: testFlightSchemeURL,
                fallbackURL: release.htmlURL,
                channel: .testFlight
            )
        case .appStore:
            if let appStoreURL,
               let scheme = appStoreURL.scheme?.lowercased(),
               scheme == "https" || scheme == "itms-apps" {
                return AppUpdateOpenPlan(
                    primaryURL: appStoreURL,
                    fallbackURL: release.htmlURL,
                    channel: .appStore
                )
            }
            return AppUpdateOpenPlan(
                primaryURL: release.htmlURL,
                fallbackURL: nil,
                channel: .appStore
            )
        case .direct:
            return AppUpdateOpenPlan(
                primaryURL: release.htmlURL,
                fallbackURL: nil,
                channel: .direct
            )
        }
    }
}

public enum AppUpdateStatus: String, Sendable, Equatable {
    case idle
    case checking
    case available
    case upToDate
    case error
}

public struct AppUpdateState: Sendable, Equatable {
    public let currentVersion: String
    public let status: AppUpdateStatus
    public let latestRelease: GitHubReleaseEntry?
    public let allowPrerelease: Bool
    public let ignoredVersions: Set<String>
    public let isIgnored: Bool
    public let lastCheckedAt: Date?
    public let errorMessage: String?

    public init(
        currentVersion: String,
        status: AppUpdateStatus,
        latestRelease: GitHubReleaseEntry?,
        allowPrerelease: Bool,
        ignoredVersions: Set<String>,
        isIgnored: Bool,
        lastCheckedAt: Date?,
        errorMessage: String?
    ) {
        self.currentVersion = currentVersion
        self.status = status
        self.latestRelease = latestRelease
        self.allowPrerelease = allowPrerelease
        self.ignoredVersions = ignoredVersions
        self.isIgnored = isIgnored
        self.lastCheckedAt = lastCheckedAt
        self.errorMessage = errorMessage
    }

    /// True when a newer release exists and has not been skipped by the user.
    public var hasUnignoredUpdate: Bool {
        status == .available && latestRelease != nil && !isIgnored
    }
}

/// Persistence abstraction for update preferences (backed by `LocalConfigDomain` in app, in-memory in tests).
public protocol AppUpdatePreferencesStore: Sendable {
    func loadAllowPrerelease() -> Bool?
    func saveAllowPrerelease(_ allow: Bool)
    func loadIgnoredVersions() -> Set<String>
    func saveIgnoredVersions(_ versions: Set<String>)
    func loadLastCheckedAt() -> Date?
    func saveLastCheckedAt(_ date: Date)
}

public final class LocalConfigAppUpdatePreferencesStore: AppUpdatePreferencesStore, @unchecked Sendable {
    private let config: any LocalConfigDomain

    public init(config: any LocalConfigDomain = LocalConfigService(storage: InMemoryKvStorage())) {
        self.config = config
    }

    public func loadAllowPrerelease() -> Bool? {
        config.get(ClientConfigKeys.updatesAllowPrerelease)
    }

    public func saveAllowPrerelease(_ allow: Bool) {
        config.set(ClientConfigKeys.updatesAllowPrerelease, allow)
    }

    public func loadIgnoredVersions() -> Set<String> {
        Set(config.get(ClientConfigKeys.updatesIgnoredVersions))
    }

    public func saveIgnoredVersions(_ versions: Set<String>) {
        config.set(ClientConfigKeys.updatesIgnoredVersions, Array(versions).sorted())
    }

    public func loadLastCheckedAt() -> Date? {
        guard let ms = config.get(ClientConfigKeys.updatesLastCheckedAtMs), ms > 0 else { return nil }
        return Date(timeIntervalSince1970: TimeInterval(ms) / 1000.0)
    }

    public func saveLastCheckedAt(_ date: Date) {
        let ms = Int64((date.timeIntervalSince1970 * 1000.0).rounded())
        config.set(ClientConfigKeys.updatesLastCheckedAtMs, ms > 0 ? ms : nil)
    }
}

public enum AppUpdateError: Error, LocalizedError, Sendable {
    case httpStatus(Int)
    case responseTooLarge(Int)
    case emptyFeed

    public var errorDescription: String? {
        switch self {
        case .httpStatus(let code):
            return "更新源返回异常状态（HTTP \(code)）"
        case .responseTooLarge:
            return "更新源返回的数据超出预期大小"
        case .emptyFeed:
            return "未在更新源中读取到有效版本信息"
        }
    }
}

/// Checks GitHub's zero-rate-limit Releases Atom feed for newer releases, tracks prerelease
/// channel preferences and skipped versions, and deduplicates concurrent checks.
public actor AppUpdateChecker {
    public static let defaultAtomFeedURL = URL(
        string: "https://github.com/anywhere-labs/Agents-Anywhere/releases.atom"
    )!
    public static let defaultPeriodicInterval: TimeInterval = 4 * 60 * 60 // 4 hours
    public static let defaultStartupDelaySeconds: TimeInterval = 8
    public static let maxAtomBodyBytes = 512 * 1024 // 512 KiB

    public typealias FetchAtomHandler = @Sendable (URL) async throws -> Data
    public typealias Clock = @Sendable () -> Date

    private let currentVersion: String
    private let atomFeedURL: URL
    private let preferences: any AppUpdatePreferencesStore
    private let fetchAtom: FetchAtomHandler
    private let now: Clock
    private let ownerScope: Scope
    private let periodicInterval: TimeInterval
    private let alphaOnly: Bool

    private var state: AppUpdateState
    private var cachedEntries: [GitHubReleaseEntry] = []
    private var inFlightTask: Task<AppUpdateState, Never>?
    private var inFlightManualRequested = false
    private var inFlightNewlyIgnoredVersions: Set<String> = []

    public init(
        ownerScope: Scope,
        currentVersion: String,
        atomFeedURL: URL = AppUpdateChecker.defaultAtomFeedURL,
        preferences: any AppUpdatePreferencesStore = LocalConfigAppUpdatePreferencesStore(),
        httpService: any HttpService,
        clock: any ClockService,
        periodicInterval: TimeInterval = AppUpdateChecker.defaultPeriodicInterval,
        alphaOnly: Bool = AppChannelConfig.current.isAlpha
    ) {
        self.init(
            ownerScope: ownerScope,
            currentVersion: currentVersion,
            atomFeedURL: atomFeedURL,
            preferences: preferences,
            periodicInterval: periodicInterval,
            alphaOnly: alphaOnly,
            now: { clock.nowDate() },
            fetchAtom: { url in
                try await Self.fetchAtom(url, via: httpService, scope: ownerScope)
            }
        )
    }

    public init(
        ownerScope: Scope,
        currentVersion: String,
        atomFeedURL: URL = AppUpdateChecker.defaultAtomFeedURL,
        preferences: any AppUpdatePreferencesStore = LocalConfigAppUpdatePreferencesStore(),
        periodicInterval: TimeInterval = AppUpdateChecker.defaultPeriodicInterval,
        alphaOnly: Bool = AppChannelConfig.current.isAlpha,
        clock: any ClockService,
        fetchAtom: @escaping FetchAtomHandler
    ) {
        self.init(
            ownerScope: ownerScope,
            currentVersion: currentVersion,
            atomFeedURL: atomFeedURL,
            preferences: preferences,
            periodicInterval: periodicInterval,
            alphaOnly: alphaOnly,
            now: { clock.nowDate() },
            fetchAtom: fetchAtom
        )
    }

    public init(
        ownerScope: Scope,
        currentVersion: String,
        atomFeedURL: URL = AppUpdateChecker.defaultAtomFeedURL,
        preferences: any AppUpdatePreferencesStore = LocalConfigAppUpdatePreferencesStore(),
        periodicInterval: TimeInterval = AppUpdateChecker.defaultPeriodicInterval,
        alphaOnly: Bool = AppChannelConfig.current.isAlpha,
        now: @escaping Clock,
        fetchAtom: @escaping FetchAtomHandler
    ) {
        let trimmedVersion = currentVersion.trimmingCharacters(in: .whitespacesAndNewlines)
        self.currentVersion = trimmedVersion
        self.atomFeedURL = atomFeedURL
        self.preferences = preferences
        self.ownerScope = ownerScope
        self.periodicInterval = periodicInterval
        self.alphaOnly = alphaOnly
        self.now = now
        self.fetchAtom = fetchAtom

        let defaultPrerelease = alphaOnly
            ? true
            : (preferences.loadAllowPrerelease() ?? UpdateVersion.isPrerelease(trimmedVersion))
        let ignored = preferences.loadIgnoredVersions()
        let lastChecked = preferences.loadLastCheckedAt()
        self.state = AppUpdateState(
            currentVersion: trimmedVersion,
            status: .idle,
            latestRelease: nil,
            allowPrerelease: defaultPrerelease,
            ignoredVersions: ignored,
            isIgnored: false,
            lastCheckedAt: lastChecked,
            errorMessage: nil
        )
    }

    public func currentState() -> AppUpdateState {
        state
    }

    /// True if no check has run yet or at least `periodicInterval` (default 4h) has elapsed on the wall clock.
    public func isPeriodicCheckDue() -> Bool {
        guard let lastChecked = state.lastCheckedAt else { return true }
        return now().timeIntervalSince(lastChecked) >= periodicInterval
    }

    /// Remaining wall-clock seconds until the next periodic check is due (0 when already due).
    public func secondsUntilNextPeriodicCheck() -> TimeInterval {
        guard let lastChecked = state.lastCheckedAt else { return 0 }
        let elapsed = now().timeIntervalSince(lastChecked)
        return max(0, periodicInterval - elapsed)
    }

    /// Runs a version check against the Atom feed, deduplicating concurrent requests.
    /// - Parameter manual: When `true`, reveals even a previously ignored latest version so
    ///   manual checks in Settings always give direct feedback.
    @discardableResult
    public func check(manual: Bool = false) async -> AppUpdateState {
        if let existing = inFlightTask {
            if manual {
                inFlightManualRequested = true
                // A newer explicit manual check supersedes earlier ignores for this flight.
                inFlightNewlyIgnoredVersions.removeAll()
            }
            _ = await existing.value
            return state
        }

        guard !ownerScope.isDisposed else { return state }

        let previousStatus = state.status
        let previousRelease = state.latestRelease
        let previousIgnored = state.isIgnored
        inFlightManualRequested = manual
        inFlightNewlyIgnoredVersions.removeAll()
        // Keep silent background checks from hiding an already-discovered update indicator mid-flight.
        if manual || previousStatus != .available {
            state = AppUpdateState(
                currentVersion: state.currentVersion,
                status: .checking,
                latestRelease: previousRelease,
                allowPrerelease: state.allowPrerelease,
                ignoredVersions: state.ignoredVersions,
                isIgnored: previousIgnored,
                lastCheckedAt: state.lastCheckedAt,
                errorMessage: nil
            )
        }

        guard let task = try? ownerScope.launchValue({ [self] in
            await self.performCheck(previousStatus: previousStatus, previousRelease: previousRelease)
        }) else {
            if state.status == .checking {
                state = AppUpdateState(
                    currentVersion: state.currentVersion,
                    status: previousStatus,
                    latestRelease: previousRelease,
                    allowPrerelease: state.allowPrerelease,
                    ignoredVersions: state.ignoredVersions,
                    isIgnored: previousIgnored,
                    lastCheckedAt: state.lastCheckedAt,
                    errorMessage: nil
                )
            }
            return state
        }
        inFlightTask = task
        _ = await task.value
        inFlightTask = nil
        inFlightManualRequested = false
        inFlightNewlyIgnoredVersions.removeAll()
        return state
    }

    /// Updates whether prerelease versions (`alpha` / `beta` / `rc`) are included,
    /// immediately re-evaluating cached releases and persisting the preference.
    @discardableResult
    public func setAllowPrerelease(_ allow: Bool) -> AppUpdateState {
        preferences.saveAllowPrerelease(allow)
        let nextState = evaluateEntries(
            cachedEntries,
            allowPrerelease: allow,
            ignoredVersions: state.ignoredVersions,
            manual: false,
            newlyIgnoredDuringFlight: [],
            checkedAt: state.lastCheckedAt,
            keepIdleIfEmpty: cachedEntries.isEmpty
        )
        state = nextState
        return state
    }

    /// Marks the currently available release version as ignored and persists the preference.
    @discardableResult
    public func ignoreVersion(_ version: String) -> AppUpdateState {
        let normalized = Self.normalizedVersionKey(version)
        guard !normalized.isEmpty else { return state }
        var updated = state.ignoredVersions
        updated.insert(normalized)
        preferences.saveIgnoredVersions(updated)
        if inFlightTask != nil {
            inFlightNewlyIgnoredVersions.insert(normalized)
        }

        let matchesLatest = state.latestRelease.map { Self.normalizedVersionKey($0.version) == normalized } ?? false
        state = AppUpdateState(
            currentVersion: state.currentVersion,
            status: state.status,
            latestRelease: state.latestRelease,
            allowPrerelease: state.allowPrerelease,
            ignoredVersions: updated,
            isIgnored: state.isIgnored || matchesLatest,
            lastCheckedAt: state.lastCheckedAt,
            errorMessage: state.errorMessage
        )
        return state
    }

    /// Clears ignore state for a specific version (or all ignored versions when `nil`).
    @discardableResult
    public func clearIgnoredVersions(_ version: String? = nil) -> AppUpdateState {
        var updated = state.ignoredVersions
        if let version {
            let normalized = Self.normalizedVersionKey(version)
            updated.remove(normalized)
            inFlightNewlyIgnoredVersions.remove(normalized)
        } else {
            updated.removeAll()
            inFlightNewlyIgnoredVersions.removeAll()
        }
        preferences.saveIgnoredVersions(updated)
        let latestIgnored = state.latestRelease.map { updated.contains(Self.normalizedVersionKey($0.version)) } ?? false
        state = AppUpdateState(
            currentVersion: state.currentVersion,
            status: state.status,
            latestRelease: state.latestRelease,
            allowPrerelease: state.allowPrerelease,
            ignoredVersions: updated,
            isIgnored: latestIgnored,
            lastCheckedAt: state.lastCheckedAt,
            errorMessage: state.errorMessage
        )
        return state
    }

    /// Returns true when `version` belongs strictly to the Alpha prerelease channel (`-alpha` / `-alpha.N`).
    public static func isAlphaRelease(_ version: String) -> Bool {
        UpdateVersion.prereleaseChannel(of: version) == AppChannelConfig.alphaChannel
    }

    /// Picks the highest-version eligible release strictly greater than `currentVersion`.
    /// When `alphaOnly` is true (Alpha iOS channel), only `-alpha.*` tags are considered so
    /// Alpha builds never prompt users to cross-install Beta or Stable releases.
    public static func selectLatestEligibleRelease(
        from entries: [GitHubReleaseEntry],
        currentVersion: String,
        allowPrerelease: Bool,
        alphaOnly: Bool = AppChannelConfig.current.isAlpha
    ) -> GitHubReleaseEntry? {
        let eligible = entries.filter { entry in
            if alphaOnly {
                return isAlphaRelease(entry.version)
            }
            return allowPrerelease || !UpdateVersion.isPrerelease(entry.version)
        }
        let sorted = eligible.sorted { lhs, rhs in
            (UpdateVersion.compare(lhs.version, rhs.version) ?? 0) > 0
        }
        guard let newest = sorted.first,
              UpdateVersion.compare(newest.version, currentVersion) == 1
        else {
            return nil
        }
        return newest
    }

    // MARK: - Internal

    private func restoreAfterCancellation(previousStatus: AppUpdateStatus, previousRelease: GitHubReleaseEntry?) -> AppUpdateState {
        if state.status == .checking {
            let liveRelease = resolvedLiveRelease(fallback: state.latestRelease ?? previousRelease)
            let liveIgnored = isReleaseIgnored(liveRelease, ignoredVersions: state.ignoredVersions)
            state = AppUpdateState(
                currentVersion: state.currentVersion,
                status: previousStatus,
                latestRelease: liveRelease,
                allowPrerelease: state.allowPrerelease,
                ignoredVersions: state.ignoredVersions,
                isIgnored: liveIgnored,
                lastCheckedAt: state.lastCheckedAt,
                errorMessage: nil
            )
        }
        return state
    }

    private func performCheck(
        previousStatus: AppUpdateStatus,
        previousRelease: GitHubReleaseEntry?
    ) async -> AppUpdateState {
        let checkedAt = now()
        do {
            let data = try await fetchAtom(atomFeedURL)
            guard !ownerScope.isDisposed && !Task.isCancelled else {
                return restoreAfterCancellation(previousStatus: previousStatus, previousRelease: previousRelease)
            }
            if data.count > Self.maxAtomBodyBytes {
                throw AppUpdateError.responseTooLarge(data.count)
            }
            let entries = GitHubReleasesAtomParser.parse(data: data)
            if entries.isEmpty {
                throw AppUpdateError.emptyFeed
            }
            cachedEntries = entries
            preferences.saveLastCheckedAt(checkedAt)
            let manual = inFlightManualRequested
            state = evaluateEntries(
                entries,
                allowPrerelease: state.allowPrerelease,
                ignoredVersions: state.ignoredVersions,
                manual: manual,
                newlyIgnoredDuringFlight: inFlightNewlyIgnoredVersions,
                checkedAt: checkedAt,
                keepIdleIfEmpty: false
            )
            return state
        } catch {
            if ownerScope.isDisposed || Task.isCancelled {
                return restoreAfterCancellation(previousStatus: previousStatus, previousRelease: previousRelease)
            }
            // Always re-evaluate cached/fallback release strictly against LIVE user preferences
            // (`state.allowPrerelease` and `state.ignoredVersions`) so toggling prereleases off or
            // ignoring a version while a check is in flight is NEVER undone by failure recovery.
            let manual = inFlightManualRequested
            let liveAllowPrerelease = state.allowPrerelease
            let liveIgnoredVersions = state.ignoredVersions
            let liveRelease = resolvedLiveRelease(fallback: state.latestRelease ?? previousRelease)
            let liveIsIgnored = isReleaseIgnored(liveRelease, ignoredVersions: liveIgnoredVersions)

            if !manual {
                if let liveRelease {
                    state = AppUpdateState(
                        currentVersion: state.currentVersion,
                        status: .available,
                        latestRelease: liveRelease,
                        allowPrerelease: liveAllowPrerelease,
                        ignoredVersions: liveIgnoredVersions,
                        isIgnored: liveIsIgnored,
                        lastCheckedAt: state.lastCheckedAt,
                        errorMessage: nil
                    )
                    return state
                }
                if !cachedEntries.isEmpty {
                    state = AppUpdateState(
                        currentVersion: state.currentVersion,
                        status: .upToDate,
                        latestRelease: nil,
                        allowPrerelease: liveAllowPrerelease,
                        ignoredVersions: liveIgnoredVersions,
                        isIgnored: false,
                        lastCheckedAt: state.lastCheckedAt,
                        errorMessage: nil
                    )
                    return state
                }
            }

            let message = (error as? LocalizedError)?.errorDescription ?? "暂时无法检查更新，请检查网络后重试。"
            state = AppUpdateState(
                currentVersion: state.currentVersion,
                status: .error,
                latestRelease: liveRelease,
                allowPrerelease: liveAllowPrerelease,
                ignoredVersions: liveIgnoredVersions,
                isIgnored: liveIsIgnored,
                lastCheckedAt: state.lastCheckedAt,
                errorMessage: message
            )
            return state
        }
    }

    private func resolvedLiveRelease(fallback candidate: GitHubReleaseEntry?) -> GitHubReleaseEntry? {
        if !cachedEntries.isEmpty {
            return Self.selectLatestEligibleRelease(
                from: cachedEntries,
                currentVersion: currentVersion,
                allowPrerelease: state.allowPrerelease,
                alphaOnly: alphaOnly
            )
        }
        guard let candidate else { return nil }
        return Self.selectLatestEligibleRelease(
            from: [candidate],
            currentVersion: currentVersion,
            allowPrerelease: state.allowPrerelease,
            alphaOnly: alphaOnly
        )
    }

    private func isReleaseIgnored(
        _ release: GitHubReleaseEntry?,
        ignoredVersions: Set<String>
    ) -> Bool {
        guard let release else { return false }
        return ignoredVersions.contains(Self.normalizedVersionKey(release.version))
    }

    private func evaluateEntries(
        _ entries: [GitHubReleaseEntry],
        allowPrerelease: Bool,
        ignoredVersions: Set<String>,
        manual: Bool,
        newlyIgnoredDuringFlight: Set<String>,
        checkedAt: Date?,
        keepIdleIfEmpty: Bool
    ) -> AppUpdateState {
        if keepIdleIfEmpty {
            let emptyStatus: AppUpdateStatus
            if state.status == .error {
                emptyStatus = .error
            } else if inFlightTask != nil {
                emptyStatus = .checking
            } else {
                emptyStatus = .idle
            }
            return AppUpdateState(
                currentVersion: currentVersion,
                status: emptyStatus,
                latestRelease: nil,
                allowPrerelease: allowPrerelease,
                ignoredVersions: ignoredVersions,
                isIgnored: false,
                lastCheckedAt: checkedAt,
                errorMessage: state.errorMessage
            )
        }

        if let newest = Self.selectLatestEligibleRelease(
            from: entries,
            currentVersion: currentVersion,
            allowPrerelease: allowPrerelease,
            alphaOnly: alphaOnly
        ) {
            let key = Self.normalizedVersionKey(newest.version)
            var nextIgnored = ignoredVersions
            if manual && nextIgnored.contains(key) && !newlyIgnoredDuringFlight.contains(key) {
                // Manual check explicitly re-surfaces a previously ignored release cleanly,
                // without undoing an ignore action the user triggered mid-flight.
                nextIgnored.remove(key)
                preferences.saveIgnoredVersions(nextIgnored)
            }
            let ignored = nextIgnored.contains(key)
            return AppUpdateState(
                currentVersion: currentVersion,
                status: .available,
                latestRelease: newest,
                allowPrerelease: allowPrerelease,
                ignoredVersions: nextIgnored,
                isIgnored: ignored,
                lastCheckedAt: checkedAt,
                errorMessage: nil
            )
        }

        return AppUpdateState(
            currentVersion: currentVersion,
            status: .upToDate,
            latestRelease: nil,
            allowPrerelease: allowPrerelease,
            ignoredVersions: ignoredVersions,
            isIgnored: false,
            lastCheckedAt: checkedAt,
            errorMessage: nil
        )
    }

    private static func normalizedVersionKey(_ version: String) -> String {
        let trimmed = version.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            return String(trimmed.dropFirst()).lowercased()
        }
        return trimmed.lowercased()
    }

    private static func fetchAtom(_ url: URL, via httpService: any HttpService, scope: Scope) async throws -> Data {
        let req = HttpRequest(
            method: "GET",
            url: url.absoluteString,
            headers: ["Accept": "application/atom+xml, application/xml, text/xml, */*"],
            timeoutMs: 12_000
        )
        let response = try await httpService.request(req, scope: scope)
        guard response.isSuccessful else {
            throw AppUpdateError.httpStatus(response.status)
        }
        return response.body
    }
}
