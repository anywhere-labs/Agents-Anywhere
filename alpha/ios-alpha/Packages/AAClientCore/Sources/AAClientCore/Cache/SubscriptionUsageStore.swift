// Shared client-side subscription usage store, warm disk persistence, and freshness helpers
// (1:1 parity with `web-v3/lib/workbench/subscription-usage.ts` from PR #1060).
//
// Design invariants:
// - Detached from SwiftUI `.task` / sheet lifecycles: closing a picker or settings sheet NEVER cancels
//   an in-flight `aa.v3.Agents/subscription_usage` RPC.
// - Maximizes cache hits: 10-minute fresh memory TTL for `status == "ok"` (60s for non-`ok` states),
//   0ms cold-start preload from disk (`LocalCache`), and single-shot `refresh: false` device sync that
//   ONLY upgrades to `refresh: true` when the device returns a stale cached snapshot (SWR).
// - Clock-skew-proof freshness: `live` requires `cached != true && liveAt > 0 && now - liveAt < 60s`
//   measured strictly by the local client clock.
// - Errors never overwrite a valid cached snapshot and cold-start transient errors are never cached.

import Foundation
import Observation

public enum UsageFreshness: String, Sendable, Hashable {
    case live
    case cached
}

public struct PersistedSubscriptionUsage: Codable, Sendable, Hashable {
    public var usage: SubscriptionUsageResponse.Usage
    public var savedAt: TimeInterval

    enum CodingKeys: String, CodingKey {
        case usage
        case savedAt = "saved_at"
    }

    public init(usage: SubscriptionUsageResponse.Usage, savedAt: TimeInterval) {
        self.usage = usage
        self.savedAt = savedAt
    }
}

public struct SubscriptionUsageEntry: Sendable, Hashable {
    public var usage: SubscriptionUsageResponse.Usage?
    public var supported: Bool?
    public var cached: Bool
    public var loading: Bool
    public var error: String?
    /// Client epoch seconds when this entry was last confirmed with the device (`0` if hydrated from disk or error).
    public var fetchedAt: TimeInterval
    /// Client epoch seconds when a live (`cached == false`) response arrived from upstream (`0` if served from cache).
    public var liveAt: TimeInterval

    public static let empty = SubscriptionUsageEntry(
        usage: nil,
        supported: nil,
        cached: false,
        loading: false,
        error: nil,
        fetchedAt: 0,
        liveAt: 0
    )

    public init(
        usage: SubscriptionUsageResponse.Usage? = nil,
        supported: Bool? = nil,
        cached: Bool = false,
        loading: Bool = false,
        error: String? = nil,
        fetchedAt: TimeInterval = 0,
        liveAt: TimeInterval = 0
    ) {
        self.usage = usage
        self.supported = supported
        self.cached = cached
        self.loading = loading
        self.error = error
        self.fetchedAt = fetchedAt
        self.liveAt = liveAt
    }

    public var hasValidUsage: Bool {
        usage?.status == "ok"
    }

    public func freshness(now: TimeInterval) -> UsageFreshness? {
        guard let usage, usage.status == "ok" else { return nil }
        if !cached && liveAt > 0 && (now - liveAt) < SubscriptionUsageLogic.liveWindowSeconds {
            return .live
        }
        return .cached
    }
}

public enum SubscriptionUsageLogic {
    /// Fresh cache TTL for `status == "ok"` snapshots (mirrors `connector-v3` & `web-v3`: 10 minutes).
    public static let okCacheTTLSeconds: TimeInterval = 10 * 60
    /// Fresh cache TTL for non-`ok` snapshots (`signed_out` / `expired` / `refresh_pending`: 60 seconds).
    public static let nonOKCacheTTLSeconds: TimeInterval = 60
    /// Client-clock window during which a freshly fetched (`cached == false`) response displays as Live.
    public static let liveWindowSeconds: TimeInterval = 60
    /// Recommended RPC timeout covering Connector's 45s upstream budget + mesh overhead.
    public static let rpcTimeout: Duration = .seconds(60)
    /// Maximum persisted warm entries retained on disk.
    public static let maxPersistedEntries = 32

    public static func ttl(forStatus status: String) -> TimeInterval {
        status == "ok" ? okCacheTTLSeconds : nonOKCacheTTLSeconds
    }

    public static func isDeviceCacheStale(
        queriedAtMs: Double,
        status: String,
        nowSeconds: TimeInterval
    ) -> Bool {
        guard queriedAtMs.isFinite else { return true }
        let ageSeconds = nowSeconds - (queriedAtMs / 1000.0)
        return ageSeconds >= ttl(forStatus: status)
    }

    /// Compact relative age label matching `formatUsageAge` in `web-v3/lib/workbench/subscription-usage.ts`.
    public static func formatAge(
        queriedAtMs: Double,
        nowSeconds: TimeInterval,
        locale: String = "zh-CN",
        justNowLabel: String? = nil
    ) -> String {
        let isEnglish = locale.lowercased().hasPrefix("en")
        let fallbackJustNow = justNowLabel ?? (isEnglish ? "Just now" : "刚刚")
        guard queriedAtMs.isFinite else { return fallbackJustNow }
        let elapsedSeconds = max(0, nowSeconds - (queriedAtMs / 1000.0))
        if elapsedSeconds < 60 { return fallbackJustNow }
        let minutes = Int((elapsedSeconds / 60.0).rounded())
        if minutes < 60 { return isEnglish ? "\(minutes)m ago" : "\(minutes)分钟前" }
        let hours = Int((Double(minutes) / 60.0).rounded())
        if hours < 48 { return isEnglish ? "\(hours)h ago" : "\(hours)小时前" }
        let days = Int((Double(hours) / 24.0).rounded())
        let clampedDays = max(1, days)
        return isEnglish ? "\(clampedDays)d ago" : "\(clampedDays)天前"
    }

    /// 1:1 with `USAGE_WINDOW_KEYS` in `web-v3/lib/workbench/subscription-usage.ts` + `zh-CN-workbench.ts`.
    public static func windowDisplayName(_ raw: String) -> String {
        switch raw {
        case "five_hour": return "5 小时"
        case "seven_day": return "每周"
        case "seven_day_opus": return "每周 · Opus"
        case "seven_day_sonnet": return "每周 · Sonnet"
        case "seven_day_fable": return "每周 · Fable"
        case "30_day": return "30 天"
        case "gemini-5h": return "Gemini · 5 小时"
        case "gemini-weekly": return "Gemini · 每周"
        case "3p-5h": return "Claude / GPT · 5 小时"
        case "3p-weekly": return "Claude / GPT · 每周"
        default: return raw
        }
    }

    private nonisolated(unsafe) static let isoWithFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private nonisolated(unsafe) static let isoBasic = ISO8601DateFormatter()

    public static func formatResetLabel(_ iso: String?, now: Date) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        guard let date = isoWithFractional.date(from: iso) ?? isoBasic.date(from: iso) else { return nil }
        let diff = date.timeIntervalSince(now)
        guard diff > 0 else { return nil }
        let minutes = Int((diff / 60.0).rounded())
        if minutes >= 2 * 24 * 60 {
            return "\(max(1, Int((Double(minutes) / 1440.0).rounded())))天后重置"
        }
        if minutes >= 60 {
            return "\(max(1, Int((Double(minutes) / 60.0).rounded())))小时后重置"
        }
        return "\(max(1, minutes))分钟后重置"
    }
}

/// Abstract persistence backend so `SubscriptionUsageStore` works with `LocalCache` in production
/// and deterministic in-memory storage in unit tests.
public protocol SubscriptionUsagePersisting: Sendable {
    func loadSubscriptionUsageMap() -> [String: PersistedSubscriptionUsage]
    func saveSubscriptionUsageMap(_ map: [String: PersistedSubscriptionUsage])
}

/// Synchronous file-backed persistence under `LocalCache.directory` (`subscription-usage.json`) so
/// cold-start sheet presentation renders cached quota at 0ms with zero skeleton flash.
public final class FileSubscriptionUsagePersistence: SubscriptionUsagePersisting, @unchecked Sendable {
    private let fileURL: URL
    private let lock = NSLock()

    public init(directory: URL) {
        self.fileURL = directory.appendingPathComponent("subscription-usage.json")
    }

    public func loadSubscriptionUsageMap() -> [String: PersistedSubscriptionUsage] {
        lock.withLock {
            guard let data = try? Data(contentsOf: fileURL),
                  let decoded = try? JSONDecoder().decode([String: PersistedSubscriptionUsage].self, from: data)
            else {
                return [:]
            }
            return decoded.filter { $0.value.usage.status == "ok" && $0.value.usage.queriedAt.isFinite }
        }
    }

    public func saveSubscriptionUsageMap(_ map: [String: PersistedSubscriptionUsage]) {
        lock.withLock {
            do {
                if map.isEmpty {
                    try? FileManager.default.removeItem(at: fileURL)
                    return
                }
                let trimmed: [String: PersistedSubscriptionUsage]
                if map.count > SubscriptionUsageLogic.maxPersistedEntries {
                    let top = map.sorted { $0.value.savedAt > $1.value.savedAt }
                        .prefix(SubscriptionUsageLogic.maxPersistedEntries)
                    trimmed = Dictionary(uniqueKeysWithValues: top.map { ($0.key, $0.value) })
                } else {
                    trimmed = map
                }
                try FileManager.default.createDirectory(
                    at: fileURL.deletingLastPathComponent(),
                    withIntermediateDirectories: true
                )
                let data = try JSONEncoder().encode(trimmed)
                #if os(iOS)
                try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
                #else
                try data.write(to: fileURL, options: [.atomic])
                #endif
                var dir = fileURL.deletingLastPathComponent()
                var rv = URLResourceValues()
                rv.isExcludedFromBackup = true
                try? dir.setResourceValues(rv)
            } catch {
                // Non-fatal: cache write failure never disrupts live UI.
            }
        }
    }
}

@MainActor
@Observable
public final class SubscriptionUsageStore {
    public typealias Fetcher = @Sendable (_ deviceID: String, _ agentID: String, _ refresh: Bool) async throws -> SubscriptionUsageResponse

    private struct InflightFlight {
        let id: UUID
        var forced: Bool
        let generation: Int
        let task: Task<Void, Never>
    }

    public private(set) var entries: [String: SubscriptionUsageEntry] = [:]
    public private(set) var revision: Int = 0

    @ObservationIgnored private var inflight: [String: InflightFlight] = [:]
    @ObservationIgnored private var generations: [String: Int] = [:]
    @ObservationIgnored private var persistedMap: [String: PersistedSubscriptionUsage] = [:]
    @ObservationIgnored private var persistence: (any SubscriptionUsagePersisting)?
    @ObservationIgnored private let ownerScope: Scope
    @ObservationIgnored public var nowProvider: () -> TimeInterval

    public init(
        ownerScope: Scope,
        clock: any ClockService,
        persistence: (any SubscriptionUsagePersisting)? = nil
    ) {
        self.ownerScope = ownerScope
        self.persistence = persistence
        self.nowProvider = { Double(clock.nowMs()) / 1000.0 }
        if let persistence {
            hydrate(from: persistence)
        }
    }

    public func attachPersistence(_ persistence: (any SubscriptionUsagePersisting)?) {
        self.persistence = persistence
        entries.removeAll()
        inflight.removeAll()
        generations.removeAll()
        persistedMap.removeAll()
        if let persistence {
            hydrate(from: persistence)
        }
        revision &+= 1
    }

    private func hydrate(from persistence: any SubscriptionUsagePersisting) {
        let loaded = persistence.loadSubscriptionUsageMap()
        persistedMap = loaded
        for (storageKey, rec) in loaded where rec.usage.status == "ok" {
            guard let (deviceID, agentID) = Self.parseStorageKey(storageKey) else { continue }
            let key = Self.memoryKey(deviceID: deviceID, agentID: agentID)
            entries[key] = SubscriptionUsageEntry(
                usage: rec.usage,
                supported: true,
                cached: true,
                loading: false,
                error: nil,
                fetchedAt: 0,
                liveAt: 0
            )
        }
    }

    public static func memoryKey(deviceID: String, agentID: String) -> String {
        "\(deviceID)\u{0}\(agentID)"
    }

    public static func storageKey(deviceID: String, agentID: String) -> String {
        "\(deviceID):\(agentID)"
    }

    private static func parseStorageKey(_ key: String) -> (String, String)? {
        guard let idx = key.firstIndex(of: ":") else { return nil }
        let deviceID = String(key[..<idx])
        let agentID = String(key[key.index(after: idx)...])
        guard !deviceID.isEmpty, !agentID.isEmpty else { return nil }
        return (deviceID, agentID)
    }

    public func entry(deviceID: String, agentID: String) -> SubscriptionUsageEntry {
        guard !deviceID.isEmpty, !agentID.isEmpty else { return .empty }
        return entries[Self.memoryKey(deviceID: deviceID, agentID: agentID)] ?? .empty
    }

    /// Serializes persisted `ok` entries in the exact `aa-v3.subscription-usage-cache` format read by
    /// `web-v3/lib/workbench/subscription-usage.ts`, enabling 0ms warm hydration inside `.nonPersistent()` WKWebView.
    public func webLocalStorageSeedJSON() -> String? {
        guard !persistedMap.isEmpty else { return nil }
        var payload: [String: Any] = [:]
        let encoder = JSONEncoder()
        for (key, rec) in persistedMap where rec.usage.status == "ok" {
            guard let usageData = try? encoder.encode(rec.usage),
                  var usageObj = (try? JSONSerialization.jsonObject(with: usageData)) as? [String: Any]
            else { continue }
            usageObj["cached"] = true
            payload[key] = [
                "usage": usageObj,
                "savedAt": Int64((rec.savedAt * 1000.0).rounded()),
            ]
        }
        guard !payload.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8)
        else { return nil }
        return json
    }

    /// Loads or refreshes subscription usage in a store-owned detached task that survives sheet dismissal.
    /// Returns the in-flight task (callers may ignore the return value; never cancel it on view disappear).
    @discardableResult
    public func load(
        deviceID: String,
        agentID: String,
        force: Bool = false,
        fetcher: @escaping Fetcher
    ) -> Task<Void, Never> {
        guard !deviceID.isEmpty, !agentID.isEmpty, !ownerScope.isDisposed else {
            return Scope.completedTask
        }
        let key = Self.memoryKey(deviceID: deviceID, agentID: agentID)
        let current = entries[key] ?? .empty
        let now = nowProvider()

        // 10-minute fresh memory cache (60s for non-ok): 0 RPCs on repeat opens.
        if !force,
           let usage = current.usage,
           usage.status != "error",
           current.fetchedAt > 0,
           (now - current.fetchedAt) < SubscriptionUsageLogic.ttl(forStatus: usage.status) {
            return Scope.completedTask
        }

        if let existing = inflight[key] {
            let existingGen = generations[key] ?? 0
            if existing.generation == existingGen && (!force || existing.forced) {
                return existing.task
            }
            // Forced refresh supersedes a non-forced flight: bump generation so the superseded
            // response cannot overwrite the newer forced live response if it resolves later.
            generations[key] = existingGen + 1
        }
        let gen = generations[key] ?? 0

        let flightID = UUID()
        guard let task = try? ownerScope.launchMainActor({ [weak self] in
            guard let self, !self.ownerScope.isDisposed else { return }
            self.mutateEntry(key: key) { entry in
                entry.loading = true
                if force {
                    entry.error = nil
                }
            }
            defer {
                if self.inflight[key]?.id == flightID {
                    self.inflight.removeValue(forKey: key)
                }
            }

            let isCurrent: () -> Bool = { [weak self] in
                guard let self, !self.ownerScope.isDisposed, !Task.isCancelled else { return false }
                return (self.generations[key] ?? 0) == gen
            }

            do {
                let res = try await fetcher(deviceID, agentID, force)
                guard isCurrent() else { return }
                let receivedAt = self.nowProvider()

                guard res.supported, let usage = res.usage else {
                    self.removePersisted(deviceID: deviceID, agentID: agentID)
                    self.entries[key] = SubscriptionUsageEntry(
                        usage: nil,
                        supported: res.supported,
                        cached: false,
                        loading: false,
                        error: nil,
                        fetchedAt: receivedAt,
                        liveAt: 0
                    )
                    self.revision &+= 1
                    return
                }

                let isStaleDeviceCache =
                    !force &&
                    res.cached &&
                    usage.status != "error" &&
                    SubscriptionUsageLogic.isDeviceCacheStale(
                        queriedAtMs: usage.queriedAt,
                        status: usage.status,
                        nowSeconds: receivedAt
                    )

                if isStaleDeviceCache {
                    // Render device's stale cached snapshot immediately with "updating" indicator while
                    // joining the device's already-started detached background refresh (`refresh: true`).
                    if var active = self.inflight[key], active.id == flightID {
                        active.forced = true
                        self.inflight[key] = active
                    }
                    if usage.status == "ok" {
                        self.persist(deviceID: deviceID, agentID: agentID, usage: usage, savedAt: receivedAt)
                    }
                    self.entries[key] = SubscriptionUsageEntry(
                        usage: usage,
                        supported: true,
                        cached: true,
                        loading: true,
                        error: nil,
                        fetchedAt: receivedAt,
                        liveAt: 0
                    )
                    self.revision &+= 1

                    do {
                        let fresh = try await fetcher(deviceID, agentID, true)
                        guard isCurrent() else { return }
                        let freshAt = self.nowProvider()
                        if fresh.supported, let freshUsage = fresh.usage, freshUsage.status != "error" {
                            self.persist(deviceID: deviceID, agentID: agentID, usage: freshUsage, savedAt: freshAt)
                            self.entries[key] = SubscriptionUsageEntry(
                                usage: freshUsage,
                                supported: true,
                                cached: fresh.cached,
                                loading: false,
                                error: nil,
                                fetchedAt: freshAt,
                                liveAt: fresh.cached ? 0 : freshAt
                            )
                            self.revision &+= 1
                        } else {
                            // Keep displaying the last valid cached snapshot when silent SWR fails.
                            self.mutateEntry(key: key) { entry in
                                entry.loading = false
                                entry.fetchedAt = 0
                                entry.liveAt = 0
                            }
                        }
                    } catch {
                        guard isCurrent() else { return }
                        self.mutateEntry(key: key) { entry in
                            entry.loading = false
                            entry.fetchedAt = 0
                            entry.liveAt = 0
                        }
                    }
                    return
                }

                if usage.status == "error" {
                    let prev = self.entries[key]?.usage
                    if let prev, prev.status != "error" {
                        self.mutateEntry(key: key) { entry in
                            entry.usage = prev
                            entry.supported = true
                            entry.loading = false
                            entry.error = usage.error ?? "获取订阅用量失败"
                            entry.fetchedAt = 0
                        }
                    } else {
                        // Never cache cold-start transient error responses.
                        self.entries[key] = SubscriptionUsageEntry(
                            usage: usage,
                            supported: true,
                            cached: false,
                            loading: false,
                            error: nil,
                            fetchedAt: 0,
                            liveAt: 0
                        )
                        self.revision &+= 1
                    }
                    return
                }

                self.persist(deviceID: deviceID, agentID: agentID, usage: usage, savedAt: receivedAt)
                self.entries[key] = SubscriptionUsageEntry(
                    usage: usage,
                    supported: true,
                    cached: res.cached,
                    loading: false,
                    error: nil,
                    fetchedAt: receivedAt,
                    liveAt: res.cached ? 0 : receivedAt
                )
                self.revision &+= 1
            } catch {
                guard isCurrent() else { return }
                self.mutateEntry(key: key) { entry in
                    entry.loading = false
                    entry.error = error.localizedDescription
                    entry.fetchedAt = 0
                }
            }
        }) else {
            return Scope.completedTask
        }

        inflight[key] = InflightFlight(id: flightID, forced: force, generation: gen, task: task)
        return task
    }

    /// Mirrors a `subscription_usage` RPC completed by the embedded WebView (`AgentModels`) so the
    /// native Model Picker and embedded Agent Settings share one warm memory + disk cache.
    public func ingestExternalResponse(
        deviceID: String,
        agentID: String,
        response: SubscriptionUsageResponse
    ) {
        guard !deviceID.isEmpty, !agentID.isEmpty else { return }
        let key = Self.memoryKey(deviceID: deviceID, agentID: agentID)
        let receivedAt = nowProvider()

        guard response.supported, let usage = response.usage else {
            removePersisted(deviceID: deviceID, agentID: agentID)
            entries[key] = SubscriptionUsageEntry(
                usage: nil,
                supported: response.supported,
                cached: false,
                loading: false,
                error: nil,
                fetchedAt: receivedAt,
                liveAt: 0
            )
            revision &+= 1
            return
        }

        if usage.status == "error" {
            // Preserve valid cached snapshot on error.
            if let prev = entries[key]?.usage, prev.status != "error" {
                mutateEntry(key: key) { entry in
                    entry.loading = false
                    entry.error = usage.error ?? "获取订阅用量失败"
                    entry.fetchedAt = 0
                }
            }
            return
        }

        persist(deviceID: deviceID, agentID: agentID, usage: usage, savedAt: receivedAt)
        entries[key] = SubscriptionUsageEntry(
            usage: usage,
            supported: true,
            cached: response.cached,
            loading: false,
            error: nil,
            fetchedAt: receivedAt,
            liveAt: response.cached ? 0 : receivedAt
        )
        revision &+= 1
    }

    public func invalidate(deviceID: String, agentID: String) {
        guard !deviceID.isEmpty, !agentID.isEmpty else { return }
        let key = Self.memoryKey(deviceID: deviceID, agentID: agentID)
        generations[key, default: 0] &+= 1
        inflight.removeValue(forKey: key)
        removePersisted(deviceID: deviceID, agentID: agentID)
        entries[key] = .empty
        revision &+= 1
    }

    public func invalidateDevice(_ deviceID: String) {
        guard !deviceID.isEmpty else { return }
        let memPrefix = "\(deviceID)\u{0}"
        for key in Array(entries.keys) where key.hasPrefix(memPrefix) {
            generations[key, default: 0] &+= 1
            inflight.removeValue(forKey: key)
            entries.removeValue(forKey: key)
        }
        let storagePrefix = "\(deviceID):"
        var changed = false
        for sk in Array(persistedMap.keys) where sk.hasPrefix(storagePrefix) {
            persistedMap.removeValue(forKey: sk)
            changed = true
        }
        if changed {
            persistence?.saveSubscriptionUsageMap(persistedMap)
        }
        revision &+= 1
    }

    public func clearAll() {
        for key in Array(entries.keys) {
            generations[key, default: 0] &+= 1
        }
        inflight.removeAll()
        entries.removeAll()
        persistedMap.removeAll()
        persistence?.saveSubscriptionUsageMap([:])
        revision &+= 1
    }

    private func mutateEntry(key: String, _ body: (inout SubscriptionUsageEntry) -> Void) {
        var entry = entries[key] ?? .empty
        body(&entry)
        entries[key] = entry
        revision &+= 1
    }

    private func persist(
        deviceID: String,
        agentID: String,
        usage: SubscriptionUsageResponse.Usage,
        savedAt: TimeInterval
    ) {
        let sk = Self.storageKey(deviceID: deviceID, agentID: agentID)
        if usage.status == "ok" {
            persistedMap[sk] = PersistedSubscriptionUsage(usage: usage, savedAt: savedAt)
        } else {
            persistedMap.removeValue(forKey: sk)
        }
        persistence?.saveSubscriptionUsageMap(persistedMap)
    }

    private func removePersisted(deviceID: String, agentID: String) {
        let sk = Self.storageKey(deviceID: deviceID, agentID: agentID)
        if persistedMap.removeValue(forKey: sk) != nil {
            persistence?.saveSubscriptionUsageMap(persistedMap)
        }
    }
}
